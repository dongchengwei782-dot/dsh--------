// 轻量跨会话对话归档与时间/关键词检索（对齐 qghy 非向量部署模式：原文片段 + BM25 词频 + 时间锚点）。
import { QghyDatabase, beijingDate, beijingDateTime, excerptText, pad2, shiftYmd } from './db.ts'
import { ProfileStore } from './profile-store.ts'

export interface DialogueMessage {
  id: string
  elderId: string
  sessionId: string
  seq: number | null
  role: string
  content: string
  isReminder: boolean
  recordedAt: string
}

export interface ConversationSummaryItem {
  sessionId: string
  startTime: string
  title: string
  highlights: string[]
  messageCount: number
  messages: Array<{ role: string; content: string; recordedAt: string; isReminder: boolean }>
}

export interface TemporalAnchor {
  mode: 'none' | 'exact_date' | 'date_range' | 'latest_session'
  targetDate?: string
  startDate?: string
  endDate?: string
  label?: string
}

export function extractConversationHighlights(messages: Array<{ role: string; content: string; isReminder?: boolean }>): string[] {
  const excerpts: string[] = []
  for (const m of messages) {
    if (m.role !== 'user' || m.isReminder) continue
    const cleaned = String(m.content || '').replace(/（情感需求[：:][^）]*）\s*$/, '').trim()
    const ex = excerptText(cleaned, 88)
    if (ex && !ex.startsWith('⏰ 提醒：') && !ex.startsWith('提醒：') && !excerpts.includes(ex)) {
      excerpts.push(ex)
    }
  }
  const meaningful = excerpts.filter(e => e.length >= 8)
  const pool = meaningful.length ? meaningful : excerpts
  if (pool.length <= 3) return pool
  const middleCandidates = pool.slice(1, -1)
  const turnWords = ['后来', '改约', '终于', '结果', '原来', '刚才']
  let middle = middleCandidates[0]
  let bestScore = -1
  for (const c of middleCandidates) {
    const score = (turnWords.some(w => c.includes(w)) ? 1000 : 0) + c.length
    if (score > bestScore) {
      bestScore = score
      middle = c
    }
  }
  return [pool[0], middle, pool[pool.length - 1]]
}

export function parseTemporalAnchor(query: string, today: string): TemporalAnchor {
  const s = String(query || '')
  let m = s.match(/(20\d{2})[年/-](\d{1,2})[月/-](\d{1,2})(?:日|号)?/)
  if (m) {
    const target = `${m[1]}-${pad2(Number(m[2]))}-${pad2(Number(m[3]))}`
    return { mode: 'exact_date', targetDate: target, label: m[0] }
  }
  m = s.match(/(\d{1,2})月(\d{1,2})(?:日|号)/)
  if (m) {
    const year = Number(today.slice(0, 4))
    let target = `${year}-${pad2(Number(m[1]))}-${pad2(Number(m[2]))}`
    if (target > shiftYmd(today, 1)) target = `${year - 1}-${pad2(Number(m[1]))}-${pad2(Number(m[2]))}`
    return { mode: 'exact_date', targetDate: target, label: m[0] }
  }
  if (/昨天|昨晚/.test(s)) return { mode: 'exact_date', targetDate: shiftYmd(today, -1), label: '昨天' }
  if (/大前天/.test(s)) return { mode: 'exact_date', targetDate: shiftYmd(today, -3), label: '大前天' }
  if (/前天/.test(s)) return { mode: 'exact_date', targetDate: shiftYmd(today, -2), label: '前天' }
  if (/上次|上一次|最近一次|刚才那次/.test(s)) return { mode: 'latest_session', label: '上次对话' }
  if (/上周|上个星期|这几天|最近几天|近几天|近一周/.test(s)) {
    return { mode: 'date_range', startDate: shiftYmd(today, -7), endDate: today, label: '近 7 天' }
  }
  return { mode: 'none' }
}

export function isTemporalMemoryQuery(query: string, today: string): boolean {
  const anchor = parseTemporalAnchor(query, today)
  if (anchor.mode !== 'none') return true
  return /记得.{0,12}(?:说过|提过|聊过|吗)|之前.{0,12}(?:说过|提过|聊过)|我以前说过|咱们上次聊/.test(query)
}

function tokenizeZh(text: string): string[] {
  const out: string[] = []
  const lower = String(text || '').toLowerCase()
  for (const w of lower.match(/[a-z0-9]+/g) ?? []) out.push(w)
  for (const run of lower.match(/[\u4e00-\u9fff]+/g) ?? []) {
    if (run.length === 1) out.push(run)
    for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2))
  }
  return out
}

export class DialogueRecallStore {
  qdb: QghyDatabase
  profiles: ProfileStore

  constructor(qdb: QghyDatabase, profiles: ProfileStore) {
    this.qdb = qdb
    this.profiles = profiles
  }

  recordMessage(
    elderId: string,
    input: {
      id: string
      sessionId: string
      seq?: number | null
      role: string
      content: string
      isReminder?: boolean
      recordedAt?: string
    },
  ): boolean {
    this.profiles.assertElder(elderId)
    const content = String(input.content || '').trim()
    if (!content) return false
    const info = this.qdb.db.prepare(`
      INSERT OR IGNORE INTO dialogue_messages(id, elder_id, session_id, seq, role, content, is_reminder, recorded_at)
      VALUES(?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      elderId,
      input.sessionId,
      input.seq ?? null,
      input.role,
      content,
      input.isReminder ? 1 : 0,
      input.recordedAt ?? beijingDateTime(),
    )
    return Number(info.changes) > 0
  }

  listRecentConversations(
    elderId: string,
    opts: { limit?: number; sinceDate?: string; throughDate?: string } = {},
  ): ConversationSummaryItem[] {
    this.profiles.assertElder(elderId)
    const sinceSql = opts.sinceDate ? 'AND recorded_at >= ?' : ''
    const throughSql = opts.throughDate ? 'AND recorded_at < ?' : ''
    const params: any[] = [elderId]
    if (opts.sinceDate) params.push(`${opts.sinceDate} 00:00:00`)
    if (opts.throughDate) params.push(shiftYmd(opts.throughDate, 1))
    const rows = this.qdb.db.prepare(`
      SELECT * FROM dialogue_messages
      WHERE elder_id = ? ${sinceSql} ${throughSql}
      ORDER BY recorded_at ASC, COALESCE(seq, 0) ASC, rowid ASC
    `).all(...params) as Record<string, any>[]

    const bySession = new Map<string, DialogueMessage[]>()
    for (const r of rows) {
      const msg: DialogueMessage = {
        id: String(r.id),
        elderId: String(r.elder_id),
        sessionId: String(r.session_id),
        seq: r.seq == null ? null : Number(r.seq),
        role: String(r.role),
        content: String(r.content),
        isReminder: Boolean(r.is_reminder),
        recordedAt: String(r.recorded_at),
      }
      const list = bySession.get(msg.sessionId) ?? []
      list.push(msg)
      bySession.set(msg.sessionId, list)
    }

    const conversations: ConversationSummaryItem[] = []
    for (const [sessionId, msgs] of bySession.entries()) {
      const highlights = extractConversationHighlights(msgs)
      const firstUser = msgs.find(m => m.role === 'user' && !m.isReminder)
      const title = excerptText(firstUser?.content ?? msgs[0]?.content ?? '日常对话', 28)
      conversations.push({
        sessionId,
        startTime: msgs[0].recordedAt,
        title,
        highlights,
        messageCount: msgs.length,
        messages: msgs.map(m => ({
          role: m.role,
          content: m.content,
          recordedAt: m.recordedAt,
          isReminder: m.isReminder,
        })),
      })
    }

    conversations.sort((a, b) => b.startTime.localeCompare(a.startTime))
    return opts.limit ? conversations.slice(0, opts.limit) : conversations
  }

  recall(
    elderId: string,
    query: string,
    opts: { excludeSessionId?: string; excludeMessageId?: string; limit?: number; now?: Date } = {},
  ): {
    anchor: TemporalAnchor
    hits: Array<{ id: string; sessionId: string; recordedAt: string; content: string; score: number }>
    contextPrompt: string
  } {
    this.profiles.assertElder(elderId)
    const today = beijingDate(opts.now ?? new Date())
    const anchor = parseTemporalAnchor(query, today)
    const rows = this.qdb.db.prepare(`
      SELECT * FROM dialogue_messages
      WHERE elder_id = ? AND role = 'user' AND is_reminder = 0
      ORDER BY recorded_at DESC, rowid DESC
      LIMIT 400
    `).all(elderId) as Record<string, any>[]

    const candidates = rows.filter(r => {
      if (opts.excludeMessageId && r.id === opts.excludeMessageId) return false
      if (anchor.mode === 'latest_session' && opts.excludeSessionId && r.session_id === opts.excludeSessionId) return false
      const day = String(r.recorded_at).slice(0, 10)
      if (anchor.mode === 'exact_date' && anchor.targetDate && day !== anchor.targetDate) return false
      if (anchor.mode === 'date_range' && anchor.startDate && anchor.endDate) {
        if (day < anchor.startDate || day > anchor.endDate) return false
      }
      return true
    })

    const limit = Math.max(1, Math.min(12, opts.limit ?? 6))
    let selected: Array<{ id: string; sessionId: string; recordedAt: string; content: string; score: number }>

    if (anchor.mode === 'latest_session' && candidates.length) {
      const targetSession = String(candidates[0].session_id)
      selected = candidates
        .filter(r => r.session_id === targetSession)
        .reverse()
        .slice(-limit)
        .map(r => ({
          id: String(r.id),
          sessionId: String(r.session_id),
          recordedAt: String(r.recorded_at),
          content: String(r.content),
          score: 10,
        }))
    } else {
      const qTokens = tokenizeZh(query)
      const qSet = new Set(qTokens)
      const scored = candidates.map(r => {
        const docTokens = tokenizeZh(String(r.content))
        let overlap = 0
        for (const t of new Set(docTokens)) {
          if (qSet.has(t)) overlap += 1
        }
        const bonus = anchor.mode === 'exact_date' ? 5 : anchor.mode === 'date_range' ? 2 : 0
        return {
          id: String(r.id),
          sessionId: String(r.session_id),
          recordedAt: String(r.recorded_at),
          content: String(r.content),
          score: overlap + bonus,
        }
      })
      selected = scored
        .filter(item => item.score > 0 || anchor.mode === 'exact_date')
        .sort((a, b) => b.score - a.score || b.recordedAt.localeCompare(a.recordedAt))
        .slice(0, limit)
    }

    const contextPrompt = selected.length
      ? [
          `【跨会话原话回忆${anchor.label ? `（时间范围：${anchor.label}）` : ''}】`,
          ...selected.map(h => `- [${h.recordedAt}] 老人原话：「${excerptText(h.content, 160)}」`),
        ].join('\n')
      : ''

    return { anchor, hits: selected, contextPrompt }
  }
}
