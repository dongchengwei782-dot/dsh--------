// 实时城市天气与北京时间工具（双源 itboy + Open-Meteo，带 15 分钟缓存），独立注册为 dsh 工具插件。
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { beijingClock } from './db.ts'

export const name = 'qghy-weather'
export const inject = ['tools']

const CACHE_TTL_MS = 15 * 60 * 1000
const ITBOY_BASE = 'http://t.weather.itboy.net/api/weather/city/'
const GEOCODING_URL = 'https://geocoding-api.open-meteo.com/v1/search'
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast'

export const CITY_CODES: Record<string, string> = {
  北京: '101010100', 上海: '101020100', 天津: '101030100', 重庆: '101040100',
  哈尔滨: '101050101', 长春: '101060101', 沈阳: '101070101', 大连: '101070201',
  呼和浩特: '101080101', 石家庄: '101090101', 太原: '101100101', 西安: '101110101',
  济南: '101120101', 青岛: '101120201', 乌鲁木齐: '101130101', 拉萨: '101140101',
  西宁: '101150101', 兰州: '101160101', 银川: '101170101', 郑州: '101180101',
  南京: '101190101', 苏州: '101190401', 无锡: '101190201', 武汉: '101200101',
  宜昌: '101200901', 杭州: '101210101', 宁波: '101210401', 温州: '101210701',
  合肥: '101220101', 芜湖: '101220301', 福州: '101230101', 厦门: '101230201',
  泉州: '101230501', 南昌: '101240101', 长沙: '101250101', 株洲: '101250301',
  贵阳: '101260101', 成都: '101270101', 昆明: '101290101', 大理: '101290201',
  广州: '101280101', 深圳: '101280601', 珠海: '101280701', 佛山: '101280800',
  东莞: '101281601', 中山: '101281701', 南宁: '101300101', 桂林: '101300501',
  海口: '101310101', 三亚: '101310201', 香港: '101320101', 澳门: '101330101',
  台北: '101340101',
}

const WEATHER_CODES: Record<number, string> = {
  0: '晴', 1: '大部晴', 2: '多云', 3: '阴', 45: '雾', 48: '雾凇',
  51: '小毛毛雨', 53: '毛毛雨', 55: '较强毛毛雨', 56: '小冻毛毛雨', 57: '冻毛毛雨',
  61: '小雨', 63: '中雨', 65: '大雨', 66: '小冻雨', 67: '冻雨',
  71: '小雪', 73: '中雪', 75: '大雪', 77: '雪粒', 80: '小阵雨',
  81: '阵雨', 82: '强阵雨', 85: '小阵雪', 86: '大阵雪',
  95: '雷雨', 96: '雷雨伴冰雹', 99: '强雷雨伴冰雹',
}

export interface WeatherReport {
  city: string
  source: 'itboy' | 'open-meteo'
  timezone: string
  current: {
    temperatureC: number
    humidity?: string
    condition?: string
    airQuality?: string
    advice?: string
  }
  forecast: Array<{
    date: string
    condition: string
    high: string
    low: string
    wind?: string
    advice?: string
  }>
}

export function normalizeCity(city: string): string {
  let clean = String(city || '').trim()
  if (clean.endsWith('市')) clean = clean.slice(0, -1).trim()
  if (clean.length < 2 || clean.length > 60 || !/[\p{L}]/u.test(clean)) {
    throw new Error('请提供有效的城市名称。')
  }
  if (!/^[\p{L}\p{N} ,，.'’·-]+$/u.test(clean)) {
    throw new Error('城市名称包含不支持的字符。')
  }
  return clean
}

export type JsonFetcher = (url: string) => Promise<any>

const defaultFetcher: JsonFetcher = async (url: string) => {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4000)
  try {
    const res = await fetch(url, { signal: controller.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

const weatherCache = new Map<string, { expiresAt: number; report: WeatherReport }>()

export function clearWeatherCache(): void {
  weatherCache.clear()
}

async function fetchItboy(city: string, code: string, fetcher: JsonFetcher, today: string): Promise<WeatherReport> {
  const payload = await fetcher(`${ITBOY_BASE}${code}`)
  if (!payload || payload.status !== 200 || !payload.data?.forecast) {
    throw new Error('itboy 返回无效数据')
  }
  const days = (payload.data.forecast as any[]).filter(row => String(row.ymd || '') >= today).slice(0, 3)
  if (!days.length || days[0].ymd !== today) throw new Error('itboy 预报已过期')
  return {
    city: payload.cityInfo?.city || city,
    source: 'itboy',
    timezone: 'Asia/Shanghai',
    current: {
      temperatureC: Number(payload.data.wendu),
      humidity: payload.data.shidu,
      condition: days[0].type,
      airQuality: payload.data.quality,
      advice: payload.data.ganmao,
    },
    forecast: days.map(row => ({
      date: String(row.ymd),
      condition: String(row.type || ''),
      high: String(row.high || ''),
      low: String(row.low || ''),
      wind: [row.fx, row.fl].filter(Boolean).join(' '),
      advice: row.notice ? String(row.notice) : undefined,
    })),
  }
}

async function fetchOpenMeteo(city: string, fetcher: JsonFetcher): Promise<WeatherReport> {
  const geo = await fetcher(`${GEOCODING_URL}?name=${encodeURIComponent(city)}&count=1&language=zh&format=json`)
  const loc = geo?.results?.[0]
  if (!loc) throw new Error(`未找到城市：${city}`)
  const url = `${FORECAST_URL}?latitude=${loc.latitude}&longitude=${loc.longitude}&current=temperature_2m,relative_humidity_2m,weather_code&daily=weather_code,temperature_2m_max,temperature_2m_min&timezone=Asia%2FShanghai&forecast_days=3`
  const data = await fetcher(url)
  const times: string[] = data?.daily?.time ?? []
  return {
    city: loc.name || city,
    source: 'open-meteo',
    timezone: 'Asia/Shanghai',
    current: {
      temperatureC: Number(data?.current?.temperature_2m ?? 0),
      humidity: data?.current?.relative_humidity_2m != null ? `${data.current.relative_humidity_2m}%` : undefined,
      condition: WEATHER_CODES[Number(data?.current?.weather_code)] ?? '未知',
    },
    forecast: times.map((d, i) => ({
      date: d,
      condition: WEATHER_CODES[Number(data?.daily?.weather_code?.[i])] ?? '未知',
      high: `${data?.daily?.temperature_2m_max?.[i] ?? ''}℃`,
      low: `${data?.daily?.temperature_2m_min?.[i] ?? ''}℃`,
    })),
  }
}

export async function getCityWeather(
  city = '北京',
  opts: { refresh?: boolean; fetcher?: JsonFetcher; now?: Date } = {},
): Promise<WeatherReport> {
  const norm = normalizeCity(city)
  const nowMs = (opts.now ?? new Date()).getTime()
  if (!opts.refresh) {
    const cached = weatherCache.get(norm)
    if (cached && cached.expiresAt > nowMs) return cached.report
  }
  const fetcher = opts.fetcher ?? defaultFetcher
  const today = beijingClock(opts.now ?? new Date()).date
  const code = CITY_CODES[norm]
  let report: WeatherReport
  if (code) {
    try {
      report = await fetchItboy(norm, code, fetcher, today)
    } catch {
      report = await fetchOpenMeteo(norm, fetcher)
    }
  } else {
    report = await fetchOpenMeteo(norm, fetcher)
  }
  weatherCache.set(norm, { expiresAt: nowMs + CACHE_TTL_MS, report })
  return report
}

export function apply(ctx: Context) {
  ctx.tools.register(defineTool({
    name: 'qghy_get_weather',
    description: '查询指定中国城市的实时天气和未来 3 天预报（含温度、天气现象与穿衣/出行建议），同时返回当前北京时间。',
    parameters: {
      city: { type: 'string', description: '城市名称，例如 北京、上海、杭州，默认 北京' },
      refresh: { type: 'boolean', description: '是否强制跳过 15 分钟缓存重新查询' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args) {
      const clock = beijingClock()
      try {
        const report = await getCityWeather(args.city || '北京', { refresh: Boolean(args.refresh) })
        return JSON.stringify({ now: clock, weather: report })
      } catch (error) {
        return JSON.stringify({ now: clock, error: `天气查询暂时不可用：${(error as Error).message}` })
      }
    },
  }))
}
