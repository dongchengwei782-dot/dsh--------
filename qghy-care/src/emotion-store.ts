// 情绪标签识别、触发事件摘录、10 类情感需求抽取与 15 天统计、按日情绪趋势（超 2 小时断线分段）。
import { randomUUID } from 'node:crypto'
import { QghyDatabase, beijingDate, beijingDateTime, excerptText, parseLocalDateTimeMs, shiftYmd } from './db.ts'
import { ProfileStore } from './profile-store.ts'

export const MOOD_ORDER = ['开心或放松', '平静', '低落或不安', '其他'] as const
export type MoodGroup = (typeof MOOD_ORDER)[number]

export const MOOD_GROUPS: Record<Exclude<MoodGroup, '其他'>, string[]> = {
  开心或放松: ['积极', '快乐', '开心', '愉快', '兴奋', '放松', '喜悦'],
  平静: ['平静', '中性'],
  低落或不安: ['低落', '悲伤', '愤怒', '烦躁', '沮丧', '恐惧', '焦虑', '担忧', '紧张', '消极'],
}

export const EMOTION_NEEDS_DICT: Record<string, string[]> = {
  陪伴: ['孤独', '无聊', '没人陪', '寂寞', '孤单', '独处', '一个人', '想有人陪', '陪我聊聊', '陪陪我', '闷得慌', '没人理', '孤单寂寞'],
  安慰: ['难过', '伤心', '痛苦', '焦虑', '压力大', '抑郁', '委屈', '难受', '想哭', '不开心', '郁闷', '烦躁', '心里难受', '憋屈', '愁眉苦脸'],
  鼓励: ['加油', '坚持', '努力', '相信自己', '别放弃', '挺住', '你可以', '坚持下去', '别灰心', '振作起来', '别气馁', '勇往直前'],
  倾诉: ['想说话', '倾诉', '聊聊', '谈谈', '说说话', '告诉我', '听我说', '跟你说', '想聊聊', '想找人说说', '吐吐槽', '讲讲心事'],
  娱乐: ['笑话', '故事', '有趣', '搞笑', '玩', '游戏', '看电影', '听音乐', '放松', '开心一下', '找点乐子', '解闷', '逗乐'],
  关心健康: ['身体', '健康', '疼', '痛', '不舒服', '生病', '血压', '血糖', '吃药', '检查', '医生', '医院', '身体不适', '养生', '调理'],
  尊重认可: ['被尊重', '被认可', '认同', '肯定', '重视', '在乎', '尊重', '认可', '赞同', '赞赏', '表扬', '夸奖', '重视我', '认同我'],
  建议指导: ['怎么办', '怎么处理', '建议', '指导', '支招', '出主意', '帮我想想', '给点意见', '教我', '指点', '参谋'],
  理解共情: ['理解我', '懂我', '感同身受', '明白', '懂', '体谅', '共情', '体会', '明白我的感受', '知道我的难处'],
  安全感: ['安全', '放心', '安心', '保障', '可靠', '踏实', '不用担心', '别怕', '有保障', '靠得住'],
}

const HYPOTHETICAL_RE = /^(?:如果|假如|假设|比如|举例|要是)/
const STATED_CAUSE_RE = /因为.{2,42}(?:所以|，|,|才|让我)|(?:让我|令我|害得我)/
const SELF_FEELING_RE = /(?:我(?:心里|感觉|觉得)?|心里|心情|自己)(?:现在|今天|有点|有些|很|挺|特别|真|不太|感到|也|就|才)*(?:开心|高兴|难过|失落|担心|着急|伤心|孤单|烦躁|生气|害怕|紧张|平静|放松|安心|舒服)/
const RELATED_EVENT_RE = /(?:给我打(?:了)?电话|来看我|没来|探望|来了|改期|取消|出门|散步|吃饭|去医院|检查结果|参加活动|吵架|没接电话|收到|见到|碰见|下雨)/

export const NO_LINK_AFTER_MS = 2 * 60 * 60 * 1000
export const NUMBERED_MARKER_LIMIT = 12

export function inferTextEmotion(text: string): string {
  const s = String(text || '').trim()
  if (!s) return '平静'
  const rules: Array<[string, string[]]> = [
    ['愤怒', ['生气', '愤怒', '火大', '恼火', '气死', '发火']],
    ['悲伤', ['难过', '伤心', '孤独', '寂寞', '痛苦', '抑郁', '委屈', '想哭', '难受', '郁闷']],
    ['恐惧', ['焦虑', '担心', '害怕', '恐惧', '不安', '紧张']],
    ['惊讶', ['惊讶', '意外', '没想到', '吃惊', '震惊']],
    ['沮丧', ['烦', '烦躁', '郁闷', '无奈', '无聊', '闷']],
    ['快乐', ['开心', '高兴', '快乐', '满意', '好极了', '太好了']],
    ['兴奋', ['兴奋', '激动', '期待', '感谢', '喜欢', '不错', '放心', '安心']],
  ]
  for (const [label, words] of rules) {
    if (words.some(w => s.includes(w))) return label
  }
  return '平静'
}

export function classifyMoodGroup(emotion: string): MoodGroup {
  for (const [group, labels] of Object.entries(MOOD_GROUPS)) {
    if (labels.includes(emotion)) return group as MoodGroup
  }
  return '其他'
}

export function summarizeEmotionEvent(text: string): { kind: 'stated' | 'related'; text: string } | null {
  const sentences = String(text || '').split(/[。！？!?；;\n]+/).map(s => s.trim()).filter(Boolean)
  for (const sentence of sentences) {
    if (HYPOTHETICAL_RE.test(sentence)) continue
    if (STATED_CAUSE_RE.test(sentence) && SELF_FEELING_RE.test(sentence)) {
      return { kind: 'stated', text: sentence.slice(0, 95) }
    }
  }
  for (const sentence of sentences) {
    if (HYPOTHETICAL_RE.test(sentence)) continue
    if (RELATED_EVENT_RE.test(sentence)) {
      return { kind: 'related', text: sentence.slice(0, 95) }
    }
  }
  return null
}

export function extractEmotionalNeeds(text: string): string[] {
  const s = String(text || '').trim()
  if (!s) return []
  const matched: string[] = []
  for (const [need, words] of Object.entries(EMOTION_NEEDS_DICT)) {
    if (words.some(w => s.includes(w))) matched.push(need)
  }
  return matched
}

export interface EmotionRecord {
  id: string
  elderId: string
  role: string
  emotion: string
  moodGroup: MoodGroup
  text: string
  eventKind: 'stated' | 'related' | null
  eventText: string | null
  sessionId: string | null
  sourceMessageId: string | null
  recordedAt: string
}

export interface DailyMoodDay {
  date: string
  count: number
  points: Array<{
    time: string
    emotion: string
    mood: MoodGroup
    excerpt: string
    segment: number
    marker: string
  }>
  changes: Array<{
    marker: string
    time: string
    fromEmotion: string
    toEmotion: string
    excerpt: string
  }>
}

function rowToEmotion(row: Record<string, any>): EmotionRecord {
  return {
    id: String(row.id),
    elderId: String(row.elder_id),
    role: String(row.role),
    emotion: String(row.emotion),
    moodGroup: (row.mood_group || '其他') as MoodGroup,
    text: String(row.text || ''),
    eventKind: (row.event_kind || null) as EmotionRecord['eventKind'],
    eventText: row.event_text ? String(row.event_text) : null,
    sessionId: row.session_id ? String(row.session_id) : null,
    sourceMessageId: row.source_message_id ? String(row.source_message_id) : null,
    recordedAt: String(row.recorded_at),
  }
}

export class EmotionStore {
  qdb: QghyDatabase
  profiles: ProfileStore

  constructor(qdb: QghyDatabase, profiles: ProfileStore) {
    this.qdb = qdb
    this.profiles = profiles
  }

  recordUtterance(
    elderId: string,
    text: string,
    opts: {
      role?: string
      now?: Date
      sessionId?: string | null
      sourceMessageId?: string | null
      emotionOverride?: string
    } = {},
  ): { record: EmotionRecord; needs: string[]; deduplicated: boolean } {
    return this.qdb.transaction(() => {
      this.profiles.assertElder(elderId)
      if (opts.sourceMessageId) {
        const existing = this.qdb.db.prepare('SELECT * FROM emotion_records WHERE elder_id = ? AND source_message_id = ? LIMIT 1')
          .get(elderId, opts.sourceMessageId) as Record<string, any> | undefined
        if (existing) {
          const needRows = this.qdb.db.prepare('SELECT need_type FROM emotional_needs_log WHERE elder_id = ? AND source_message_id = ?')
            .all(elderId, opts.sourceMessageId) as { need_type: string }[]
          return { record: rowToEmotion(existing), needs: needRows.map(r => r.need_type), deduplicated: true }
        }
      }

      const now = opts.now ?? new Date()
      const recordedAt = beijingDateTime(now)
      const role = opts.role ?? 'user'
      const emotion = opts.emotionOverride || inferTextEmotion(text)
      const moodGroup = classifyMoodGroup(emotion)
      const event = summarizeEmotionEvent(text)
      const id = randomUUID()

      this.qdb.db.prepare(`
        INSERT INTO emotion_records (
          id, elder_id, role, emotion, mood_group, text,
          event_kind, event_text, session_id, source_message_id, recorded_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id, elderId, role, emotion, moodGroup, String(text || '').trim(),
        event?.kind ?? null, event?.text ?? null,
        opts.sessionId ?? null, opts.sourceMessageId ?? null, recordedAt,
      )

      const needs = role === 'user' ? extractEmotionalNeeds(text) : []
      for (const need of needs) {
        this.qdb.db.prepare(`
          INSERT INTO emotional_needs_log (id, elder_id, need_type, count, session_id, source_message_id, recorded_at)
          VALUES (?, ?, ?, 1, ?, ?, ?)
        `).run(randomUUID(), elderId, need, opts.sessionId ?? null, opts.sourceMessageId ?? null, recordedAt)
      }
      if (needs.length) {
        this.profiles.mergeEmotionalNeeds(elderId, needs)
      }

      const row = this.qdb.db.prepare('SELECT * FROM emotion_records WHERE id = ?').get(id) as Record<string, any>
      return { record: rowToEmotion(row), needs, deduplicated: false }
    })
  }

  listRecords(elderId: string, limit = 500): EmotionRecord[] {
    this.profiles.assertElder(elderId)
    const rows = this.qdb.db.prepare(`
      SELECT * FROM emotion_records
      WHERE elder_id = ? AND role = 'user'
      ORDER BY recorded_at DESC, rowid DESC
      LIMIT ?
    `).all(elderId, Math.max(1, limit)) as Record<string, any>[]
    return rows.map(rowToEmotion)
  }

  recordsBetween(elderId: string, start: string, end: string): EmotionRecord[] {
    this.profiles.assertElder(elderId)
    return this.qdb.db.prepare(`
      SELECT * FROM emotion_records
      WHERE elder_id = ? AND role = 'user' AND recorded_at >= ? AND recorded_at < ?
      ORDER BY recorded_at ASC, rowid ASC
    `).all(elderId, start, shiftYmd(end, 1)).map(rowToEmotion)
  }

  getLatestEmotion(elderId: string): EmotionRecord | null {
    const list = this.listRecords(elderId, 1)
    return list[0] ?? null
  }

  getEmotionalNeedsAnalytics(elderId: string, now: Date = new Date(), days = 15): {
    timeline: Array<{ timestamp: string; items: Array<{ needType: string; count: number }> }>
    stats: Array<{ needType: string; count: number; percent: number }>
    total: number
  } {
    this.profiles.assertElder(elderId)
    const cutoffDate = `${shiftYmd(beijingDate(now), -(days - 1))} 00:00:00`
    const rows = this.qdb.db.prepare(`
      SELECT need_type, count, recorded_at
      FROM emotional_needs_log
      WHERE elder_id = ? AND recorded_at >= ? AND recorded_at < ?
      ORDER BY recorded_at DESC, rowid DESC
    `).all(elderId, cutoffDate, shiftYmd(beijingDate(now), 1)) as Array<{ need_type: string; count: number; recorded_at: string }>

    const grouped = new Map<string, Array<{ needType: string; count: number }>>()
    const totals = new Map<string, number>()
    let grandTotal = 0
    for (const r of rows) {
      const cnt = Number(r.count || 1)
      const list = grouped.get(r.recorded_at) ?? []
      list.push({ needType: r.need_type, count: cnt })
      grouped.set(r.recorded_at, list)
      totals.set(r.need_type, (totals.get(r.need_type) ?? 0) + cnt)
      grandTotal += cnt
    }

    const stats = Array.from(totals.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([needType, count]) => ({
        needType,
        count,
        percent: Math.round((count * 1000) / Math.max(1, grandTotal)) / 10,
      }))

    const timeline = Array.from(grouped.entries()).map(([timestamp, items]) => ({ timestamp, items }))
    return { timeline, stats, total: grandTotal }
  }

  getDailyMoodPayload(elderId: string): {
    days: DailyMoodDay[]
    moodOrder: readonly MoodGroup[]
    needStats: Array<{ needType: string; count: number; percent: number }>
  } {
    const records = this.listRecords(elderId, 1000).reverse() // 时间正序
    const byDay = new Map<string, EmotionRecord[]>()
    for (const r of records) {
      const day = r.recordedAt.slice(0, 10)
      const list = byDay.get(day) ?? []
      list.push(r)
      byDay.set(day, list)
    }

    const days: DailyMoodDay[] = []
    for (const [date, items] of Array.from(byDay.entries()).sort((a, b) => b[0].localeCompare(a[0]))) {
      let segment = 0
      let prev: EmotionRecord | null = null
      let prevMs: number | null = null
      const points: DailyMoodDay['points'] = []
      const changes: DailyMoodDay['changes'] = []
      for (const item of items) {
        const ms = parseLocalDateTimeMs(item.recordedAt)
        if (prev && prevMs !== null && ms !== null && ms - prevMs > NO_LINK_AFTER_MS) {
          segment += 1
        }
        let marker = ''
        if (prev && prev.emotion !== item.emotion && changes.length < NUMBERED_MARKER_LIMIT) {
          marker = String(changes.length + 1)
          changes.push({
            marker,
            time: item.recordedAt,
            fromEmotion: prev.emotion,
            toEmotion: item.emotion,
            excerpt: excerptText(item.text),
          })
        }
        points.push({
          time: item.recordedAt,
          emotion: item.emotion,
          mood: item.moodGroup,
          excerpt: excerptText(item.text),
          segment,
          marker,
        })
        prev = item
        prevMs = ms
      }
      days.push({ date, count: points.length, points, changes })
    }

    const needs = this.getEmotionalNeedsAnalytics(elderId)
    return { days, moodOrder: MOOD_ORDER, needStats: needs.stats }
  }

  getEmotionSentences(elderId: string, emotionFilter?: string): {
    counts: Array<{ emotion: string; count: number }>
    emotionOptions: string[]
    records: Array<{
      id: string
      timestamp: string
      emotion: string
      moodGroup: MoodGroup
      text: string
      eventKind: string | null
      eventText: string | null
    }>
  } {
    const all = this.listRecords(elderId, 500)
    const countMap = new Map<string, number>()
    for (const r of all) countMap.set(r.emotion, (countMap.get(r.emotion) ?? 0) + 1)
    const counts = Array.from(countMap.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([emotion, count]) => ({ emotion, count }))
    const filtered = emotionFilter && emotionFilter !== '全部'
      ? all.filter(r => r.emotion === emotionFilter)
      : all
    return {
      counts,
      emotionOptions: ['全部', ...counts.map(c => c.emotion)],
      records: filtered.map(r => ({
        id: r.id,
        timestamp: r.recordedAt,
        emotion: r.emotion,
        moodGroup: r.moodGroup,
        text: r.text,
        eventKind: r.eventKind,
        eventText: r.eventText,
      })),
    }
  }
}
