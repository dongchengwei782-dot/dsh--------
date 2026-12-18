// 定时提醒引擎：中文自然语言解析（单次/每日/每周）、CRUD、后台轮询入队（幂等防重）与对话提示构建。
import { randomUUID } from 'node:crypto'
import { QghyDatabase, beijingClock, beijingDateTime, isValidYmd, pad2, shiftYmd } from './db.ts'
import { ProfileStore } from './profile-store.ts'

export type RepeatType = 'none' | 'daily' | 'weekly'

export interface ReminderItem {
  id: string
  elderId: string
  time: string // HH:MM
  content: string
  repeatType: RepeatType
  weekdays: number[] // 0=周一 .. 6=周日
  date: string | null // YYYY-MM-DD
  createdAt: string
}

export interface PendingReminderItem {
  id: string
  elderId: string
  reminderId: string
  content: string
  time: string
  repeatType: RepeatType
  triggeredAt: string
  scheduledDate: string
}

export interface ExtractedReminder {
  time: string
  content: string
  repeatType: RepeatType
  weekdays: number[]
  date: string | null
}

const WEEKDAYS_CN = '一二三四五六日'
const DIGITS: Record<string, number> = {
  零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}

const NUM_PART = '[0-9零〇一二三四五六七八九十两]+'
const PERIOD_PART = '(?:凌晨|清晨|早上|早晨|上午|中午|下午|傍晚|晚上|夜里)'
const CLOCK_RE = new RegExp(
  `(?<![\\d:])(?<period>${PERIOD_PART})?\\s*(?:(?<hh>\\d{1,2}):(?<mm>\\d{2})(?::(?<ss>\\d{2}))?(?![\\d:])|(?<hour>${NUM_PART})点(?:钟)?(?:(?<half>半)|(?<quarter>[一二三123])刻|(?<minute>${NUM_PART})分(?:钟)?|(?![零〇一二三四五六七八九十两0-9]+(?:分|刻))))`,
)
// 保留小数、分数和数量范围，例如 1.5 升、1/2 片、1-2 次。
const DATE_RE = /(?<![\d:/.])(?:(?<year>\d{4})[年\-\/])?(?<month>\d{1,2})[月/\-](?<day>\d{1,2})(?:日|号)?(?![\d:/.]|\s*(?:片|粒|克|毫克|升|毫升|杯|次|袋|碗|小时|分钟|mg|ml|g\b|l\b))/i
const WEEK_RE = /(?<prefix>下+|本|每)?(?:星期|礼拜|周)\s*(?<days>[一二三四五六日天0-7](?:[、,\s]*[一二三四五六日天0-7])*)/g
const DAY_RE = /大后天|后天|明天|今天/
const DAILY_RE = /每天|每日/
const REQUEST_RE = /提醒|闹钟|定个|设个|帮我记|到点叫我|别忘了/
const PAST_RE = /昨天|昨晚|前天|刚才|刚刚|吃了|睡了|看了|去了|已经/
const LOOKUP_RE = /(?:(?:之前|上次|刚才|已经).{0,18}(?:定|设|加|提醒)|(?:提醒|闹钟).{0,10}(?:还有|有几个|有哪些|记着|是什么|几点|查一下))/
const HEALTH_ACTION_RE = /(?:吃|服|喝|用)(?:一下|一片|一粒)?(?:降压|降糖|感冒|抗过敏)?药|复查|复诊|量血压|测血糖|打针/
const CANCEL_RE = /取消|删除|关闭|撤销|不用了|不需要了|算了|(?:不用|别再?|不要|不必)(?:给我|帮我|再)?.{0,10}(?:提醒|闹钟|设|定)/
const QUESTION_RE = /(?:吗|么|嘛|是不是|有没有|是否|要不要|需要不需要|能不能|该不该)|[?？]/

function normalizeInputText(text: string): string {
  const nfkc = String(text || '').normalize('NFKC').trim()
    .replace(/(\d{4})\.(\d{1,2})\.(\d{1,2})(?!\d)/g, '$1-$2-$3')
    .replace(/([0-9零〇一二三四五六七八九十两])\s+点/g, '$1点')
    .replace(/((?:星期|礼拜|周)[一二三四五六日天0-7](?:[、,]\s*[一二三四五六日天0-7])*)(?=[0-9一二三四五六七八九十两]+点)/g, '$1 ')
  return nfkc.replace(/([今明后])([早晚])(?![天上])/g, (_m, d: string, p: string) => {
    const dayMap: Record<string, string> = { 今: '今天', 明: '明天', 后: '后天' }
    const periodMap: Record<string, string> = { 早: '早上', 晚: '晚上' }
    return `${dayMap[d] ?? d}${periodMap[p] ?? p}`
  })
}

export function zhNumToInt(text: string): number | null {
  const s = String(text || '').trim()
  if (/^\d+$/.test(s)) return Number(s)
  if (s in DIGITS) return DIGITS[s]
  const m = s.match(/^([一二三四五六七八九两]?)十([一二三四五六七八九]?)$/)
  if (!m) return null
  const tens = m[1] ? DIGITS[m[1]] : 1
  const ones = m[2] ? DIGITS[m[2]] : 0
  return tens * 10 + ones
}

export function normalizeReminderTime(value: string): string | null {
  const s = String(value || '').trim().replace('：', ':')
  const m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/)
  if (!m) return null
  const hh = Number(m[1])
  const mm = Number(m[2])
  const ss = m[3] ? Number(m[3]) : 0
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null
  return `${pad2(hh)}:${pad2(mm)}`
}

function timeFromClockMatch(groups: Record<string, string | undefined>): string | null {
  let hour: number | null = null
  let minute: number | null = null
  if (groups.hh !== undefined) {
    hour = Number(groups.hh)
    minute = Number(groups.mm)
    if (groups.ss !== undefined && Number(groups.ss) > 59) return null
  } else if (groups.hour !== undefined) {
    hour = zhNumToInt(groups.hour)
    if (groups.half) minute = 30
    else if (groups.quarter) {
      const q = zhNumToInt(groups.quarter)
      minute = q !== null ? q * 15 : null
    } else if (groups.minute) {
      minute = zhNumToInt(groups.minute)
    } else {
      minute = 0
    }
  }
  if (hour === null || minute === null || hour < 0 || hour > 23 || minute < 0 || minute > 59) return null
  const period = groups.period ?? ''
  if (['下午', '晚上', '傍晚', '夜里'].includes(period) && hour >= 1 && hour < 12) hour += 12
  else if (period === '中午' && hour >= 1 && hour < 11) hour += 12
  return `${pad2(hour)}:${pad2(minute)}`
}

function weekdayIndexFromChar(ch: string): number | null {
  if ('日天07'.includes(ch)) return 6
  const val = zhNumToInt(ch)
  return val !== null && val >= 1 && val <= 6 ? val - 1 : null
}

function parseWeekdays(text: string): number[] {
  const days: number[] = []
  const re = new RegExp(WEEK_RE.source, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    for (const ch of m.groups?.days ?? '') {
      const idx = weekdayIndexFromChar(ch)
      if (idx !== null && !days.includes(idx)) days.push(idx)
    }
  }
  return days
}

function looksLikeReminder(text: string, hasTime: boolean): boolean {
  if (PAST_RE.test(text) || LOOKUP_RE.test(text) || CANCEL_RE.test(text) || QUESTION_RE.test(text)) return false
  if (REQUEST_RE.test(text)) return true
  const hasFutureAnchor = DAY_RE.test(text) || DAILY_RE.test(text) || new RegExp(WEEK_RE.source).test(text) || DATE_RE.test(text)
  return hasTime && hasFutureAnchor && HEALTH_ACTION_RE.test(text)
}

export function isReminderIntent(text: string): boolean {
  const norm = normalizeInputText(text)
  return REQUEST_RE.test(norm) || LOOKUP_RE.test(norm) || looksLikeReminder(norm, CLOCK_RE.test(norm))
}

function extractReminderContent(text: string): string {
  let s = text
    .replace(new RegExp(CLOCK_RE.source, 'g'), '')
    .replace(new RegExp(DATE_RE.source, 'gi'), '')
    .replace(new RegExp(WEEK_RE.source, 'g'), '')
    .replace(new RegExp(DAY_RE.source, 'g'), '')
    .replace(new RegExp(DAILY_RE.source, 'g'), '')
  s = s.replace(/^(?:[，,。！!？?\s]*(?:请|帮我|给我|替我|想让你|在|于|定个|设个|设置(?:一个)?|记得|别忘了|提醒(?:我)?|到点叫我))+/, '')
  s = s.replace(/^[ ，,。；;！!？?\t]+|[ ，,。；;！!？?\t]+$/g, '')
  s = s.replace(/(?:的?(?:提醒|闹钟)|[,，\s]*(?:可以吗|行吗|好吗|谢谢(?:你)?))+$/, '')
  return s.replace(/^[ ，,。；;！!？?\t]+|[ ，,。；;！!？?\t]+$/g, '')
}

export function extractReminderFromText(text: string, now: Date = new Date()): ExtractedReminder | null {
  const normalized = normalizeInputText(text).replace(/[,\s]*(?:可以吗|行吗|好吗)[?。!]*$/, '')
  if (CANCEL_RE.test(normalized) || QUESTION_RE.test(normalized)) return null
  const clauses = normalized.split(/[,。；;！!\n]/).map(s => s.trim()).filter(Boolean)
  const request = clauses.find(s => CLOCK_RE.test(s) && REQUEST_RE.test(s))
  if (normalized.match(new RegExp(CLOCK_RE.source, 'g'))?.length !== 1) return null
  const hasDate = (s: string) => DAY_RE.test(s) || DAILY_RE.test(s) || DATE_RE.test(s) || /周|星期|礼拜/.test(s)
  let raw = normalized
  if (request && (hasDate(request) || !clauses.some(hasDate))) {
    raw = extractReminderContent(request) ? request : clauses.slice(clauses.indexOf(request)).join(',')
  }
  const clockMatch = CLOCK_RE.exec(raw)
  if (!clockMatch || !clockMatch.groups || !looksLikeReminder(raw, true)) return null
  const timeVal = timeFromClockMatch(clockMatch.groups)
  const content = extractReminderContent(raw)
  if (!timeVal || !content || content.length > 200) return null

  const baseClock = beijingClock(now)
  const schedule = `${raw.slice(0, clockMatch.index)} ${raw.slice(clockMatch.index + clockMatch[0].length)}`
  if (DAILY_RE.test(schedule)) {
    return { time: timeVal, content, repeatType: 'daily', weekdays: [], date: null }
  }

  const explicit = DATE_RE.exec(schedule)
  if (explicit?.groups) {
    const baseYear = Number(baseClock.date.slice(0, 4))
    let year = explicit.groups.year ? Number(explicit.groups.year) : baseYear
    const month = Number(explicit.groups.month)
    const day = Number(explicit.groups.day)
    let target = `${year}-${pad2(month)}-${pad2(day)}`
    if (!isValidYmd(target)) return null
    if (!explicit.groups.year && target < baseClock.date) {
      year += 1
      target = `${year}-${pad2(month)}-${pad2(day)}`
      if (!isValidYmd(target)) return null
    }
    if (target < baseClock.date || (target === baseClock.date && timeVal < baseClock.time.slice(0, 5))) return null
    return { time: timeVal, content, repeatType: 'none', weekdays: [], date: target }
  }

  const relMatch = DAY_RE.exec(schedule)
  if (relMatch) {
    if (relMatch[0] === '今天' && timeVal < baseClock.time.slice(0, 5)) return null
    const offsets: Record<string, number> = { 今天: 0, 明天: 1, 后天: 2, 大后天: 3 }
    return {
      time: timeVal,
      content,
      repeatType: 'none',
      weekdays: [],
      date: shiftYmd(baseClock.date, offsets[relMatch[0]] ?? 0),
    }
  }

  const weekMatch = new RegExp(WEEK_RE.source).exec(schedule)
  if (weekMatch?.groups) {
    const days = parseWeekdays(schedule)
    if (!days.length) return null
    const prefix = weekMatch.groups.prefix ?? ''
    if (prefix.startsWith('下')) {
      const offset = prefix.length * 7 - baseClock.weekdayIndex + days[0]
      return { time: timeVal, content, repeatType: 'none', weekdays: [], date: shiftYmd(baseClock.date, offset) }
    }
    if (prefix === '本' || (!prefix && days.length === 1)) {
      let offset = (days[0] - baseClock.weekdayIndex + 7) % 7
      if (offset === 0 && timeVal < baseClock.time.slice(0, 5)) offset = 7
      if (prefix === '本' && baseClock.weekdayIndex + offset > 6) return null
      return { time: timeVal, content, repeatType: 'none', weekdays: [], date: shiftYmd(baseClock.date, offset) }
    }
    return { time: timeVal, content, repeatType: 'weekly', weekdays: days, date: null }
  }

  if (/每(?:周|星期|礼拜)/.test(schedule)) return null
  return { time: timeVal, content, repeatType: 'none', weekdays: [], date: null }
}

function rowToReminder(row: Record<string, any>): ReminderItem {
  return {
    id: String(row.id),
    elderId: String(row.elder_id),
    time: String(row.time),
    content: String(row.content),
    repeatType: row.repeat_type as RepeatType,
    weekdays: JSON.parse(String(row.weekdays || '[]')),
    date: row.date ? String(row.date) : null,
    createdAt: String(row.created_at),
  }
}

function nextSingleDate(createdAt: string, time: string): string {
  const day = createdAt.slice(0, 10)
  return time < createdAt.slice(11, 16) ? shiftYmd(day, 1) : day
}

function dueDate(reminder: ReminderItem, clock: ReturnType<typeof beijingClock>): string | null {
  const hhmm = clock.time.slice(0, 5)
  if (reminder.repeatType === 'none') {
    const date = reminder.date ?? nextSingleDate(reminder.createdAt, reminder.time)
    return date < clock.date || (date === clock.date && reminder.time <= hhmm) ? date : null
  }
  // 重复任务只补发当天已经到点的那一次。
  if (reminder.time > hhmm || reminder.createdAt.slice(0, 16) > clock.date + ' ' + reminder.time) return null
  if (reminder.repeatType === 'weekly' && !reminder.weekdays.includes(clock.weekdayIndex)) return null
  return clock.date
}

export function isReminderDue(reminder: ReminderItem, now: Date = new Date()): boolean {
  return dueDate(reminder, beijingClock(now)) !== null
}

export function formatReminderDescription(reminder: Pick<ReminderItem, 'time' | 'content' | 'repeatType' | 'weekdays' | 'date'>): string {
  let schedule: string
  if (reminder.repeatType === 'daily') {
    schedule = `每天 ${reminder.time}`
  } else if (reminder.repeatType === 'weekly') {
    const days = [...reminder.weekdays].sort((a, b) => a - b).map(i => `周${WEEKDAYS_CN[i] ?? ''}`).join('、')
    schedule = `每周${days ? ` ${days}` : ''} ${reminder.time}`
  } else {
    schedule = `${reminder.date ? `${reminder.date} ` : ''}${reminder.time}`.trim()
  }
  return `${schedule} · ${reminder.content.replace(/\s+/g, ' ').slice(0, 120)}`
}

export class ReminderStore {
  qdb: QghyDatabase
  profiles: ProfileStore
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(qdb: QghyDatabase, profiles: ProfileStore) {
    this.qdb = qdb
    this.profiles = profiles
  }

  listReminders(elderId: string): ReminderItem[] {
    this.profiles.assertElder(elderId)
    const rows = this.qdb.db.prepare('SELECT * FROM reminders WHERE elder_id = ? ORDER BY time ASC, created_at ASC')
      .all(elderId) as Record<string, any>[]
    return rows.map(rowToReminder)
  }

  addReminder(
    elderId: string,
    input: {
      time: string
      content: string
      repeatType?: RepeatType
      weekdays?: number[]
      date?: string | null
      reuseActive?: boolean
    },
    now: Date = new Date(),
  ): ReminderItem {
    this.profiles.assertElder(elderId)
    const time = normalizeReminderTime(input.time)
    const content = String(input.content || '').trim()
    if (!time) throw new Error('提醒时间格式无效，请使用 HH:MM（如 08:30）。')
    if (!content) throw new Error('提醒内容不能为空。')
    const repeatType: RepeatType = input.repeatType ?? 'none'
    const weekdays = repeatType === 'weekly'
      ? Array.from(new Set((input.weekdays ?? []).filter(d => Number.isInteger(d) && d >= 0 && d <= 6))).sort((a, b) => a - b)
      : []
    if (repeatType === 'weekly' && !weekdays.length) throw new Error('每周提醒至少要选一天。')
    const createdAt = beijingDateTime(now)
    let date: string | null = null
    if (repeatType === 'none') {
      date = input.date || nextSingleDate(createdAt, time)
      if (!isValidYmd(date)) throw new Error('提醒日期格式无效，请使用 YYYY-MM-DD。')
      if (date + ' ' + time < createdAt.slice(0, 16)) throw new Error('提醒时间已过，请选择未来的时间。')
    }

    if (input.reuseActive) {
      // 对话自动识别后，模型可能再次调用工具提交同一日程。
      const existing = this.listReminders(elderId).find(r =>
        r.time === time && r.content === content && r.repeatType === repeatType && r.date === date &&
        r.weekdays.length === weekdays.length && weekdays.every(d => r.weekdays.includes(d)))
      if (existing) return existing
    }
    const id = `rem_${randomUUID().slice(0, 12)}`
    this.qdb.db.prepare(`
      INSERT INTO reminders(id, elder_id, time, content, repeat_type, weekdays, date, created_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, elderId, time, content, repeatType, JSON.stringify(weekdays), date, createdAt)
    return rowToReminder(this.qdb.db.prepare('SELECT * FROM reminders WHERE id = ?').get(id) as Record<string, any>)
  }

  deleteReminder(elderId: string, reminderId: string): boolean {
    this.profiles.assertElder(elderId)
    const info = this.qdb.db.prepare('DELETE FROM reminders WHERE id = ? AND elder_id = ?').run(reminderId, elderId)
    return Number(info.changes) > 0
  }

  /**
   * 扫描所有老人的到期提醒，幂等写入 pending_reminders 队列；单次提醒触发后自动移除。
   */
  runDue(now: Date = new Date()): number {
    const clock = beijingClock(now)
    const day = clock.date
    const triggeredAt = `${day} ${clock.time}`

    return this.qdb.transaction(() => {
      // 清理非当日旧触发日志
      this.qdb.db.prepare('DELETE FROM reminder_triggers WHERE trigger_date < ?').run(day)
      const allRows = this.qdb.db.prepare('SELECT * FROM reminders').all() as Record<string, any>[]
      let queued = 0
      for (const row of allRows) {
        const rem = rowToReminder(row)
        const scheduledDate = dueDate(rem, clock)
        if (!scheduledDate) continue
        const triggerKey = `${rem.id}_${scheduledDate}_${rem.time}`
        const seen = this.qdb.db.prepare('SELECT 1 FROM reminder_triggers WHERE trigger_key = ?').get(triggerKey)
        if (!seen) {
          this.qdb.db.prepare(`
            INSERT INTO reminder_triggers(trigger_key, trigger_date, elder_id, reminder_id, triggered_at)
            VALUES(?, ?, ?, ?, ?)
          `).run(triggerKey, day, rem.elderId, rem.id, triggeredAt)
          this.qdb.db.prepare(`
            INSERT OR IGNORE INTO pending_reminders(
              id, trigger_key, elder_id, reminder_id, content, time, repeat_type, triggered_at, consumed_at
            ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, NULL)
          `).run(randomUUID(), triggerKey, rem.elderId, rem.id, rem.content, rem.time, rem.repeatType, triggeredAt)
          queued += 1
        }
        if (rem.repeatType === 'none') {
          this.qdb.db.prepare('DELETE FROM reminders WHERE id = ?').run(rem.id)
        }
      }
      return queued
    })
  }

  pollPending(elderId: string, consume = true, now: Date = new Date()): PendingReminderItem[] {
    this.profiles.assertElder(elderId)
    return this.qdb.transaction(() => {
      const rows = this.qdb.db.prepare(`
        SELECT * FROM pending_reminders
        WHERE elder_id = ? AND consumed_at IS NULL
        ORDER BY triggered_at ASC
      `).all(elderId) as Record<string, any>[]
      if (consume && rows.length) {
        const ts = beijingDateTime(now)
        const stmt = this.qdb.db.prepare('UPDATE pending_reminders SET consumed_at = ? WHERE id = ?')
        for (const r of rows) stmt.run(ts, r.id)
      }
      return rows.map(r => ({
        id: String(r.id),
        elderId: String(r.elder_id),
        reminderId: String(r.reminder_id),
        content: String(r.content),
        time: String(r.time),
        scheduledDate: String(r.trigger_key).split('_').at(-2) ?? String(r.triggered_at).slice(0, 10),
        repeatType: r.repeat_type as RepeatType,
        triggeredAt: String(r.triggered_at),
      }))
    })
  }

  acknowledge(elderId: string, ids: string[], now: Date = new Date()): void {
    this.qdb.transaction(() => {
      this.profiles.assertElder(elderId)
      const stamp = beijingDateTime(now)
      const stmt = this.qdb.db.prepare('UPDATE pending_reminders SET consumed_at = ? WHERE elder_id = ? AND id = ? AND consumed_at IS NULL')
      for (const id of ids) stmt.run(stamp, elderId, id)
    })
  }

  buildReminderPrompt(elderId: string, justCreated?: ReminderItem | null): string {
    const active = this.listReminders(elderId)
    if (!active.length && !justCreated) return ''
    const lines: string[] = []
    if (justCreated) {
      lines.push(`刚刚已为老人创建提醒：${formatReminderDescription(justCreated)}。请简短自然地确认已记住。`)
    }
    if (active.length) {
      lines.push('老人当前有效的日程提醒：')
      for (const r of active.slice(0, 12)) {
        lines.push(`- ${formatReminderDescription(r)}`)
      }
    }
    return lines.join('\n')
  }

  startScheduler(intervalMs = 15_000, onError?: (err: unknown) => void): void {
    if (this.timer) return
    this.timer = setInterval(() => {
      try {
        this.runDue()
      } catch (err) {
        onError?.(err)
      }
    }, Math.max(1000, intervalMs))
    if (typeof this.timer.unref === 'function') this.timer.unref()
  }

  stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }
}
