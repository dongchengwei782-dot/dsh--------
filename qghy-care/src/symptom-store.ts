// 健康症状与病程时间线：症状/过敏/好转自动识别、自然语言相对日期解析、未恢复筛选、手动编辑与 15 天统计热力图。
import { randomUUID } from 'node:crypto'
import { QghyDatabase, beijingDate, beijingDateTime, isValidYmd, mergeTagList, pad2, shiftYmd, splitTagList } from './db.ts'
import { ProfileStore } from './profile-store.ts'

export const SYMPTOM_KEYWORDS = [
  '头痛', '头晕', '头昏', '胸闷', '胸痛', '咳嗽', '咳痰', '发烧',
  '流鼻涕', '鼻塞', '喉咙痛', '嗓子痛', '气短', '乏力', '疲劳', '失眠', '心慌', '心悸',
  '恶心', '呕吐', '腹痛', '腹泻', '便秘', '胃痛', '反酸', '食欲差', '关节痛', '腰痛',
  '背痛', '腿疼', '腿麻', '手麻', '浮肿', '水肿', '血压高', '血糖高', '血糖低', '口干',
  '多尿', '夜尿', '呼吸困难', '喘', '皮疹', '瘙痒', '耳鸣',
] as const

export const SYMPTOM_ALIASES: Record<string, string[]> = {
  头晕: ['头晕', '头有点晕', '有点晕', '晕乎乎', '发晕', '眩晕'],
  头痛: ['头痛', '头疼', '脑壳疼', '脑袋疼'],
  胸闷: ['胸闷', '胸口闷', '闷得慌'],
  咳嗽: ['咳嗽', '老咳', '一直咳'],
  发烧: ['发烧', '发热', '低烧', '高烧'],
  失眠: ['失眠', '睡不着', '睡不好'],
  乏力: ['乏力', '没力气', '没劲'],
  胃痛: ['胃痛', '胃不舒服', '胃难受'],
}

const ALL_ALIASES: Record<string, string[]> = {}
const CANONICAL_MAP: Record<string, string> = Object.create(null)
for (const kw of SYMPTOM_KEYWORDS) {
  ALL_ALIASES[kw] = Array.from(new Set([kw, ...(SYMPTOM_ALIASES[kw] ?? [])]))
  for (const alias of ALL_ALIASES[kw]) CANONICAL_MAP[alias] = kw
}

const OTHER_SUBJECT = /^(?:据说|听说|他说|她说|他|她|你|您|别人|朋友|邻居|医生|我(?:的)?(?:儿子|女儿|妻子|丈夫|老伴|妈妈|爸爸|父母|孩子|孙子|孙女|朋友|邻居))/
const QUESTION_RE = /[？?]|是不是|是否|会不会|什么症状|为什么|怎么治|假如|如果/
const UNCERTAIN_RE = /^(?:我)?(?:担心|怕|怀疑|想问)|好像|可能/
const NEGATION_PREFIX = /(?:没有|没|不曾|不会|不再|并不|不是|无|未|并未|不)$/
const RECOVERY_PATTERN = '(?:好多了|轻多了|好一些了|好点了|没事了|好了|好转|缓解了?|减轻了?|消失了|恢复了|不疼了|不难受了)'
const GLOBAL_RECOVERY = /^(?:我|我身体|我这两天|这些症状|我原来那些症状)?(?:现在|今天|已经)?(?:都好了|全好了|没什么不舒服了|没有不舒服了|没症状了)$/

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function splitFirstPersonClauses(text: string): string[] {
  const sentences = String(text || '').match(/[^。！？!?；;\n]+[。！？!?；;]?/g) ?? []
  const out: string[] = []
  for (const sentence of sentences) {
    if (QUESTION_RE.test(sentence)) continue
    for (const raw of sentence.split(/[，,。！!；;]/)) {
      const clause = raw.trim()
      if (!clause || OTHER_SUBJECT.test(clause)) continue
      out.push(clause)
    }
  }
  return out
}

function isNegated(clause: string, index: number): boolean {
  const prefix = clause.slice(Math.max(0, index - 6), index)
  return NEGATION_PREFIX.test(prefix)
}

export function extractSymptomsFromText(text: string): string[] {
  const found: string[] = []
  for (const clause of splitFirstPersonClauses(text)) {
    if (UNCERTAIN_RE.test(clause) || /以前|小时候|年轻时|从前|曾经|老人都|怎么会/.test(clause)) continue
    for (const [symptom, aliases] of Object.entries(ALL_ALIASES)) {
      const matched = aliases.some(alias => {
        const idx = clause.indexOf(alias)
        return idx >= 0 && !isNegated(clause, idx)
      })
      if (!matched) continue
      if (symptom === '喘' && /喘口气|喘一口气|喘息一下/.test(clause)) continue
      // 跳过纯好转语句（如"头晕好多了"），避免同时误判为新发症状
      const recoveryRe = new RegExp(`(?:${aliases.map(escapeRegExp).join('|')}).{0,6}${RECOVERY_PATTERN}`)
      const stillNotRecovered = new RegExp(`(?:${aliases.map(escapeRegExp).join('|')}).{0,6}(?:没有|没|不曾|尚未|未)${RECOVERY_PATTERN}`)
      if (recoveryRe.test(clause) && !stillNotRecovered.test(clause)) continue
      found.push(symptom)
    }
  }
  return Array.from(new Set(found))
}

export function extractAllergiesFromText(text: string): string[] {
  const found: string[] = []
  for (const clause of splitFirstPersonClauses(text)) {
    if (UNCERTAIN_RE.test(clause)) continue
    const m = clause.match(/(?:我对|对)([\u4e00-\u9fa5A-Za-z0-9]{1,12})过敏/)
    if (m && !/不过敏|没过敏|没有过敏/.test(clause)) {
      found.push(`${m[1]}过敏`)
    }
  }
  return Array.from(new Set(found))
}

export function extractRecoveredSymptoms(text: string, candidates: string[], existingHealth: string[]): string[] {
  const recovered: string[] = []
  for (const clause of splitFirstPersonClauses(text)) {
    if (GLOBAL_RECOVERY.test(clause)) {
      for (const value of existingHealth) {
        if (CANONICAL_MAP[value]) recovered.push(value)
      }
    }
    for (const symptom of candidates) {
      if (symptom.endsWith('过敏')) continue
      const canonical = CANONICAL_MAP[symptom] ?? symptom
      const aliases = ALL_ALIASES[canonical] ?? [symptom]
      for (const alias of aliases) {
        const lit = escapeRegExp(alias)
        const recRe = new RegExp(`${lit}.{0,6}${RECOVERY_PATTERN}|(?:没有|没|不再|不)${lit}(?:了)?$`)
        const notRecRe = new RegExp(`${lit}.{0,6}(?:没有|没|不曾|尚未|未)${RECOVERY_PATTERN}`)
        if (recRe.test(clause) && !notRecRe.test(clause)) {
          recovered.push(symptom)
          break
        }
      }
    }
  }
  return Array.from(new Set(recovered))
}

export function reconcileReportedHealth(existingHealth: string[], text: string): {
  nextHealth: string[]
  reported: string[]
  recovered: string[]
} {
  const existing = splitTagList(existingHealth)
  const reported = mergeTagList(extractSymptomsFromText(text), extractAllergiesFromText(text))
  const candidates = mergeTagList(existing, reported)
  const recoveredRaw = extractRecoveredSymptoms(text, candidates, existing)
  const recoveredCanonical = new Set(recoveredRaw.map(item => CANONICAL_MAP[item] ?? item))
  const nextHealth = candidates.filter(item => !recoveredCanonical.has(CANONICAL_MAP[item] ?? item))
  return { nextHealth, reported, recovered: recoveredRaw }
}

export function extractDateFromText(text: string, now: Date = new Date()): { date: string; sourceText: string } | null {
  const s = String(text || '')
  if (!s) return null
  const today = beijingDate(now)
  const yearNow = Number(today.slice(0, 4))

  let m = s.match(/(20\d{2})[年/-](\d{1,2})[月/-](\d{1,2})(?:日|号)?/)
  if (m) {
    const candidate = `${m[1]}-${pad2(Number(m[2]))}-${pad2(Number(m[3]))}`
    if (isValidYmd(candidate)) return { date: candidate, sourceText: m[0] }
  }

  m = s.match(/(\d{1,2})月(\d{1,2})(?:日|号)/)
  if (m) {
    let candidate = `${yearNow}-${pad2(Number(m[1]))}-${pad2(Number(m[2]))}`
    if (isValidYmd(candidate)) {
      if (candidate > shiftYmd(today, 1)) {
        const prev = `${yearNow - 1}-${pad2(Number(m[1]))}-${pad2(Number(m[2]))}`
        if (isValidYmd(prev)) candidate = prev
      }
      return { date: candidate, sourceText: m[0] }
    }
  }

  const relMap: Record<string, number> = {
    今天: 0, 今日: 0, 刚刚: 0,
    昨天: 1, 昨晚: 1, 大前天: 3, 前天: 2,
  }
  for (const [kw, days] of Object.entries(relMap)) {
    if (s.includes(kw)) return { date: shiftYmd(today, -days), sourceText: kw }
  }

  m = s.match(/(\d{1,3})\s*天前/)
  if (m) return { date: shiftYmd(today, -Math.min(Number(m[1]), 3650)), sourceText: m[0] }

  m = s.match(/(\d{1,2})\s*周前/)
  if (m) return { date: shiftYmd(today, -Math.min(Number(m[1]) * 7, 3650)), sourceText: m[0] }

  m = s.match(/(\d{1,2})\s*个月前/)
  if (m) return { date: shiftYmd(today, -Math.min(Number(m[1]) * 30, 3650)), sourceText: m[0] }

  m = s.match(/(\d{1,2})\s*年前/)
  if (m) return { date: shiftYmd(today, -Math.min(Number(m[1]) * 365, 3650)), sourceText: m[0] }

  if (s.includes('上周')) return { date: shiftYmd(today, -7), sourceText: '上周' }
  if (s.includes('上个月')) return { date: shiftYmd(today, -30), sourceText: '上个月' }
  return null
}

export interface HealthEvent {
  id: string
  elderId: string
  symptom: string
  eventType: 'symptom' | 'recovery' | 'manual_symptom' | 'manual_recovery'
  isResolved: boolean
  logDate: string
  eventDate: string | null
  eventDateText: string | null
  saidAt: string
  rawText: string
  sessionId: string | null
  sourceMessageId: string | null
}

export interface EditableHealthRow {
  symptom: string
  status: '未好转' | '已好转'
  eventDate: string
  note: string
}

export interface HealthStatsPayload {
  hasData: boolean
  totalRecords: number
  uniqueSymptoms: number
  frequency: Array<{ symptom: string; count: number }>
  distribution: Array<{ symptom: string; count: number; percent: number }>
  symptoms: string[]
  trends: Record<string, Array<{ date: string; label: string; count: number }>>
  heatmap: {
    dates: string[]
    fullDates: string[]
    symptoms: string[]
    matrix: number[][]
  }
}

function rowToEvent(row: Record<string, any>): HealthEvent {
  return {
    id: String(row.id),
    elderId: String(row.elder_id),
    symptom: String(row.symptom),
    eventType: row.event_type as HealthEvent['eventType'],
    isResolved: Boolean(row.is_resolved),
    logDate: String(row.log_date),
    eventDate: row.event_date ? String(row.event_date) : null,
    eventDateText: row.event_date_text ? String(row.event_date_text) : null,
    saidAt: String(row.said_at),
    rawText: String(row.note ?? row.raw_text ?? ''),
    sessionId: row.session_id ? String(row.session_id) : null,
    sourceMessageId: row.source_message_id ? String(row.source_message_id) : null,
  }
}

const RECOVERY_TYPES = new Set(['recovery', 'manual_recovery'])

const VISIBLE_EVENTS = `
  SELECT e.*, edits.note FROM health_events e
  LEFT JOIN health_event_edits edits ON edits.event_id = e.id
  WHERE e.elder_id = ? AND COALESCE(edits.hidden, 0) = 0`

export class SymptomStore {
  qdb: QghyDatabase
  profiles: ProfileStore

  constructor(qdb: QghyDatabase, profiles: ProfileStore) {
    this.qdb = qdb
    this.profiles = profiles
  }

  recordEvent(
    elderId: string,
    symptom: string,
    eventType: HealthEvent['eventType'],
    opts: {
      rawText?: string
      eventDate?: string | null
      eventDateText?: string | null
      now?: Date
      sessionId?: string | null
      sourceMessageId?: string | null
    } = {},
  ): HealthEvent {
    this.profiles.assertElder(elderId)
    const now = opts.now ?? new Date()
    const saidAt = beijingDateTime(now)
    const today = beijingDate(now)
    const cleanSymptom = symptom.trim()
    if (!cleanSymptom) throw new Error('症状名称不能为空。')
    if (opts.eventDate && !isValidYmd(opts.eventDate)) throw new Error('请填写有效的症状日期。')
    const inferred = opts.eventDate ? null : extractDateFromText(opts.rawText ?? '', now)
    const eventDate = opts.eventDate && isValidYmd(opts.eventDate) ? opts.eventDate : (inferred?.date ?? null)
    const eventDateText = opts.eventDateText ?? inferred?.sourceText ?? (RECOVERY_TYPES.has(eventType) ? '当前对话时间' : null)
    const logDate = eventDate ?? today
    const isResolved = RECOVERY_TYPES.has(eventType) ? 1 : 0
    const id = randomUUID()

    this.qdb.db.prepare(`
      INSERT INTO health_events (
        id, elder_id, symptom, event_type, is_resolved, log_date,
        event_date, event_date_text, said_at, raw_text, session_id, source_message_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      elderId,
      cleanSymptom,
      eventType,
      isResolved,
      logDate,
      eventDate,
      eventDateText,
      saidAt,
      String(opts.rawText ?? '').slice(0, 300),
      opts.sessionId ?? null,
      opts.sourceMessageId ?? null,
    )
    const row = this.qdb.db.prepare('SELECT * FROM health_events WHERE id = ?').get(id) as Record<string, any>
    return rowToEvent(row)
  }

  recordToolEvent(
    elderId: string, symptom: string, status: 'symptom' | 'recovery',
    opts: { eventDate: string | null; rawText: string; sessionId: string; sources: string[] },
  ) {
    return this.qdb.transaction(() => {
      const profile = this.profiles.assertElder(elderId)
      const canonical = CANONICAL_MAP[symptom.trim()] ?? symptom.trim()
      const existing = this.qdb.db.prepare(`${VISIBLE_EVENTS}
        AND e.source_message_id = ? AND e.symptom = ? AND e.event_type = ?
        AND (? IS NULL OR e.log_date = ?) LIMIT 1`)
      for (const source of opts.sources) {
        const row = existing.get(elderId, source, canonical, status, opts.eventDate, opts.eventDate)
        if (row) return { event: rowToEvent(row), dynamicHealth: profile.dynamicHealth, deduplicated: true }
      }
      const event = this.recordEvent(elderId, canonical, status, {
        ...opts,
        sourceMessageId: opts.sources.at(-1),
      })
      const active = profile.dynamicHealth.filter(item => (CANONICAL_MAP[item] ?? item) !== canonical)
      if (status === 'symptom') active.push(canonical)
      const updated = this.profiles.setDynamicHealth(elderId, active)
      return { event, dynamicHealth: updated.dynamicHealth, deduplicated: false }
    })
  }

  ingestDialogue(
    elderId: string,
    text: string,
    opts: { now?: Date; sessionId?: string | null; sourceMessageId?: string | null } = {},
  ): { reported: string[]; recovered: string[]; dynamicHealth: string[] } {
    return this.qdb.transaction(() => {
      const profile = this.profiles.assertElder(elderId)
      if (opts.sourceMessageId) {
        const dup = this.qdb.db.prepare('SELECT 1 FROM health_events WHERE elder_id = ? AND source_message_id = ? LIMIT 1')
          .get(elderId, opts.sourceMessageId)
        if (dup) {
          return { reported: [], recovered: [], dynamicHealth: profile.dynamicHealth }
        }
      }
      const { nextHealth, reported, recovered } = reconcileReportedHealth(profile.dynamicHealth, text)
      for (const symptom of reported) {
        this.recordEvent(elderId, symptom, 'symptom', { rawText: text, ...opts })
      }
      for (const symptom of recovered) {
        this.recordEvent(elderId, symptom, 'recovery', { rawText: text, ...opts })
      }
      if (JSON.stringify(nextHealth) !== JSON.stringify(profile.dynamicHealth)) {
        this.profiles.setDynamicHealth(elderId, nextHealth)
      }
      return { reported, recovered, dynamicHealth: nextHealth }
    })
  }

  getTimeline(elderId: string, limit = 100): HealthEvent[] {
    this.profiles.assertElder(elderId)
    const rows = this.qdb.db.prepare(`${VISIBLE_EVENTS}
      ORDER BY e.said_at DESC, e.rowid DESC LIMIT ?
    `).all(elderId, Math.max(1, limit))
    return rows.map(rowToEvent)
  }

  eventsBetween(elderId: string, start: string, end: string): HealthEvent[] {
    this.profiles.assertElder(elderId)
    const rows = this.qdb.db.prepare(`${VISIBLE_EVENTS}
      AND e.log_date BETWEEN ? AND ?
      ORDER BY e.said_at DESC, e.rowid DESC
    `).all(elderId, start, end)
    return rows.map(rowToEvent)
  }

  summarizeTimeline(elderId: string): Record<string, {
    eventId: string
    symptom: string
    status: '未好转' | '已好转'
    firstOnset: string
    firstDateKnown: boolean
    latestDate: string
    latestSaidAt: string
    rawText: string
  }> {
    const events = this.qdb.db.prepare(`${VISIBLE_EVENTS}
      ORDER BY e.said_at DESC, e.rowid DESC
    `).all(elderId).map(rowToEvent)
    const map: Record<string, {
      eventId: string
      symptom: string
      status: '未好转' | '已好转'
      firstOnset: string
      firstDateKnown: boolean
      latestDate: string
      latestSaidAt: string
      rawText: string
    }> = Object.create(null)
    // events 按时间倒序，最先遇到的就是该症状最新状态；继续扫完拿到最早发病日
    for (const ev of events) {
      const dateStr = ev.eventDate ?? ev.logDate
      const existing = map[ev.symptom]
      if (!existing) {
        map[ev.symptom] = {
          eventId: ev.id,
          symptom: ev.symptom,
          status: RECOVERY_TYPES.has(ev.eventType) ? '已好转' : '未好转',
          firstOnset: dateStr,
          firstDateKnown: Boolean(ev.eventDate),
          latestDate: dateStr,
          latestSaidAt: ev.saidAt,
          rawText: ev.rawText,
        }
      } else if (!RECOVERY_TYPES.has(ev.eventType) && dateStr < existing.firstOnset) {
        existing.firstOnset = dateStr
        existing.firstDateKnown = Boolean(ev.eventDate)
      }
    }
    return map
  }

  getUnrecoveredSymptoms(elderId: string): string[] {
    const profile = this.profiles.assertElder(elderId)
    const summary = this.summarizeTimeline(elderId)
    const result: string[] = []
    for (const sym of profile.dynamicHealth) {
      if (summary[sym]?.status === '已好转') continue
      result.push(sym)
    }
    for (const [sym, info] of Object.entries(summary)) {
      if (info.status === '未好转' && !result.includes(sym)) result.push(sym)
    }
    return result
  }

  formatHealthStatusWithTime(elderId: string): string {
    const summary = this.summarizeTimeline(elderId)
    const active = this.getUnrecoveredSymptoms(elderId)
    if (!active.length) return '暂无异常记录'
    return active.map(sym => {
      const info = summary[sym]
      if (!info) return sym
      return info.firstDateKnown ? `${sym}（${info.firstOnset} 起）` : `${sym}（首次记录于 ${info.firstOnset}）`
    }).join('、')
  }

  getEditableRows(elderId: string, dynamicHealthOverride?: string[]): EditableHealthRow[] {
    const profile = this.profiles.assertElder(elderId)
    const summary = this.summarizeTimeline(elderId)
    const healthList = dynamicHealthOverride ? splitTagList(dynamicHealthOverride) : profile.dynamicHealth
    const seen = new Set<string>()
    const rows: EditableHealthRow[] = []
    for (const sym of healthList) {
      seen.add(sym)
      const info = summary[sym]
      rows.push({
        symptom: sym,
        status: dynamicHealthOverride ? '未好转' : info?.status ?? '未好转',
        eventDate: dynamicHealthOverride && info?.status === '已好转' ? beijingDate() : info?.latestDate ?? beijingDate(),
        note: info?.rawText ?? '',
      })
    }
    for (const [sym, info] of Object.entries(summary)) {
      if (seen.has(sym)) continue
      if (dynamicHealthOverride && info.status === '未好转') continue
      rows.push({
        symptom: sym,
        status: info.status,
        eventDate: info.latestDate,
        note: info.rawText,
      })
    }
    return rows
  }

  // 文本框和表格可以分别修改。只将文本框中实际增删的症状合并到本次表格编辑。
  mergeProfileRows(elderId: string, rows: EditableHealthRow[], health: string[]): EditableHealthRow[] {
    const oldHealth = new Set(this.profiles.assertElder(elderId).dynamicHealth)
    const nextHealth = new Set(health)
    const merged = rows.filter(row => row.status === '已好转' || !oldHealth.has(row.symptom) || nextHealth.has(row.symptom))
    for (const symptom of nextHealth) {
      if (oldHealth.has(symptom)) continue
      const index = merged.findIndex(row => row.symptom === symptom)
      if (index < 0) merged.push({ symptom, status: '未好转', eventDate: beijingDate(), note: '' })
      else if (merged[index].status === '已好转') {
        merged[index] = { ...merged[index], status: '未好转', eventDate: beijingDate() }
      }
    }
    return merged
  }

  applyEditableRows(elderId: string, rows: EditableHealthRow[], now: Date = new Date(), removed: string[] = []): number {
    return this.qdb.transaction(() => {
      const profile = this.profiles.assertElder(elderId)
      const currentSummary = this.summarizeTimeline(elderId)
      const activeHealth = new Set(profile.dynamicHealth.filter(sym => !removed.includes(sym)))
      const seen = new Set<string>()
      let written = 0
      for (const row of rows) {
        const sym = row.symptom.trim()
        if (!sym) continue
        if (seen.has(sym)) throw new Error(`请合并重复的症状行：${sym}`)
        seen.add(sym)
        const targetStatus = row.status === '已好转' ? '已好转' : '未好转'
        const targetDate = row.eventDate || beijingDate(now)
        if (targetStatus === '未好转') activeHealth.add(sym)
        else activeHealth.delete(sym)

        const prev = currentSummary[sym]
        if (!prev || prev.status !== targetStatus || prev.latestDate !== targetDate) {
          if (prev && prev.status === targetStatus) {
            this.qdb.db.prepare(`
              INSERT INTO health_event_edits(event_id, hidden) VALUES (?, 1)
              ON CONFLICT(event_id) DO UPDATE SET hidden = 1
            `).run(prev.eventId)
          }
          this.recordEvent(
            elderId,
            sym,
            targetStatus === '已好转' ? 'manual_recovery' : 'manual_symptom',
            {
              rawText: row.note,
              eventDate: targetDate,
              eventDateText: '手动编辑',
              now,
            },
          )
          written += 1
        } else if (prev.rawText !== row.note) {
          this.qdb.db.prepare(`
            INSERT INTO health_event_edits(event_id, note) VALUES (?, ?)
            ON CONFLICT(event_id) DO UPDATE SET note = excluded.note
          `).run(prev.eventId, row.note)
          written += 1
        }
      }
      // 移除时保留原始记录，避免历史事件在下次读取时重新生成已移除的行。
      for (const symptom of removed) {
        if (seen.has(symptom)) continue
        this.qdb.db.prepare(`
          INSERT INTO health_event_edits(event_id, hidden)
          SELECT id, 1 FROM health_events WHERE elder_id = ? AND symptom = ?
          ON CONFLICT(event_id) DO UPDATE SET hidden = 1
        `).run(elderId, symptom)
        written += 1
      }
      this.profiles.setDynamicHealth(elderId, [...activeHealth])
      return written
    })
  }

  getGroupedLogs(elderId: string, limit = 100): Array<{
    timestamp: string
    items: Array<{ id: string; date: string; symptom: string; status: '已痊愈' | '当前症状'; resolved: boolean; rawText: string }>
  }> {
    const events = this.getTimeline(elderId, limit)
    const grouped = new Map<string, Array<{ id: string; date: string; symptom: string; status: '已痊愈' | '当前症状'; resolved: boolean; rawText: string }>>()
    for (const ev of events) {
      const list = grouped.get(ev.saidAt) ?? []
      list.push({
        id: ev.id,
        date: ev.eventDate ?? ev.logDate,
        symptom: ev.symptom,
        status: ev.isResolved ? '已痊愈' : '当前症状',
        resolved: ev.isResolved,
        rawText: ev.rawText,
      })
      grouped.set(ev.saidAt, list)
    }
    return Array.from(grouped.entries())
      .sort((a, b) => b[0].localeCompare(a[0]))
      .map(([timestamp, items]) => ({ timestamp, items }))
  }

  getHealthStats(elderId: string, now: Date = new Date(), windowDays = 15): HealthStatsPayload {
    const today = beijingDate(now)
    const events = this.eventsBetween(elderId, shiftYmd(today, 1 - windowDays), today)
    if (!events.length) {
      return {
        hasData: false,
        totalRecords: 0,
        uniqueSymptoms: 0,
        frequency: [],
        distribution: [],
        symptoms: [],
        trends: {},
        heatmap: { dates: [], fullDates: [], symptoms: [], matrix: [] },
      }
    }

    const counts = new Map<string, number>()
    for (const ev of events) counts.set(ev.symptom, (counts.get(ev.symptom) ?? 0) + 1)

    const frequency = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([symptom, count]) => ({ symptom, count }))
    const totalRecords = events.length
    const uniqueSymptoms = frequency.length

    const distBase = frequency.length > 8
      ? [...frequency.slice(0, 8), { symptom: '其他症状', count: frequency.slice(8).reduce((s, r) => s + r.count, 0) }]
      : [...frequency]
    const distribution = distBase.map(item => ({
      ...item,
      percent: Math.round((item.count * 1000) / Math.max(1, totalRecords)) / 10,
    }))

    const fullDates: string[] = []
    const dateLabels: string[] = []
    for (let i = windowDays - 1; i >= 0; i--) {
      const d = shiftYmd(today, -i)
      fullDates.push(d)
      dateLabels.push(d.slice(5))
    }
    const dateIndex = new Map<string, number>(fullDates.map((d, idx) => [d, idx]))
    const symptoms = Array.from(counts.keys()).sort((a, b) => a.localeCompare(b))

    const matrixMap = new Map<string, number[]>()
    for (const sym of symptoms) matrixMap.set(sym, new Array(fullDates.length).fill(0))
    for (const ev of events) {
      const idx = dateIndex.get(ev.eventDate ?? ev.logDate)
      if (idx !== undefined) {
        matrixMap.get(ev.symptom)![idx] += 1
      }
    }

    const trends: HealthStatsPayload['trends'] = {}
    const matrix: number[][] = []
    for (const sym of symptoms) {
      const row = matrixMap.get(sym)!
      matrix.push(row)
      trends[sym] = row.map((count, i) => ({ date: fullDates[i], label: dateLabels[i], count }))
    }

    return {
      hasData: true,
      totalRecords,
      uniqueSymptoms,
      frequency,
      distribution,
      symptoms,
      trends,
      heatmap: {
        dates: dateLabels,
        fullDates,
        symptoms,
        matrix,
      },
    }
  }
}
