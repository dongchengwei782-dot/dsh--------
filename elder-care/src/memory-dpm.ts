// DPM-Pack：面向养老照护多会话系统的解耦原子指针记忆、实体—指针二部图 PPR、
// 混合宽面前沿、状态条件化步进边际选证与 100% 原文可溯源预算自适应装箱。
// 核心安全红线：索引层的原子声明（claim）仅用于检索、图游走与边际选证，绝不替代用户原话进入读者正文。
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export type Modality = 'FACT' | 'PLAN' | 'PREF' | 'UPDATE' | 'RAW'

export interface DpmSourceRow {
  id: string
  patient_id: string
  session_id: string | null
  seq: number | null
  quote: string
  kind: string
  recorded_at: string
  hash: string
}

export interface AtomicPointer {
  pointerId: string
  patientId: string
  sourceId: string
  sessionId: string
  sessionDate: string
  speaker: string
  modality: Exclude<Modality, 'RAW'>
  claim: string
  sourceQuote: string
  entities: string[]
  carriedEntities?: string[]
  resolvedDates: string[]
}

export interface PackedSpan {
  sourceId: string
  sessionId: string
  recordedAt: string
  kind: string
  factStatus?: string
  factId?: string
  start: number
  end: number
  verbatimText: string
  tags: string[]
  escort?: boolean
}

export interface DpmPackResult {
  context: string
  tokens: number
  budget: number
  verbatimTraceable: boolean
  stopReason: string
  timeline: string
  selectedIds: string[]
  coreIds: string[]
  cushionIds: string[]
  upgradedSourceIds: string[]
  escortSourceIds: string[]
  bridgedEntities: string[]
  spans: PackedSpan[]
  stepTrace: Array<{ step: number; bestId: string; logit: number; probability: number; candidates: number }>
  frontierStats: { totalPointers: number; totalSources: number; pointerFrontier: number; rawFrontier: number; shortlist: number }
}

export interface PackOptions {
  budgetTokens?: number
  mode?: 'stepwise' | 'oneshot'
  referenceDate?: string
  pointerSlots?: number
  rawSlots?: number
  shortlistLimit?: number
  maxSteps?: number
  stopProbability?: number
  emptyBelowProbability?: number
  excludeSourceIds?: ReadonlySet<string>
}

const DIM = 512
const CJK_RE = /[\u4e00-\u9fff]/g
const WORD_RE = /[a-z0-9]+(?:\.[0-9]+)?/gi
const SENTENCE_SPLIT_RE = /[。！？!?；;\r\n]+/g
const CLAUSE_SPLIT_RE = /，(?:而且|另外|不过|但是|但|同时|还有|并且|后来)|；/g
const ANAPHOR_START_RE = /^(?:他|她|它|这药|那药|这种药|那种药|这个药|那个药|这检查|那次|当时|后来|结果|那会儿|之后|接着)/
const PRONOUN_ANY_RE = /(?:他|她|它|这药|那药|这种药|这个药|那个药|那项检查|这个检查|那次|当时)/
const TIME_QUERY_RE = /(?:什么时候|何时|哪天|几号|多久|多长时间|几天|几周|几个月|先后|顺序|最近|上次|第一次|变化|改.*药|停.*药|间隔|相隔)/
const PURE_QUESTION_RE = /[?？]\s*$|^(?:请问|想问|问一下|帮我(?:看|查|盘点|汇总|算))|(?:吗|呢|哪些|什么|怎么回事|怎么办|多少|能不能|可不可以|要不要|好不好|行不行|对不对|打了吗|停吗)[?？。！!]*$/

// 养老照护常见同义词归一（首项为规范具体实体，@cat: 前缀为宽泛上位类，仅在开放汇总提问时激活高权重）
const SYNONYM_CONCEPTS: Array<[RegExp, string[]]> = [
  [/(?:无痛)?胃镜|上消化道内镜/g, ['胃镜', '内镜检查', '@cat:医院检查']],
  [/(?:无痛)?肠镜|结肠镜/g, ['肠镜', '内镜检查', '@cat:医院检查']],
  [/动态心电图|24小时心电图|holter/gi, ['动态心电图', '心电图', '@cat:医院检查']],
  [/心脏彩超|超声心动图/g, ['心脏彩超', '@cat:医院检查']],
  [/核磁共振|核磁|mri/gi, ['核磁检查', '@cat:医院检查']],
  [/胸部ct|头颅ct|\bct\b/gi, ['ct检查', '@cat:医院检查']],
  [/抽血|验血|血常规|生化检查|肝肾功能/g, ['抽血化验', '@cat:医院检查']],
  [/凝血(?:功能|四项)?|\binr\b|国际标准化比值/gi, ['inr', '凝血检查', '@cat:医院检查']],
  [/(?:去医院|做个?|预约|约了).{0,4}检查|体检|化验/g, ['@cat:医院检查']],
  [/糖化血红蛋白|hba1c/gi, ['糖化血红蛋白']],
  [/心房颤动|房颤/g, ['心房颤动']],
  [/高血压|血压偏高|血压高/g, ['高血压', '血压']],
  [/低血压|血压偏低/g, ['低血压', '血压']],
  [/骨关节炎|退行性关节炎|膝关节炎/g, ['骨关节炎', '膝盖疼痛', '@cat:不适症状']],
  [/膝盖疼|膝盖痛|右膝.*痛|左膝.*痛|关节痛|关节疼|刺痛/g, ['膝盖疼痛', '@cat:不适症状']],
  [/大便发黑|柏油样便|黑便/g, ['黑便', '消化道出血警示', '@cat:不适症状']],
  [/呕血|吐血/g, ['呕血', '消化道出血警示', '@cat:不适症状']],
  [/牙龈出血|刷牙出血|带血丝/g, ['牙龈出血', '@cat:不适症状']],
  [/鼻出血|流鼻血/g, ['鼻出血', '@cat:不适症状']],
  [/头晕|眩晕|头昏|发晕/g, ['头晕', '@cat:不适症状']],
  [/头痛|头疼/g, ['头痛', '@cat:不适症状']],
  [/(?:脚|腿|踝|脚背|下肢|小腿|眼睑).{0,2}肿|水肿|浮肿/g, ['水肿', '@cat:不适症状']],
  [/抽筋|痉挛|小腿抽筋/g, ['小腿抽筋', '@cat:不适症状']],
  [/滑倒|摔倒|跌倒|滑了一下|摔了一跤|绊倒|磕青|意外情况|意外事件/g, ['跌倒', '@cat:不适症状']],
  [/胸闷|心慌|心悸|气短|喘不上气/g, ['心慌胸闷', '@cat:不适症状']],
  [/拉肚子|腹泻|稀便/g, ['腹泻', '@cat:不适症状']],
  [/腹胀|肚子胀|胃胀|反酸|烧心|胃痛|胃疼/g, ['腹胀胃痛', '@cat:不适症状']],
  [/不舒服|不适|异常症状|哪些症状|什么症状|不良反应|哪儿疼|异常情况/g, ['@cat:不适症状']],
  [/失眠|睡不着|起夜|夜尿|睡眠差|睡不好/g, ['夜尿与睡眠']],
  [/华法林/g, ['华法林', '抗凝药', '@cat:用药']],
  [/阿司匹林/g, ['阿司匹林', '抗血小板药', '@cat:用药']],
  [/氯吡格雷|波立维/g, ['氯吡格雷', '抗血小板药', '@cat:用药']],
  [/利伐沙班|拜瑞妥|达比加群/g, ['新型口服抗凝药', '抗凝药', '@cat:用药']],
  [/布洛芬|芬必得|塞来昔布|双氯芬酸|止痛药|消炎止痛药/g, ['非甾体止痛药', '止痛药', '@cat:用药']],
  [/对乙酰氨基酚|泰诺林|扑热息痛/g, ['对乙酰氨基酚', '止痛退烧药', '@cat:用药']],
  [/氨氯地平|络活喜|硝苯地平|拜新同|缬沙坦|厄贝沙坦|美托洛尔|倍他乐克|降压药/g, ['降压药', '@cat:用药']],
  [/托拉塞米|呋塞米|速尿|氢氯噻嗪|利尿剂|利尿药/g, ['托拉塞米类利尿药', '@cat:用药']],
  [/阿托伐他汀|立普妥|瑞舒伐他汀|他汀/g, ['他汀降脂药', '@cat:用药']],
  [/二甲双胍|格列美脲|胰岛素|达格列净|降糖药/g, ['降糖药', '@cat:用药']],
  [/奥美拉唑|泮托拉唑|雷贝拉唑|护胃药/g, ['护胃药', '@cat:用药']],
  [/(?:吃|停|换|调).{0,3}药|在用药物|药单/g, ['@cat:用药']],
  [/钙片|碳酸钙|维生素d|骨化三醇|补.{0,2}钙/gi, ['补钙', '@cat:饮食']],
  [/牛奶|纯牛奶|酸奶|舒化奶|豆浆|奶制品|乳制品|喝奶/g, ['乳制品', '@cat:饮食']],
  [/小米粥|燕麦|低盐|清淡|咸菜|香菜|海鲜|饮食|吃什么|忌口/g, ['@cat:饮食']],
  [/散步|走路|快走|太极|运动|锻炼|活动/g, ['日常运动']],
  [/流感疫苗|肺炎疫苗|带状疱疹疫苗|疫苗/g, ['疫苗接种']],
]

const EXPLICIT_ENTITY_PATTERNS: RegExp[] = [
  /(?:华法林|阿司匹林|布洛芬|芬必得|氨氯地平|络活喜|托拉塞米|呋塞米|美托洛尔|倍他乐克|二甲双胍|胰岛素|阿托伐他汀|瑞舒伐他汀|氯吡格雷|利伐沙班|达比加群|奥美拉唑|泮托拉唑|对乙酰氨基酚|泰诺林|硝苯地平|缬沙坦|厄贝沙坦|地高辛|褪黑素|碳酸钙|钙片|维生素D|舒化奶|纯牛奶|酸奶)/gi,
  /[\u4e00-\u9fff]{2,6}(?:片|胶囊|颗粒|滴眼液|注射液|软膏|沙坦|地平|洛尔|普利|他汀|拉唑|西林|头孢)/g,
  /(?:无痛胃镜|胃镜|无痛肠镜|肠镜|动态心电图|心电图|心脏彩超|血常规|凝血功能|凝血|\bINR\b|糖化血红蛋白|肌酐|肝肾功能|血压|血糖|体温|体重|心率|血氧|骨密度|流感疫苗|肺炎疫苗|带状疱疹疫苗)/gi,
  /(?:心房颤动|房颤|高血压|糖尿病|冠心病|骨关节炎|头晕|头痛|黑便|大便发黑|呕血|牙龈出血|鼻出血|脚踝水肿|下肢水肿|水肿|小腿抽筋|抽筋|失眠|起夜|夜尿|滑倒|摔倒|跌倒|腹胀|腹泻|拉肚子|便秘|胸闷|心慌|气短|低血糖|膝盖疼|右膝|左膝|左肘|右肘|青霉素|磺胺)/gi,
  /[张王李赵刘陈杨黄周吴徐孙胡朱高林何郭马罗][\u4e00-\u9fff]{0,2}(?:主任|医生|大夫|医师|药师|护士)/g,
  /(?:心内科|消化科|骨科|神经内科|内分泌科|肾内科|呼吸科|老年科|急诊科|康复科)/g,
  /(?:大姐|大哥|大女儿|小女儿|二女儿|大儿子|小儿子|老伴|护工阿姨|护工)/g,
]

// 严格单调的参考 token 计量：子串 token 数永不超过父串 token 数（兼容 cl100k_base 量级）。
export function estimateTokens(text: string): number {
  if (!text) return 0
  let count = 0
  let asciiRun = 0
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    const isAsciiWord = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
    if (isAsciiWord) {
      asciiRun++
    } else {
      if (asciiRun > 0) {
        count += Math.ceil(asciiRun / 4)
        asciiRun = 0
      }
      if (code === 32 || code === 9) continue
      count += 1
    }
  }
  if (asciiRun > 0) count += Math.ceil(asciiRun / 4)
  return count
}

export function normalizeText(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
}

function sigmoid(x: number): number {
  const clamped = Math.max(-60, Math.min(60, x))
  return 1 / (1 + Math.exp(-clamped))
}

function logitThreshold(p: number): number {
  const clamped = Math.max(1e-6, Math.min(1 - 1e-6, p))
  return Math.log(clamped / (1 - clamped))
}

function hashFeature(token: string, seed = 0x811c9dc5): number {
  let h = seed >>> 0
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

export function lexicalTerms(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase()
  const out: string[] = []
  for (const w of normalized.match(WORD_RE) ?? []) out.push(w)
  for (const run of normalized.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) out.push(run)
    for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2))
    for (let i = 0; i + 2 < run.length; i++) out.push(run.slice(i, i + 3))
  }
  for (const [re, concepts] of SYNONYM_CONCEPTS) {
    re.lastIndex = 0
    if (re.test(normalized)) {
      for (const c of concepts) out.push(`#${c.toLowerCase()}`)
    }
  }
  return out
}

// L2 归一化特征哈希稠密向量（支持精确余弦相似度与 Gram-Schmidt 正交残差投影）
export function embedText(text: string, extraEntities: readonly string[] = []): Float64Array {
  const vec = new Float64Array(DIM)
  const add = (feat: string, weight: number) => {
    const h1 = hashFeature(feat, 0x811c9dc5)
    const h2 = hashFeature(feat, 0x9e3779b9)
    const idx = h1 % DIM
    const sign = (h2 & 1) === 0 ? 1 : -1
    vec[idx] += sign * weight
  }
  const normalized = text.normalize('NFKC').toLowerCase()
  for (const w of normalized.match(WORD_RE) ?? []) add(`w:${w}`, 1.6)
  for (const run of normalized.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) add(`c1:${run}`, 0.8)
    for (let i = 0; i + 1 < run.length; i++) add(`c2:${run.slice(i, i + 2)}`, 1.0)
    for (let i = 0; i + 2 < run.length; i++) add(`c3:${run.slice(i, i + 3)}`, 1.25)
  }
  for (const [re, concepts] of SYNONYM_CONCEPTS) {
    re.lastIndex = 0
    if (re.test(normalized)) {
      for (const c of concepts) add(`sem:${c.toLowerCase()}`, c.startsWith('@cat:') ? 0.55 : 2.3)
    }
  }
  for (const ent of extraEntities) add(`ent:${ent.toLowerCase()}`, ent.startsWith('@cat:') ? 0.45 : 2.1)
  let norm = 0
  for (let i = 0; i < DIM; i++) norm += vec[i] * vec[i]
  norm = Math.sqrt(norm)
  if (norm > 1e-12) {
    for (let i = 0; i < DIM; i++) vec[i] /= norm
  }
  return vec
}

export function dot(a: Float64Array, b: Float64Array): number {
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i] * b[i]
  return s
}

export function extractLiteralEntities(text: string): string[] {
  const found = new Set<string>()
  const normalized = text.normalize('NFKC')
  for (const pattern of EXPLICIT_ENTITY_PATTERNS) {
    pattern.lastIndex = 0
    for (const m of normalized.matchAll(pattern)) {
      const clean = m[0].trim().toLowerCase()
      if (clean && clean.length <= 16) {
        found.add(clean)
        const stem = clean.replace(/(?:肠溶|缓释|控释|分散|咀嚼)?(?:片|胶囊|颗粒|胶丸|滴眼液|注射液|软膏|钠)$/, '')
        if (stem.length >= 2 && stem !== clean) found.add(stem)
      }
    }
  }
  return [...found]
}

export function extractEntities(text: string): string[] {
  const found = new Set<string>(extractLiteralEntities(text))
  const normalized = text.normalize('NFKC')
  for (const [re, concepts] of SYNONYM_CONCEPTS) {
    re.lastIndex = 0
    if (re.test(normalized)) {
      for (const c of concepts) found.add(c.toLowerCase())
    }
  }
  return [...found]
}

export function classifyModality(clause: string): Exclude<Modality, 'RAW'> {
  if (/(?:改成|改为|调成|调为|调整为|加量|减量|停用|停药|先停|提前停|换药|换成|换用|改到|改期|推迟到|取消了|恢复为|不再吃|不再用|最新药单|从.{1,12}改)/.test(clause)) {
    return 'UPDATE'
  }
  if (/(?:打算|准备|计划|约了|预约了|约上|下周|明天|后天|下个月|准备去|想去|还没去|还没打|尚未|待查|周[一二三四五六日天].{0,6}(?:去|做|查|复诊))/.test(clause)) {
    return 'PLAN'
  }
  if (/(?:喜欢|爱吃|不吃|忌口|习惯|偏好|不爱吃|讨厌|怕冷|怕吵|喝.{1,8}没事|吃.{1,8}没事|对.{1,8}不耐受)/.test(clause)) {
    return 'PREF'
  }
  return 'FACT'
}

function isoDay(recordedAt: string): string | undefined {
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(recordedAt)
  if (m) return m[1]
  const t = Date.parse(recordedAt)
  if (!Number.isFinite(t)) return undefined
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t))
}

function shiftIsoDay(anchor: string, deltaDays: number): string {
  const d = new Date(`${anchor}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + deltaDays)
  return d.toISOString().slice(0, 10)
}

const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 }
const WEEKDAY_MAP: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 }

function parseCnSmallInt(raw: string): number | undefined {
  if (/^\d+$/.test(raw)) return Number(raw)
  if (raw in CN_NUM) return CN_NUM[raw]
  if (raw.length === 2 && raw[0] === '十' && raw[1] in CN_NUM) return 10 + CN_NUM[raw[1]]
  return undefined
}

export function resolveDates(text: string, recordedAt: string): string[] {
  const anchor = isoDay(recordedAt)
  const out = new Set<string>()
  for (const m of text.matchAll(/\b(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/g)) {
    const iso = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`
    if (Number.isFinite(Date.parse(`${iso}T00:00:00Z`))) out.add(iso)
  }
  if (!anchor) return [...out].sort()
  const year = anchor.slice(0, 4)
  for (const m of text.matchAll(/(?<!\d)(\d{1,2})月(\d{1,2})[日号]/g)) {
    const iso = `${year}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`
    if (Number.isFinite(Date.parse(`${iso}T00:00:00Z`))) out.add(iso)
  }
  if (/(?:今天|今日|当天)/.test(text)) out.add(anchor)
  if (/(?:昨天|昨日)/.test(text)) out.add(shiftIsoDay(anchor, -1))
  if (/前天/.test(text) && !/大前天/.test(text)) out.add(shiftIsoDay(anchor, -2))
  if (/大前天/.test(text)) out.add(shiftIsoDay(anchor, -3))
  if (/(?:明天|明日)/.test(text)) out.add(shiftIsoDay(anchor, 1))
  if (/后天/.test(text) && !/大后天/.test(text)) out.add(shiftIsoDay(anchor, 2))
  if (/大后天/.test(text)) out.add(shiftIsoDay(anchor, 3))
  for (const m of text.matchAll(/(\d{1,2}|[一二两三四五六七八九十]{1,2})天(前|后)/g)) {
    const n = parseCnSmallInt(m[1])
    if (n !== undefined && n <= 90) out.add(shiftIsoDay(anchor, m[2] === '前' ? -n : n))
  }
  for (const m of text.matchAll(/(上周|这周|本周|下周)([一二三四五六日天])/g)) {
    const baseDate = new Date(`${anchor}T00:00:00Z`)
    const currentDow = baseDate.getUTCDay() === 0 ? 7 : baseDate.getUTCDay()
    const targetDow = WEEKDAY_MAP[m[2]]
    const weekShift = m[1] === '上周' ? -7 : m[1] === '下周' ? 7 : 0
    out.add(shiftIsoDay(anchor, weekShift + (targetDow - currentDow)))
  }
  return [...out].sort()
}

export function sentenceRanges(text: string): Array<[number, number]> {
  const raw: Array<[number, number]> = []
  let start = 0
  SENTENCE_SPLIT_RE.lastIndex = 0
  for (const match of text.matchAll(SENTENCE_SPLIT_RE)) {
    const end = match.index! + match[0].length
    if (end > start) raw.push([start, end])
    start = end
  }
  if (start < text.length) raw.push([start, text.length])
  const refined: Array<[number, number]> = []
  for (const [lo, hi] of raw) {
    const chunk = text.slice(lo, hi)
    if (estimateTokens(chunk) > 48) {
      let subStart = 0
      CLAUSE_SPLIT_RE.lastIndex = 0
      for (const m of chunk.matchAll(CLAUSE_SPLIT_RE)) {
        const cut = m.index!
        if (cut - subStart >= 8) {
          refined.push([lo + subStart, lo + cut])
          subStart = cut + 1
        }
      }
      if (subStart < chunk.length) refined.push([lo + subStart, hi])
    } else {
      refined.push([lo, hi])
    }
  }
  const trimmed: Array<[number, number]> = []
  for (const [lo, hi] of refined) {
    const sub = text.slice(lo, hi)
    const lead = sub.length - sub.trimStart().length
    const tail = sub.length - sub.trimEnd().length
    const a = lo + lead
    const b = hi - tail
    if (a < b) trimmed.push([a, b])
  }
  return trimmed
}

// 从单条来源及同会话前序轮次提取绑定精确原文字面引文的去语境化原子指针
export function extractAtomicPointers(
  source: DpmSourceRow,
  precedingInSession: readonly DpmSourceRow[] = [],
  maxPointers = 6,
): AtomicPointer[] {
  const quoteText = source.quote
  if (!quoteText || !quoteText.trim()) return []
  const ranges = sentenceRanges(quoteText)
  if (!ranges.length) return []
  const sessionDate = isoDay(source.recorded_at) ?? source.recorded_at.slice(0, 10)
  const sessionId = source.session_id ?? `src:${source.id}`
  const speaker = source.kind === 'user' ? '家属/患者' : source.kind === 'manual' || source.kind === 'review' ? '档案录入' : '系统记录'

  // 前序上下文具体字面实体池（仅用于补充同会话指代消解，避免把宽泛概念标成指代）
  const contextEntities: string[] = []
  for (const prev of precedingInSession.slice(-2)) {
    for (const ent of extractLiteralEntities(prev.quote)) {
      if (!contextEntities.includes(ent)) contextEntities.push(ent)
    }
  }

  const pointers: AtomicPointer[] = []
  const seenSig = new Set<string>()
  const intraTurnLiterals: string[] = []

  for (const [a, b] of ranges) {
    if (pointers.length >= maxPointers) break
    const verbatimSlice = quoteText.slice(a, b)
    if (verbatimSlice.length < 3) continue
    // 纯提问句不作为患者事实/计划指针入库，防止历史提问污染记忆或自回显
    if (source.kind === 'user' && PURE_QUESTION_RE.test(verbatimSlice.trim())) continue
    // 强制字面子串校验（Verbatim Quote & Ownership Check）
    if (!quoteText.includes(verbatimSlice)) continue

    const ownLiterals = extractLiteralEntities(verbatimSlice)
    const ownEntities = extractEntities(verbatimSlice)
    const resolvedDates = resolveDates(verbatimSlice, source.recorded_at)
    const modality = classifyModality(verbatimSlice)

    const carried: string[] = []
    if (PRONOUN_ANY_RE.test(verbatimSlice) || ownLiterals.length === 0) {
      const pool = [...intraTurnLiterals, ...contextEntities]
      for (const ent of pool) {
        if (!ownLiterals.includes(ent) && carried.length < 3) {
          carried.push(ent)
        }
      }
    }
    for (const ent of ownLiterals) {
      if (!intraTurnLiterals.includes(ent)) intraTurnLiterals.unshift(ent)
    }

    const allEntities = [...new Set([...ownEntities, ...carried])].slice(0, 10)
    if (!allEntities.length) {
      const fallback = normalizeText(verbatimSlice).slice(0, 12).trim()
      if (fallback) allEntities.push(fallback)
    }

    // 索引层去语境化声明（仅存索引用于检索/选证，绝不进入读者正文）
    const prefixParts: string[] = []
    if (carried.length) prefixParts.push(`指代:${carried.slice(0, 2).join('、')}`)
    if (resolvedDates.length) prefixParts.push(`日期:${resolvedDates.join(',')}`)
    const singleLine = verbatimSlice.replace(/\s+/g, ' ').trim()
    const claim = (prefixParts.length ? `(${prefixParts.join(' | ')}) ${singleLine}` : singleLine).slice(0, 220)

    const sig = `${modality}|${normalizeText(singleLine)}`
    if (seenSig.has(sig)) continue
    seenSig.add(sig)

    const digest = createHash('sha256').update(`${source.id}:${a}:${b}:${modality}`).digest('hex').slice(0, 12)
    pointers.push({
      pointerId: `P_${digest}`,
      patientId: source.patient_id,
      sourceId: source.id,
      sessionId,
      sessionDate,
      speaker,
      modality,
      claim,
      sourceQuote: verbatimSlice,
      entities: allEntities,
      carriedEntities: carried.length ? carried : undefined,
      resolvedDates,
    })
  }
  return pointers
}

class MiniBM25 {
  private docs: string[][]
  private df = new Map<string, number>()
  private avgdl: number
  constructor(texts: string[]) {
    this.docs = texts.map(lexicalTerms)
    let total = 0
    for (const terms of this.docs) {
      total += terms.length
      for (const t of new Set(terms)) this.df.set(t, (this.df.get(t) ?? 0) + 1)
    }
    this.avgdl = this.docs.length ? total / this.docs.length : 1
  }
  scoreAll(query: string, k1 = 1.5, b = 0.75): Float64Array {
    const qTerms = [...new Set(lexicalTerms(query))]
    const n = this.docs.length
    const scores = new Float64Array(n)
    if (!n || !qTerms.length) return scores
    for (let i = 0; i < n; i++) {
      const doc = this.docs[i]
      if (!doc.length) continue
      const tf = new Map<string, number>()
      for (const t of doc) tf.set(t, (tf.get(t) ?? 0) + 1)
      let s = 0
      for (const qt of qTerms) {
        const f = tf.get(qt) ?? 0
        if (!f) continue
        const df = this.df.get(qt) ?? 0
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5))
        s += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (doc.length / Math.max(1, this.avgdl)))))
      }
      scores[i] = s
    }
    return scores
  }
}

// 无向实体—指针二部图个性化 PageRank（PPR, damping = 0.85）
export class EntityPointerGraph {
  readonly pointerIds: string[]
  readonly entityKeys: string[]
  private start: Int32Array
  private end: Int32Array
  private denom: Float64Array
  private degree: Float64Array
  readonly size: number

  constructor(pointers: readonly AtomicPointer[]) {
    this.pointerIds = pointers.map(p => p.pointerId)
    const entitySet = new Set<string>()
    for (const p of pointers) for (const e of p.entities) entitySet.add(e)
    this.entityKeys = [...entitySet].sort()
    const entIndex = new Map(this.entityKeys.map((k, idx) => [k, pointers.length + idx]))
    const left: number[] = []
    const right: number[] = []
    for (let pIdx = 0; pIdx < pointers.length; pIdx++) {
      for (const e of new Set(pointers[pIdx].entities)) {
        const eIdx = entIndex.get(e)
        if (eIdx !== undefined) {
          left.push(pIdx, eIdx)
          right.push(eIdx, pIdx)
        }
      }
    }
    this.size = pointers.length + this.entityKeys.length
    this.start = Int32Array.from(left)
    this.end = Int32Array.from(right)
    this.degree = new Float64Array(this.size)
    for (let i = 0; i < this.start.length; i++) this.degree[this.start[i]] += 1
    this.denom = new Float64Array(this.size)
    for (let i = 0; i < this.size; i++) this.denom[i] = Math.max(1, this.degree[i])
  }

  retrieve(query: string, pointerCosines: Float64Array, limit: number, damping = 0.85): string[] {
    const pCount = this.pointerIds.length
    if (!pCount) return []
    const qEntities = new Set(extractEntities(query))
    const qNorm = normalizeText(query)
    const matchedEntityNodes: number[] = []
    for (let i = 0; i < this.entityKeys.length; i++) {
      const key = this.entityKeys[i]
      if (qEntities.has(key) || (key.length >= 2 && qNorm.includes(key))) {
        matchedEntityNodes.push(pCount + i)
      }
    }
    const temp = 0.15
    let maxLogit = -Infinity
    for (let i = 0; i < pCount; i++) if (pointerCosines[i] / temp > maxLogit) maxLogit = pointerCosines[i] / temp
    const dense = new Float64Array(pCount)
    let denseSum = 0
    for (let i = 0; i < pCount; i++) {
      dense[i] = Math.exp(pointerCosines[i] / temp - maxLogit)
      denseSum += dense[i]
    }
    const entityMass = matchedEntityNodes.length > 0 ? 0.55 : 0
    const prior = new Float64Array(this.size)
    for (let i = 0; i < pCount; i++) prior[i] = ((1 - entityMass) * dense[i]) / Math.max(1e-12, denseSum)
    if (matchedEntityNodes.length > 0) {
      const share = entityMass / matchedEntityNodes.length
      for (const node of matchedEntityNodes) prior[node] = share
    }
    let rank = Float64Array.from(prior)
    for (let iter = 0; iter < 40; iter++) {
      const next = new Float64Array(this.size)
      let danglingMass = 0
      for (let i = 0; i < this.size; i++) if (this.degree[i] === 0) danglingMass += rank[i]
      for (let e = 0; e < this.start.length; e++) {
        const u = this.start[e]
        const v = this.end[e]
        next[v] += damping * (rank[u] / this.denom[u])
      }
      const restartScale = 1 - damping + damping * danglingMass
      let diff = 0
      for (let i = 0; i < this.size; i++) {
        next[i] += restartScale * prior[i]
        diff += Math.abs(next[i] - rank[i])
      }
      rank = next
      if (diff <= 1e-6) break
    }
    const indices = Array.from({ length: pCount }, (_, i) => i)
    indices.sort((a, b) => rank[b] - rank[a] || a - b)
    return indices.slice(0, limit).map(i => this.pointerIds[i])
  }
}

function mergeIntervals(intervals: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...intervals].sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const out: Array<[number, number]> = []
  for (const [lo, hi] of sorted) {
    if (out.length && lo <= out[out.length - 1][1]) {
      out[out.length - 1] = [out[out.length - 1][0], Math.max(out[out.length - 1][1], hi)]
    } else {
      out.push([lo, hi])
    }
  }
  return out
}

function quoteWindowRange(fullText: string, quote: string | undefined, minTokens = 18): [number, number] {
  if (!quote) return [0, fullText.length]
  const idx = fullText.indexOf(quote)
  if (idx < 0) return [0, fullText.length]
  const stop = idx + quote.length
  const ranges = sentenceRanges(fullText)
  const hits: number[] = []
  for (let i = 0; i < ranges.length; i++) {
    if (ranges[i][0] < stop && idx < ranges[i][1]) hits.push(i)
  }
  if (!hits.length) return [idx, stop]
  let a = Math.min(idx, ranges[hits[0]][0])
  let b = Math.max(stop, ranges[hits[hits.length - 1]][1])
  if (estimateTokens(fullText.slice(a, b)) < minTokens && hits.length === 1) {
    if (hits[0] + 1 < ranges.length) b = ranges[hits[0] + 1][1]
    else if (hits[0] > 0) a = ranges[hits[0] - 1][0]
  }
  return [a, b]
}

function rawWindowRange(fullText: string, query: string, maxTokens = 96): [number, number] {
  if (estimateTokens(fullText) <= maxTokens) return [0, fullText.length]
  const ranges = sentenceRanges(fullText)
  if (!ranges.length) return [0, fullText.length]
  const qSet = new Set(lexicalTerms(query))
  let bestIdx = 0
  let bestOverlap = -1
  for (let i = 0; i < ranges.length; i++) {
    const terms = lexicalTerms(fullText.slice(ranges[i][0], ranges[i][1]))
    const overlap = terms.filter(t => qSet.has(t)).length
    if (overlap > bestOverlap) {
      bestOverlap = overlap
      bestIdx = i
    }
  }
  let [a, b] = ranges[bestIdx]
  for (const nb of [bestIdx + 1, bestIdx - 1]) {
    if (nb >= 0 && nb < ranges.length) {
      const la = Math.min(a, ranges[nb][0])
      const rb = Math.max(b, ranges[nb][1])
      if (estimateTokens(fullText.slice(la, rb)) <= maxTokens) {
        a = la
        b = rb
      }
    }
  }
  return [a, b]
}

// SQLite 持久化的患者隔离 DPM-Pack 引擎
export class DpmMemoryIndex {
  readonly db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.db = db
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_pointers(
        pointer_id TEXT PRIMARY KEY,
        patient_id TEXT NOT NULL REFERENCES patients(id),
        source_id TEXT NOT NULL REFERENCES sources(id),
        session_id TEXT NOT NULL,
        session_date TEXT NOT NULL,
        speaker TEXT NOT NULL,
        modality TEXT NOT NULL,
        claim TEXT NOT NULL,
        source_quote TEXT NOT NULL,
        entities_json TEXT NOT NULL,
        dates_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_pointers_patient ON memory_pointers(patient_id, source_id);
      CREATE TABLE IF NOT EXISTS memory_pointer_entities(
        patient_id TEXT NOT NULL,
        entity TEXT NOT NULL,
        pointer_id TEXT NOT NULL REFERENCES memory_pointers(pointer_id) ON DELETE CASCADE,
        PRIMARY KEY(patient_id, entity, pointer_id)
      );
      CREATE TABLE IF NOT EXISTS memory_indexed_sources(
        source_id TEXT PRIMARY KEY,
        patient_id TEXT NOT NULL,
        source_hash TEXT NOT NULL,
        indexed_at TEXT NOT NULL
      );
    `)
  }

  // 幂等索引单条来源；助手转述不进入患者指针库，避免模型输出反向污染患者记忆。
  indexSource(patientId: string, sourceId: string): AtomicPointer[] {
    const row = this.db.prepare('SELECT * FROM sources WHERE id=? AND patient_id=?').get(sourceId, patientId) as DpmSourceRow | undefined
    if (!row || !['user', 'manual', 'review', 'seed', 'import'].includes(row.kind)) return []
    const existing = this.db.prepare('SELECT source_hash FROM memory_indexed_sources WHERE source_id=?').get(sourceId) as { source_hash: string } | undefined
    if (existing && existing.source_hash === row.hash) {
      return this.pointersForSource(patientId, sourceId)
    }
    const preceding: DpmSourceRow[] = row.session_id
      ? (this.db.prepare(
          `SELECT * FROM sources WHERE patient_id=? AND session_id=? AND kind='user' AND id!=?
           AND recorded_at<=? ORDER BY COALESCE(seq, 0) DESC, recorded_at DESC LIMIT 2`,
        ).all(patientId, row.session_id, row.id, row.recorded_at) as unknown as DpmSourceRow[]).reverse()
      : []

    const pointers = extractAtomicPointers(row, preceding)
    this.db.prepare('DELETE FROM memory_pointer_entities WHERE patient_id=? AND pointer_id IN (SELECT pointer_id FROM memory_pointers WHERE source_id=?)').run(patientId, sourceId)
    this.db.prepare('DELETE FROM memory_pointers WHERE patient_id=? AND source_id=?').run(patientId, sourceId)
    const insertPointer = this.db.prepare(
      'INSERT OR REPLACE INTO memory_pointers VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    )
    const insertEntity = this.db.prepare(
      'INSERT OR IGNORE INTO memory_pointer_entities VALUES(?,?,?)',
    )
    for (const p of pointers) {
      insertPointer.run(
        p.pointerId, p.patientId, p.sourceId, p.sessionId, p.sessionDate,
        p.speaker, p.modality, p.claim, p.sourceQuote,
        JSON.stringify(p.entities), JSON.stringify(p.resolvedDates),
      )
      for (const ent of p.entities) insertEntity.run(p.patientId, ent, p.pointerId)
    }
    this.db.prepare('INSERT OR REPLACE INTO memory_indexed_sources VALUES(?,?,?,?)').run(
      sourceId, patientId, row.hash, new Date().toISOString(),
    )
    return pointers
  }

  // 确保该老人的所有历史来源均已建立原子指针索引（增量补建，O(未索引数)）
  ensurePatientIndexed(patientId: string): void {
    const unindexed = this.db.prepare(`
      SELECT s.id FROM sources s
      LEFT JOIN memory_indexed_sources m ON m.source_id = s.id AND m.source_hash = s.hash
      WHERE s.patient_id = ? AND s.kind IN ('user', 'manual', 'review', 'seed', 'import') AND m.source_id IS NULL
      ORDER BY s.recorded_at ASC, COALESCE(s.seq, 0) ASC, s.id ASC
    `).all(patientId) as Array<{ id: string }>
    for (const row of unindexed) this.indexSource(patientId, row.id)
  }

  pointersForSource(patientId: string, sourceId: string): AtomicPointer[] {
    return (this.db.prepare('SELECT * FROM memory_pointers WHERE patient_id=? AND source_id=? ORDER BY rowid').all(patientId, sourceId) as any[]).map(this.hydratePointer)
  }

  pointersForPatient(patientId: string): AtomicPointer[] {
    this.ensurePatientIndexed(patientId)
    return (this.db.prepare('SELECT * FROM memory_pointers WHERE patient_id=? ORDER BY session_date ASC, rowid ASC').all(patientId) as any[]).map(this.hydratePointer)
  }

  private hydratePointer(row: any): AtomicPointer {
    return {
      pointerId: row.pointer_id as string,
      patientId: row.patient_id as string,
      sourceId: row.source_id as string,
      sessionId: row.session_id as string,
      sessionDate: row.session_date as string,
      speaker: row.speaker as string,
      modality: row.modality as Exclude<Modality, 'RAW'>,
      claim: row.claim as string,
      sourceQuote: row.source_quote as string,
      entities: JSON.parse(row.entities_json as string),
      resolvedDates: JSON.parse(row.dates_json as string),
    }
  }

  // 在线检索 + 步进边际选证 + 100% 原文可溯源预算自适应打包
  pack(
    patientId: string,
    query: string,
    factStatusBySource: ReadonlyMap<string, { status: string; factId: string }> = new Map(),
    options: PackOptions = {},
  ): DpmPackResult {
    const budget = Math.max(80, Math.min(4000, Math.floor(options.budgetTokens ?? 500)))
    const mode = options.mode ?? 'stepwise'
    const pointerSlots = options.pointerSlots ?? 72
    const rawSlots = options.rawSlots ?? 24
    const shortlistLimit = options.shortlistLimit ?? 36
    const maxSteps = options.maxSteps ?? 8
    const stopProb = options.stopProbability ?? 0.50
    const emptyProb = options.emptyBelowProbability ?? 0.35

    this.ensurePatientIndexed(patientId)
    const allSources = this.db.prepare(
      `SELECT * FROM sources WHERE patient_id=? AND kind IN ('user', 'manual', 'review', 'seed', 'import')
       ORDER BY recorded_at ASC, COALESCE(seq, 0) ASC, id ASC`,
    ).all(patientId) as unknown as DpmSourceRow[]

    const sourceLookup = new Map<string, DpmSourceRow>()
    const sessionOrder = new Map<string, DpmSourceRow[]>()
    const excluded = options.excludeSourceIds
    for (const s of allSources) {
      if (excluded?.has(s.id)) continue
      // 过滤纯提问来源，避免把过去问过的问题当成事实证据塞回上下文
      if (s.kind === 'user' && sentenceRanges(s.quote).every(([a, b]) => PURE_QUESTION_RE.test(s.quote.slice(a, b).trim()))) continue
      // 过滤已被明确撤回或否认的来源（避免被否认的错误报告混入原文上下文）
      const st = factStatusBySource.get(s.id)
      if (st && (st.status === '已否认' || st.status === '已撤回')) continue
      sourceLookup.set(s.id, s)
      if (s.session_id) {
        const list = sessionOrder.get(s.session_id) ?? []
        list.push(s)
        sessionOrder.set(s.session_id, list)
      }
    }

    const activeSources = [...sourceLookup.values()]
    const pointers = this.pointersForPatient(patientId).filter(p => sourceLookup.has(p.sourceId))
    if (!activeSources.length || !query.trim()) {
      return {
        context: '', tokens: 0, budget, verbatimTraceable: true, stopReason: 'empty_store_or_query',
        timeline: '', selectedIds: [], coreIds: [], cushionIds: [], upgradedSourceIds: [], escortSourceIds: [],
        bridgedEntities: [], spans: [], stepTrace: [],
        frontierStats: { totalPointers: pointers.length, totalSources: activeSources.length, pointerFrontier: 0, rawFrontier: 0, shortlist: 0 },
      }
    }

    const qVec = embedText(query, extractEntities(query))

    // ── Stage A1: 指针混合检索（BM25 + 向量 RRF）+ 实体—指针二部图 PPR + 向量正交残差多样化 ──
    const pTexts = pointers.map(p => `${p.claim} ${p.entities.join(' ')} ${p.resolvedDates.join(' ')}`)
    const pBm25 = new MiniBM25(pTexts).scoreAll(query)
    const pVecs = pointers.map(p => embedText(p.claim, p.entities))
    const pCos = new Float64Array(pointers.length)
    for (let i = 0; i < pointers.length; i++) pCos[i] = Math.max(0, dot(qVec, pVecs[i]))

    const sparseRank = Array.from({ length: pointers.length }, (_, i) => i).sort((a, b) => pBm25[b] - pBm25[a] || a - b)
    const denseRank = Array.from({ length: pointers.length }, (_, i) => i).sort((a, b) => pCos[b] - pCos[a] || a - b)
    const rrf = new Float64Array(pointers.length)
    for (let r = 0; r < sparseRank.length; r++) if (pBm25[sparseRank[r]] > 0) rrf[sparseRank[r]] += 1.0 / (40 + r + 1)
    for (let r = 0; r < denseRank.length; r++) rrf[denseRank[r]] += 1.0 / (40 + r + 1)
    const hybridOrder = Array.from({ length: pointers.length }, (_, i) => i)
      .sort((a, b) => rrf[b] - rrf[a] || pCos[b] - pCos[a] || a - b)
      .map(i => pointers[i].pointerId)

    const graph = new EntityPointerGraph(pointers)
    const pprOrder = graph.retrieve(query, pCos, Math.min(pointers.length, pointerSlots))

    const pIndex = new Map(pointers.map((p, i) => [p.pointerId, { p, idx: i, vec: pVecs[i], rel: pCos[i] + (pBm25[i] > 0 ? Math.min(0.6, pBm25[i] / 8) : 0) }]))
    const frontierPointers: string[] = []
    const frontierSet = new Set<string>()
    const basis: Float64Array[] = []
    const residual = Float64Array.from(qVec)
    const sessFreq = new Map<string, number>()
    const maxRedundancy = new Float64Array(pointers.length)

    const admitPointer = (pid: string) => {
      if (frontierSet.has(pid) || !pIndex.has(pid)) return false
      frontierSet.add(pid)
      frontierPointers.push(pid)
      const info = pIndex.get(pid)!
      const orth = Float64Array.from(info.vec)
      for (const b of basis) {
        const proj = dot(orth, b)
        for (let d = 0; d < DIM; d++) orth[d] -= proj * b[d]
      }
      let len = 0
      for (let d = 0; d < DIM; d++) len += orth[d] * orth[d]
      len = Math.sqrt(len)
      if (len > 1e-4) {
        for (let d = 0; d < DIM; d++) orth[d] /= len
        basis.push(orth)
        const rProj = dot(residual, orth)
        for (let d = 0; d < DIM; d++) residual[d] -= rProj * orth[d]
      }
      sessFreq.set(info.p.sessionId, (sessFreq.get(info.p.sessionId) ?? 0) + 1)
      for (let i = 0; i < pointers.length; i++) {
        const sim = dot(pVecs[i], info.vec)
        if (sim > maxRedundancy[i]) maxRedundancy[i] = sim
      }
      return true
    }

    // 头部交替融合 PPR 与 Hybrid Top-12，再用向量正交残差补齐至 pointerSlots
    const headCap = Math.min(16, pointerSlots)
    for (let i = 0; i < Math.max(pprOrder.length, hybridOrder.length) && frontierPointers.length < headCap; i++) {
      if (i < pprOrder.length) admitPointer(pprOrder[i])
      if (frontierPointers.length >= headCap) break
      if (i < hybridOrder.length) admitPointer(hybridOrder[i])
    }
    const candidatePool = [...new Set([...pprOrder, ...hybridOrder])]
    while (frontierPointers.length < Math.min(pointerSlots, candidatePool.length)) {
      let bestId: string | undefined
      let bestScore = -Infinity
      for (const pid of candidatePool) {
        if (frontierSet.has(pid)) continue
        const info = pIndex.get(pid)!
        const resScore = Math.max(0, dot(info.vec, residual))
        const sessBonus = 1 / (1 + (sessFreq.get(info.p.sessionId) ?? 0))
        const val = 0.50 * info.rel + 0.38 * resScore - 0.25 * maxRedundancy[info.idx] + 0.12 * sessBonus
        if (val > bestScore) {
          bestScore = val
          bestId = pid
        }
      }
      if (!bestId) break
      admitPointer(bestId)
    }

    // ── Stage A2: 原始片段防漏通道（Raw Fragment Hybrid Fallback）──
    const rawBm25 = new MiniBM25(activeSources.map(s => s.quote)).scoreAll(query)
    const rawVecs = activeSources.map(s => embedText(s.quote))
    const rawOrder = Array.from({ length: activeSources.length }, (_, i) => {
      const cos = Math.max(0, dot(qVec, rawVecs[i]))
      return { src: activeSources[i], idx: i, vec: rawVecs[i], score: cos + (rawBm25[i] > 0 ? Math.min(0.6, rawBm25[i] / 8) : 0) }
    }).sort((a, b) => b.score - a.score)

    const coveredByPointers = new Set(frontierPointers.map(pid => pIndex.get(pid)!.p.sourceId))
    const frontierRaw: Array<{ uid: string; src: DpmSourceRow; vec: Float64Array; baseRel: number }> = []
    for (const item of rawOrder) {
      const longRecord = estimateTokens(item.src.quote) >= 55
      if (!coveredByPointers.has(item.src.id) || longRecord) {
        frontierRaw.push({ uid: `R_${item.src.id}`, src: item.src, vec: item.vec, baseRel: item.score })
      }
      if (frontierRaw.length >= rawSlots) break
    }

    // 统一候选池（原子指针 + 原片段兜底），并做跨会话多样性短名单截断（Top-36）
    interface UnifiedCandidate {
      uid: string
      isRaw: boolean
      sourceId: string
      sessionId: string
      sessionDate: string
      modality: Modality
      claim: string
      sourceQuote?: string
      entities: string[]
      resolvedDates: string[]
      vec: Float64Array
      baseRel: number
    }
    const unified: UnifiedCandidate[] = [
      ...frontierPointers.map(pid => {
        const info = pIndex.get(pid)!
        return {
          uid: pid, isRaw: false, sourceId: info.p.sourceId, sessionId: info.p.sessionId,
          sessionDate: info.p.sessionDate, modality: info.p.modality, claim: info.p.claim,
          sourceQuote: info.p.sourceQuote, entities: info.p.entities, resolvedDates: info.p.resolvedDates,
          vec: info.vec, baseRel: info.rel,
        }
      }),
      ...frontierRaw.map(r => ({
        uid: r.uid, isRaw: true, sourceId: r.src.id, sessionId: r.src.session_id ?? `src:${r.src.id}`,
        sessionDate: isoDay(r.src.recorded_at) ?? r.src.recorded_at.slice(0, 10), modality: 'RAW' as const,
        claim: r.src.quote, entities: extractEntities(r.src.quote), resolvedDates: resolveDates(r.src.quote, r.src.recorded_at),
        vec: r.vec, baseRel: r.baseRel,
      })),
    ]
    unified.sort((a, b) => b.baseRel - a.baseRel)

    const shortlist: UnifiedCandidate[] = []
    const slFreq = new Map<string, number>()
    const slUsed = new Array(unified.length).fill(false)
    const slNovelty = new Float64Array(unified.length)
    while (shortlist.length < Math.min(shortlistLimit, unified.length)) {
      let win = -1
      let winVal = -Infinity
      for (let i = 0; i < unified.length; i++) {
        if (slUsed[i]) continue
        const pref = 1 - i / unified.length
        const sBonus = 0.16 / (1 + (slFreq.get(unified[i].sessionId) ?? 0))
        const val = pref - 0.30 * slNovelty[i] + sBonus
        if (val > winVal) {
          winVal = val
          win = i
        }
      }
      if (win < 0) break
      const picked = unified[win]
      shortlist.push(picked)
      slUsed[win] = true
      slFreq.set(picked.sessionId, (slFreq.get(picked.sessionId) ?? 0) + 1)
      for (let i = 0; i < unified.length; i++) {
        if (slUsed[i]) continue
        const sim = dot(unified[i].vec, picked.vec)
        if (sim > slNovelty[i]) slNovelty[i] = sim
        if (unified[i].isRaw === picked.isRaw && (unified[i].sourceId === picked.sourceId || (unified[i].sessionId === picked.sessionId && sim >= 0.92))) {
          slUsed[i] = true
        }
      }
    }

    const byUid = new Map(shortlist.map(c => [c.uid, c]))
    const queryEntities = new Set(extractEntities(query))
    const specificQueryEnts = new Set([...queryEntities].filter(e => !e.startsWith('@cat:')))
    const broadQueryCats = new Set([...queryEntities].filter(e => e.startsWith('@cat:')))
    const isOpenCategoryQuery = broadQueryCats.size > 0 && (
      specificQueryEnts.size === 0 || /(?:哪些|什么|汇总|盘点|整理|列一下|都有|出现过|不舒服|不适|异常症状|不良反应)/.test(query)
    )
    const queryTerms = new Set(lexicalTerms(query))
    const isTimeQuery = TIME_QUERY_RE.test(query)

    // ── Stage B/C: 状态条件化步进边际增益打分器 g(u | q, A_t) ──
    const scoreConditional = (cand: UnifiedCandidate, chosen: UnifiedCandidate[]): number => {
      const candTerms = lexicalTerms(cand.claim)
      let termHits = 0
      for (const t of new Set(candTerms)) if (queryTerms.has(t) && !t.startsWith('#@cat:')) termHits++
      const termCoverage = queryTerms.size > 0 ? termHits / Math.min(8, queryTerms.size) : 0
      const vecSim = Math.max(0, dot(qVec, cand.vec))

      const HUB_DEPTS = new Set(['心内科', '消化科', '骨科', '神经内科', '内分泌科', '肾内科', '呼吸科', '老年科', '急诊科', '康复科'])
      const coveredSpecific = new Set<string>()
      const bridgePool = new Set<string>()
      for (const prev of chosen) {
        for (const e of prev.entities) {
          if (e.startsWith('@cat:')) continue
          coveredSpecific.add(e)
          if (!specificQueryEnts.has(e) && !HUB_DEPTS.has(e) && !e.endsWith('主任') && !e.endsWith('医生') && !e.endsWith('大夫')) {
            bridgePool.add(e)
          }
        }
      }

      const candSpecific = cand.entities.filter(e => !e.startsWith('@cat:'))
      const candCats = cand.entities.filter(e => e.startsWith('@cat:'))
      const catHits = candCats.filter(c => broadQueryCats.has(c)).length

      let novelQueryEnt = 0
      let bridgeHits = 0
      let novelInstanceEnt = 0
      let allSpecificAlreadyCovered = candSpecific.length > 0
      for (const e of candSpecific) {
        if (!coveredSpecific.has(e)) {
          allSpecificAlreadyCovered = false
          if (specificQueryEnts.has(e)) novelQueryEnt++
          else if (bridgePool.has(e)) bridgeHits++
          else novelInstanceEnt++
        } else if (bridgePool.has(e)) {
          // 桥接实体在已选集合中出现才构成跨会话跳点
          bridgeHits++
        }
      }
      // 只有候选同时带来未覆盖的新实体或新来源时，桥接才产生正边际增益
      const hasNovelContent = candSpecific.some(e => !coveredSpecific.has(e)) || !chosen.some(p => p.sourceId === cand.sourceId)
      if (!hasNovelContent) bridgeHits = 0

      let maxSim = 0
      let sameSource = false
      let sameSessionCount = 0
      for (const prev of chosen) {
        const sim = Math.max(0, dot(cand.vec, prev.vec))
        if (sim > maxSim) maxSim = sim
        if (cand.sourceId === prev.sourceId) sameSource = true
        if (cand.sessionId === prev.sessionId) sameSessionCount++
      }

      const openCatSignal = isOpenCategoryQuery
        ? (catHits > 0
            ? 1.15 + (novelInstanceEnt > 0 ? 0.70 : -0.95) + (cand.modality === 'FACT' ? 0.35 : cand.modality === 'PREF' ? -0.45 : 0)
            : -0.60)
        : 0
      const duplicateSpecificPenalty = isOpenCategoryQuery && chosen.length > 0 && allSpecificAlreadyCovered ? 1.10 : 0

      const baseSignal = 2.5 * vecSim + 2.3 * termCoverage + openCatSignal
      const marginalGain = 0.90 * Math.min(2, novelQueryEnt) + 0.95 * Math.min(2, bridgeHits)
        + (chosen.length > 0 && (vecSim > 0.12 || termHits > 0 || bridgeHits > 0) ? 0.16 * Math.min(3, novelInstanceEnt) : 0)
      const temporalBonus = isTimeQuery && (cand.resolvedDates.length > 0 || cand.modality === 'UPDATE') ? 0.35 : 0
      const updateBonus = cand.modality === 'UPDATE' && (specificQueryEnts.size === 0 || candSpecific.some(e => specificQueryEnts.has(e)) || termHits > 0) ? 0.22 : 0
      const redundancyPenalty = (chosen.length > 0 ? 2.1 * Math.pow(maxSim, 2) : 0) + (sameSource ? 0.95 : 0) + 0.22 * sameSessionCount + duplicateSpecificPenalty

      // 校准到零点对应 p=0.50
      return -1.25 + baseSignal + marginalGain + temporalBonus + updateBonus - redundancyPenalty
    }

    const chosen: UnifiedCandidate[] = []
    let allowed = [...shortlist]
    const initialLogits = new Map<string, number>()
    const stepTrace: DpmPackResult['stepTrace'] = []
    const bridgedEntities = new Set<string>()
    let stopReason = 'step_limit'

    for (let step = 0; step < (mode === 'oneshot' ? 1 : maxSteps); step++) {
      if (!allowed.length) {
        stopReason = 'exhausted'
        break
      }
      const scored = allowed.map(c => ({ c, logit: scoreConditional(c, chosen) }))
      scored.sort((a, b) => b.logit - a.logit)
      const head = scored[0]
      stepTrace.push({
        step, bestId: head.c.uid, logit: Number(head.logit.toFixed(4)),
        probability: Number(sigmoid(head.logit).toFixed(4)), candidates: allowed.length,
      })
      if (step === 0) {
        for (const item of scored) initialLogits.set(item.c.uid, item.logit)
        if (head.logit < logitThreshold(emptyProb)) {
          stopReason = 'low_relevance_empty'
          break
        }
        if (mode === 'oneshot') {
          const cut = logitThreshold(stopProb)
          const pos = scored.filter(x => x.logit >= cut).slice(0, maxSteps).map(x => x.c)
          chosen.push(...(pos.length ? pos : [head.c]))
          stopReason = pos.length ? 'oneshot_threshold' : 'oneshot_top1'
          break
        }
        allowed = scored.slice(0, Math.min(20, scored.length)).map(x => x.c)
      }
      if (head.logit < logitThreshold(stopProb)) {
        stopReason = 'below_threshold'
        break
      }
      if (chosen.length > 0) {
        const prevEnts = new Set(chosen.flatMap(p => p.entities).filter(e => !e.startsWith('@cat:')))
        for (const e of head.c.entities) {
          if (!e.startsWith('@cat:') && prevEnts.has(e) && !specificQueryEnts.has(e)) {
            bridgedEntities.add(e)
          }
        }
      }
      chosen.push(head.c)
      allowed = allowed.filter(x => x.uid !== head.c.uid && !(x.sourceId === head.c.sourceId && x.isRaw === head.c.isRaw))
    }

    // ── Stage D: 自信度软补位 + 100% 原文回指解包 + 整段升格 + 前序指代护送 + 零改写微支架 ──
    const intervals = new Map<string, Array<[number, number]>>()
    const admittedUids: string[] = []
    const coreIds: string[] = []
    const cushionIds: string[] = []
    const upgradedSourceIds: string[] = []
    const escortSourceIds: string[] = []

    const buildRendered = (proposed: Map<string, Array<[number, number]>>, uids: string[], escorts: Set<string>, coreUidSet: ReadonlySet<string>) => {
      const pointerRefs = new Map<string, UnifiedCandidate[]>()
      const datedEvents = new Map<string, string>()
      for (const uid of uids) {
        const c = byUid.get(uid)
        if (!c) continue
        const list = pointerRefs.get(c.sourceId) ?? []
        list.push(c)
        pointerRefs.set(c.sourceId, list)
        const srcRow = sourceLookup.get(c.sourceId)
        const eligibleForTimeline = (coreUidSet.size === 0 || coreUidSet.has(uid)) && srcRow?.kind !== 'import'
        if (eligibleForTimeline && !c.isRaw && (c.modality === 'FACT' || c.modality === 'UPDATE')) {
          const stamp = c.resolvedDates.length === 1 ? c.resolvedDates[0] : c.sessionDate
          if (/^\d{4}-\d{2}-\d{2}$/.test(stamp) && !datedEvents.has(stamp)) {
            datedEvents.set(stamp, c.sourceId)
          }
        }
      }
      let timeline = ''
      const sortedDates = [...datedEvents.keys()].sort()
      if (sortedDates.length >= 2 && (isTimeQuery || sortedDates.length >= 2)) {
        const shown = sortedDates.length > 6 ? [...sortedDates.slice(0, 5), sortedDates[sortedDates.length - 1]] : sortedDates
        const d0 = Date.parse(`${sortedDates[0]}T00:00:00Z`)
        const d1 = Date.parse(`${sortedDates[sortedDates.length - 1]}T00:00:00Z`)
        const spanDays = Math.round((d1 - d0) / 86400000)
        timeline = `[Timeline: ${shown.map(d => `${datedEvents.get(d)}=${d}`).join(', ')} | span=${spanDays}d]`
      }

      const orderedSources = [...proposed.keys()]
        .map(id => sourceLookup.get(id)!)
        .sort((a, b) => a.recorded_at.localeCompare(b.recorded_at) || (a.seq ?? 0) - (b.seq ?? 0) || a.id.localeCompare(b.id))

      const spans: PackedSpan[] = []
      const lines: string[] = []
      if (timeline) lines.push(timeline)

      for (const src of orderedSources) {
        const ranges = proposed.get(src.id) ?? []
        const refs = pointerRefs.get(src.id) ?? []
        const st = factStatusBySource.get(src.id)
        for (const [start, end] of ranges) {
          const verbatimText = src.quote.slice(start, end)
          const tags: string[] = []
          const modalities = [...new Set(refs.filter(r => !r.isRaw).map(r => r.modality))]
          for (const m of modalities.slice(0, 2)) tags.push(m)
          const dates = [...new Set(refs.flatMap(r => r.resolvedDates))].slice(0, 2)
          if (dates.length) tags.push(`date=${dates.join(',')}`)
          if (st) tags.push(`${st.status}:${st.factId}`)
          else if (src.kind === 'user') tags.push('历史会话原话')
          if (escorts.has(src.id)) tags.push('前序上下文')
          if (PRONOUN_ANY_RE.test(verbatimText)) {
            const missingRefs = [...new Set(refs.flatMap(r => extractLiteralEntities(r.claim)))]
              .filter(e => !normalizeText(verbatimText).includes(e))
              .slice(0, 2)
            if (missingRefs.length) tags.push(`Ref:${missingRefs.join(',')}`)
          }
          spans.push({
            sourceId: src.id, sessionId: src.session_id ?? 'manual', recordedAt: src.recorded_at,
            kind: src.kind, factStatus: st?.status, factId: st?.factId,
            start, end, verbatimText, tags, escort: escorts.has(src.id) || undefined,
          })
          const dayLabel = isoDay(src.recorded_at) ?? src.recorded_at.slice(0, 10)
          const tagStr = tags.length ? ` [${tags.join(' | ')}]` : ''
          lines.push(`[${src.id} | ${dayLabel}]${tagStr} ${verbatimText}`)
        }
      }
      const context = lines.join('\n')
      return { context, tokens: estimateTokens(context), timeline, spans }
    }

    const escortsSet = new Set<string>()
    const coreSet = new Set<string>()
    let rendered = buildRendered(intervals, admittedUids, escortsSet, coreSet)

    const tryOccupy = (cand: UnifiedCandidate, cap: number, isCore = false): boolean => {
      const src = sourceLookup.get(cand.sourceId)
      if (!src) return false
      const [a, b] = cand.isRaw ? rawWindowRange(src.quote, query, 96) : quoteWindowRange(src.quote, cand.sourceQuote, 18)
      const prevRanges = intervals.get(src.id) ?? []
      const merged = mergeIntervals([...prevRanges, [a, b]])
      const nextCore = new Set(coreSet)
      if (isCore) nextCore.add(cand.uid)
      const sameIntervals = prevRanges.length === merged.length && prevRanges.every((r, i) => r[0] === merged[i][0] && r[1] === merged[i][1])
      if (sameIntervals && admittedUids.some(id => byUid.get(id)?.sourceId === src.id)) {
        const nextUids = [...admittedUids, cand.uid]
        const trial = buildRendered(intervals, nextUids, escortsSet, nextCore)
        if (trial.tokens > cap) return false
        admittedUids.push(cand.uid)
        if (isCore) coreSet.add(cand.uid)
        rendered = trial
        return true
      }
      const nextMap = new Map(intervals)
      nextMap.set(src.id, merged)
      const nextUids = [...admittedUids, cand.uid]
      const trial = buildRendered(nextMap, nextUids, escortsSet, nextCore)
      if (trial.tokens > cap) return false
      intervals.set(src.id, merged)
      admittedUids.push(cand.uid)
      if (isCore) coreSet.add(cand.uid)
      rendered = trial
      return true
    }

    const maxInitialLogit = initialLogits.size ? Math.max(...initialLogits.values()) : -Infinity
    if (maxInitialLogit >= logitThreshold(emptyProb)) {
      const initRanked = [...initialLogits.entries()].sort((a, b) => b[1] - a[1]).map(([uid]) => byUid.get(uid)!)
      const coreTargets = chosen.length ? chosen : initRanked.slice(0, 1)
      for (const c of coreTargets) {
        if (tryOccupy(c, budget, true)) coreIds.push(c.uid)
      }
      // 自信度门控软补位（随预算档位自适应门槛）
      const cushionProb = budget <= 300 ? 0.44 : budget <= 600 ? 0.37 : 0.30
      const cushionFraction = budget <= 300 ? 0.85 : 0.90
      const cushionCap = Math.floor(budget * cushionFraction)
      const chosenSet = new Set(coreTargets.map(c => c.uid))
      for (const c of initRanked) {
        const logit = initialLogits.get(c.uid) ?? -Infinity
        if (logit < logitThreshold(cushionProb)) break
        if (!chosenSet.has(c.uid) && tryOccupy(c, cushionCap, false)) {
          cushionIds.push(c.uid)
        }
      }
      // 整段原文升格（Pass 2 Upgrade）：已占位来源若有剩余预算，升格为完整用户原话以保留全部上下文限定词
      for (const srcId of [...intervals.keys()]) {
        const src = sourceLookup.get(srcId)!
        const full: Array<[number, number]> = [[0, src.quote.length]]
        const cur = intervals.get(srcId)!
        if (cur.length !== 1 || cur[0][0] !== 0 || cur[0][1] !== src.quote.length) {
          const nextMap = new Map(intervals)
          nextMap.set(srcId, full)
          const trial = buildRendered(nextMap, admittedUids, escortsSet, coreSet)
          if (trial.tokens <= budget) {
            intervals.set(srcId, full)
            rendered = trial
            upgradedSourceIds.push(srcId)
          }
        }
      }
      // 同会话前序轮次指代护送（Adjacent Antecedent Escort）
      for (const srcId of [...intervals.keys()]) {
        const src = sourceLookup.get(srcId)!
        if (!src.session_id || !ANAPHOR_START_RE.test(src.quote.trim())) continue
        const sessList = sessionOrder.get(src.session_id) ?? []
        const pos = sessList.findIndex(s => s.id === srcId)
        if (pos > 0) {
          const prev = sessList[pos - 1]
          if (!intervals.has(prev.id)) {
            const nextMap = new Map(intervals)
            nextMap.set(prev.id, [[0, prev.quote.length]])
            const nextEscorts = new Set(escortsSet)
            nextEscorts.add(prev.id)
            const trial = buildRendered(nextMap, admittedUids, nextEscorts, coreSet)
            if (trial.tokens <= budget) {
              intervals.set(prev.id, [[0, prev.quote.length]])
              escortsSet.add(prev.id)
              rendered = trial
              escortSourceIds.push(prev.id)
            }
          }
        }
      }
    }

    // 终态逐字节原文可溯源与预算硬断言（Byte-Exact Provenance & Budget Verification）
    for (const span of rendered.spans) {
      const origin = sourceLookup.get(span.sourceId)
      if (!origin || origin.quote.slice(span.start, span.end) !== span.verbatimText || !origin.quote.includes(span.verbatimText)) {
        throw new Error(`DPM-Pack 原文溯源校验失败：${span.sourceId}`)
      }
    }
    if (rendered.tokens > budget) {
      throw new Error(`DPM-Pack 超出记忆预算上限：${rendered.tokens} > ${budget}`)
    }

    return {
      context: rendered.context,
      tokens: rendered.tokens,
      budget,
      verbatimTraceable: true,
      stopReason,
      timeline: rendered.timeline,
      selectedIds: admittedUids,
      coreIds,
      cushionIds,
      upgradedSourceIds,
      escortSourceIds,
      bridgedEntities: [...bridgedEntities],
      spans: rendered.spans,
      stepTrace,
      frontierStats: {
        totalPointers: pointers.length,
        totalSources: activeSources.length,
        pointerFrontier: frontierPointers.length,
        rawFrontier: frontierRaw.length,
        shortlist: shortlist.length,
      },
    }
  }
}
