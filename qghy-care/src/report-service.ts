// 老人状态概览、近 7 天综合周报聚合与最近对话摘要缓存。
import { createHash } from 'node:crypto'
import { QghyDatabase, beijingDate, beijingDateTime, excerptText, shiftYmd } from './db.ts'
import { ProfileStore, buildProfileSummary } from './profile-store.ts'
import { SymptomStore } from './symptom-store.ts'
import { EmotionStore } from './emotion-store.ts'
import { TopicStore } from './topic-store.ts'
import { ReminderStore } from './reminder-store.ts'
import { DialogueRecallStore } from './memory-recall.ts'

export const REPORT_DAYS = 7
export const DETAIL_LIMIT = 8

export interface WeeklyReportPayload {
  rangeLabel: string
  startDate: string
  endDate: string
  hasData: boolean
  healthCount: number
  chatCount: number
  moodSummary: string
  healthSummary: string
  chatSummary: string
  topics: string[]
  moodCounts: Array<{ mood: string; count: number }>
  moodDetails: Array<{ time: string; emotion: string; mood: string; excerpt: string }>
  healthDetails: Array<{ date: string; symptom: string; recovery: boolean; action: string; excerpt: string }>
  chatDetails: Array<{ time: string; title: string; highlights: string[] }>
  truncated: boolean
  detailLimit: number
}

export class ReportService {
  qdb: QghyDatabase
  profiles: ProfileStore
  symptoms: SymptomStore
  emotions: EmotionStore
  topics: TopicStore
  reminders: ReminderStore
  recall: DialogueRecallStore

  constructor(deps: {
    qdb: QghyDatabase
    profiles: ProfileStore
    symptoms: SymptomStore
    emotions: EmotionStore
    topics: TopicStore
    reminders: ReminderStore
    recall: DialogueRecallStore
  }) {
    this.qdb = deps.qdb
    this.profiles = deps.profiles
    this.symptoms = deps.symptoms
    this.emotions = deps.emotions
    this.topics = deps.topics
    this.reminders = deps.reminders
    this.recall = deps.recall
  }

  getWeeklyReport(elderId: string, now: Date = new Date()): WeeklyReportPayload {
    this.profiles.assertElder(elderId)
    const today = beijingDate(now)
    const start = shiftYmd(today, -(REPORT_DAYS - 1))

    const moods = this.emotions.recordsBetween(elderId, start, today)

    const health = this.symptoms.eventsBetween(elderId, start, today).map(ev => {
      const d = (ev.eventDate ?? ev.logDate).slice(0, 10)
      let ex = excerptText(ev.rawText, 88)
      if (['对话提取', '手动编辑', '当前对话时间'].includes(ex)) ex = ''
      return {
        date: d.slice(5),
        symptom: ev.symptom,
        recovery: ev.isResolved,
        excerpt: ex,
      }
    })

    const chats = this.recall.listRecentConversations(elderId, { sinceDate: start, throughDate: today })
      .filter(c => c.highlights.length > 0)

    const hasData = Boolean(moods.length || health.length || chats.length)

    // 情绪总结
    const groupCounts = new Map<string, number>()
    const nonOtherCounts = new Map<string, number>()
    for (const m of moods) {
      groupCounts.set(m.moodGroup, (groupCounts.get(m.moodGroup) ?? 0) + 1)
      if (m.moodGroup !== '其他') nonOtherCounts.set(m.moodGroup, (nonOtherCounts.get(m.moodGroup) ?? 0) + 1)
    }
    const sortedNonOther = Array.from(nonOtherCounts.entries()).sort((a, b) => b[1] - a[1])
    let moodSummary = '聊天里记下的情绪还不多。'
    if (moods.length >= 2 && sortedNonOther.length) {
      const [dominant, count] = sortedNonOther[0]
      if (count * 2 > moods.length) {
        moodSummary = `聊天里比较常见的心情是${dominant}。`
      } else if (sortedNonOther.length > 1) {
        moodSummary = `聊天里出现了不同的心情，包括${sortedNonOther.slice(0, 2).map(x => x[0]).join('、')}。`
      }
    }

    // 健康总结
    let healthSummary = '这几天没有新的健康记录。'
    if (health.length) {
      const latest = health[0]
      const sym = excerptText(latest.symptom, 28)
      healthSummary = latest.recovery ? `最近说「${sym}」已经好转。` : `最近提到了「${sym}」。`
    }

    // 对话总结
    const chatSummary = chats.length
      ? `保存了 ${chats.length} 次聊天。`
      : moods.length
        ? '有聊天片段可看。'
        : '这几天没有保存聊天。'

    const topics = Array.from(
      new Set(chats.map(c => c.title || excerptText(c.highlights[0], 25)).filter(Boolean)),
    ).slice(0, 3)

    const moodCounts = Array.from(groupCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([mood, count]) => ({ mood, count }))

    return {
      rangeLabel: `${start} 至 ${today} · 最近 ${REPORT_DAYS} 天`,
      startDate: start,
      endDate: today,
      hasData,
      healthCount: health.length,
      chatCount: chats.length,
      moodSummary,
      healthSummary,
      chatSummary,
      topics,
      moodCounts,
      moodDetails: moods.slice(-DETAIL_LIMIT).reverse().map(p => ({
        time: p.recordedAt.slice(5, 16),
        emotion: p.emotion,
        mood: p.moodGroup,
        excerpt: excerptText(p.text, 88),
      })),
      healthDetails: health.slice(0, DETAIL_LIMIT).map(ev => ({
        date: ev.date,
        symptom: ev.symptom,
        recovery: ev.recovery,
        action: ev.recovery ? '提到好转' : '提到',
        excerpt: ev.excerpt,
      })),
      chatDetails: chats.slice(0, DETAIL_LIMIT).map(c => ({
        time: c.startTime.slice(5, 16),
        title: c.title,
        highlights: c.highlights,
      })),
      truncated: moods.length > DETAIL_LIMIT || health.length > DETAIL_LIMIT || chats.length > DETAIL_LIMIT,
      detailLimit: DETAIL_LIMIT,
    }
  }

  getOverview(elderId: string, now: Date = new Date()) {
    const profile = this.profiles.assertElder(elderId)
    const reminders = this.reminders.listReminders(elderId)
    const topics = this.topics.listTopics(elderId)
    const latestEmotion = this.emotions.getLatestEmotion(elderId)
    const report = this.getWeeklyReport(elderId, now)
    const dynamicHealthSummary = this.symptoms.formatHealthStatusWithTime(elderId)

    return {
      elderId: profile.id,
      name: profile.name,
      age: profile.age,
      gender: profile.gender,
      liveAlone: profile.liveAlone,
      hasChildren: profile.hasChildren,
      profileSummary: buildProfileSummary(profile),
      emotionalNeeds: profile.emotionalNeeds,
      dynamicHealthSummary,
      latestEmotion: latestEmotion?.emotion ?? '暂无记录',
      latestEmotionTime: latestEmotion ? latestEmotion.recordedAt.slice(5, 16) : '',
      reminderCount: reminders.length,
      topicCount: topics.length,
      weeklyChatCount: report.chatCount,
      weeklyHealthEventCount: report.healthCount,
      weekRange: `${report.startDate.slice(5)} 至 ${report.endDate.slice(5)}`,
    }
  }

  getRecentConversationDigest(elderId: string): {
    hasData: boolean
    totalCount: number
    usedCount: number
    digest: string
    cachedSummary: string | null
    conversations: ReturnType<DialogueRecallStore['listRecentConversations']>
  } {
    const all = this.recall.listRecentConversations(elderId)
    const recent = all.slice(0, 3)
    if (!recent.length) {
      return { hasData: false, totalCount: 0, usedCount: 0, digest: '', cachedSummary: null, conversations: [] }
    }
    const rawJoin = recent.map(c => c.messages.map(m => `${m.role}:${m.content}`).join('\n')).join('\n---\n')
    const digest = createHash('md5').update(rawJoin).digest('hex')
    const cached = this.qdb.db.prepare('SELECT digest, summary FROM conversation_summaries WHERE elder_id = ?')
      .get(elderId) as { digest?: string; summary?: string } | undefined
    return {
      hasData: true,
      totalCount: all.length,
      usedCount: recent.length,
      digest,
      cachedSummary: cached?.digest === digest ? (cached.summary ?? null) : null,
      conversations: recent,
    }
  }

  saveConversationSummary(elderId: string, digest: string, summary: string, now: Date = new Date()): void {
    this.profiles.assertElder(elderId)
    this.qdb.db.prepare(`
      INSERT INTO conversation_summaries(elder_id, digest, summary, updated_at)
      VALUES(?, ?, ?, ?)
      ON CONFLICT(elder_id) DO UPDATE SET digest = excluded.digest, summary = excluded.summary, updated_at = excluded.updated_at
    `).run(elderId, digest, summary.trim(), beijingDateTime(now))
  }
}
