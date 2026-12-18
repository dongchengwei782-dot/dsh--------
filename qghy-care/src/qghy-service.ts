// dsh 原生 TypertRemoteService：以 `qghyCare` 命名空间暴露全部智慧康养后端能力（严格 owner 鉴权 + 会话隔离）。
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TypertRemoteService, RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import { QghyDatabase, splitTagList } from './db.ts'
import { ProfileStore, elderCreateSchema, elderUpdateSchema } from './profile-store.ts'
import { SymptomStore } from './symptom-store.ts'
import { EmotionStore } from './emotion-store.ts'
import { TopicStore, TOPIC_CATEGORIES } from './topic-store.ts'
import { ReminderStore } from './reminder-store.ts'
import { DialogueRecallStore } from './memory-recall.ts'
import { ReportService } from './report-service.ts'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

const idStr = z.string().trim().min(1).max(200)
const sessionOpt = { session_id: idStr.optional(), elder_id: idStr.optional() }
const editableRowSchema = z.object({
  symptom: z.string().trim().min(1).max(100),
  status: z.enum(['未好转', '已好转']),
  eventDate: z.string().trim().max(20).default(''),
  note: z.string().trim().max(300).default(''),
}).strict()

const requests = {
  listElders: z.object({}).strict(),
  createElder: z.object({ session_id: idStr.optional(), elder: elderCreateSchema }).strict(),
  updateElder: z.object({ ...sessionOpt, elder: elderUpdateSchema }).strict(),
  deleteElder: z.object({ elder_id: idStr }).strict(),
  selectElder: z.object({ session_id: idStr, elder_id: idStr }).strict(),
  getSessionState: z.object({ session_id: idStr }).strict(),

  getOverview: z.object(sessionOpt).strict(),
  getWeeklyReport: z.object(sessionOpt).strict(),

  getProfile: z.object(sessionOpt).strict(),
  previewHealthTimeline: z.object({ ...sessionOpt, dynamicHealth: z.union([z.string().max(1000), z.array(z.string().max(60))]) }).strict(),
  saveProfile: z.object({
    ...sessionOpt,
    elder: elderUpdateSchema,
    timelineRows: z.array(editableRowSchema).optional(),
    removedSymptoms: z.array(z.string().trim().min(1).max(100)).optional(),
  }).strict(),

  getHealthLogs: z.object({ ...sessionOpt, limit: z.number().int().min(1).max(500).optional() }).strict(),
  getHealthStats: z.object({ ...sessionOpt, windowDays: z.number().int().min(1).max(90).optional() }).strict(),

  getEmotionNeeds: z.object({ ...sessionOpt, days: z.number().int().min(1).max(90).optional() }).strict(),
  getDailyMood: z.object(sessionOpt).strict(),
  getEmotionSentences: z.object({ ...sessionOpt, emotion: z.string().max(40).optional() }).strict(),

  getTopics: z.object(sessionOpt).strict(),
  syncTopics: z.object(sessionOpt).strict(),
  upsertTopic: z.object({
    ...sessionOpt,
    topicId: idStr.optional(),
    title: z.string().trim().min(1).max(60),
    starter: z.string().trim().min(1).max(200),
    categoryId: z.enum(['nostalgia', 'news', 'daily', 'relax', 'practical']).optional(),
    needTags: z.array(z.string().max(30)).optional(),
    interestTags: z.array(z.string().max(40)).optional(),
    cooldownDays: z.number().int().min(1).max(90).optional(),
  }).strict(),
  deleteTopic: z.object({ ...sessionOpt, topicId: idStr }).strict(),
  getProactiveContext: z.object(sessionOpt).strict(),

  listReminders: z.object(sessionOpt).strict(),
  addReminder: z.object({
    ...sessionOpt,
    time: z.string().trim().min(3).max(20),
    content: z.string().trim().min(1).max(200),
    repeatType: z.enum(['none', 'daily', 'weekly']).optional(),
    weekdays: z.array(z.number().int().min(0).max(6)).optional(),
    date: z.string().trim().max(20).nullable().optional(),
  }).strict(),
  deleteReminder: z.object({ ...sessionOpt, reminderId: idStr }).strict(),
  pollReminders: z.object({ ...sessionOpt, consume: z.boolean().optional() }).strict(),
  acknowledgeReminders: z.object({ ...sessionOpt, elder_id: idStr, ids: z.array(idStr).min(1) }).strict(),

  getConversations: z.object({ ...sessionOpt, limit: z.number().int().min(1).max(50).optional() }).strict(),
  getConversationSummary: z.object(sessionOpt).strict(),
  saveConversationSummary: z.object({ ...sessionOpt, digest: idStr, summary: z.string().trim().min(1).max(4000) }).strict(),
}

export const QGHY_REMOTE_METHODS = Object.keys(requests)
export const qghyDescriptors = QGHY_REMOTE_METHODS.map(method => ({
  id: `dsh-qghy-care:qghyCare/${method}`,
  service: 'qghyCare',
  namespace: 'qghyCare',
  method,
  invocation: { kind: 'direct' as const },
  parameters: [{
    name: 'request',
    wire: 'request',
    source: 'json' as const,
    codec: {
      mode: 'strict' as const,
      typeSymbol: `QghyCare.${method}.Request`,
      create: () => requests[method as keyof typeof requests],
    },
  }],
  result: { mode: 'src-json' as const },
}))

declare module '@deepseek-ai/cordis' {
  interface Context {
    qghyCare: QghyCareService
  }
}

export function elderForAgent(profiles: ProfileStore, agent: any): string {
  if (!agent?.id) throw new Error('缺少已绑定的康养会话。')
  if (profiles.sessionRetired(agent.id)) throw new Error('该会话的老人档案已删除，请新建会话。')
  const existing = profiles.boundElder(agent.id)
  const header = agent.session?.header
  const parent = header?.parentSession && profiles.boundElder(header.parentSession)
  if (existing && parent && existing !== parent) throw new Error('子会话与父会话的老人身份不一致。')
  if (existing) return existing
  if (parent) return profiles.bindSession(agent.id, parent, true)
  if (header?.parentSession || header?.origin === 'subagent' || header?.isSeeded) throw new Error('无法确认父会话的老人身份，请在主会话先选择老人。')
  const resolved = profiles.elderForSession(agent.id)
  if (!resolved) throw new Error('尚未创建任何老人档案，请先新增一位老人档案。')
  return resolved
}

export class QghyCareService extends TypertRemoteService {
  qdb: QghyDatabase
  profiles: ProfileStore
  symptoms: SymptomStore
  emotions: EmotionStore
  topics: TopicStore
  reminders: ReminderStore
  recall: DialogueRecallStore
  reports: ReportService
  readonly turnSources = new Map<string, string[]>()

  constructor(ctx: Context, dbPath?: string) {
    super(ctx, 'qghyCare')
    const resolvedPath = dbPath ?? join(process.env.DSH_HOME || join(ROOT, '..', '.dsh-home'), 'qghy-care.sqlite')
    this.qdb = new QghyDatabase(resolvedPath)
    this.profiles = new ProfileStore(this.qdb)
    this.symptoms = new SymptomStore(this.qdb, this.profiles)
    this.emotions = new EmotionStore(this.qdb, this.profiles)
    this.topics = new TopicStore(this.qdb, this.profiles)
    this.reminders = new ReminderStore(this.qdb, this.profiles)
    this.recall = new DialogueRecallStore(this.qdb, this.profiles)
    this.reports = new ReportService({
      qdb: this.qdb,
      profiles: this.profiles,
      symptoms: this.symptoms,
      emotions: this.emotions,
      topics: this.topics,
      reminders: this.reminders,
      recall: this.recall,
    })

    ctx.effect(() => () => {
      this.reminders.stopScheduler()
      this.qdb.close()
    }, 'qghy-care: database & scheduler')
  }

  private owner(request: unknown): Record<string, any> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') {
      throw new RemoteError('gateway/bad-request', '智慧康养后端仅允许本机所有者访问。', {})
    }
    if (!request || typeof request !== 'object' || Array.isArray(request)) {
      throw new RemoteError('gateway/bad-request', '请求格式不正确。', {})
    }
    return request as Record<string, any>
  }

  private busy(sessionId: string): boolean {
    const agent = (this.ctx as any).get?.('agents')?.get(sessionId)
    return Boolean(agent && (agent.status === 'running' || agent.inbox?.nextTurn?.length || agent.inbox?.nextStep?.length))
  }

  private resolveElderTarget(parsed: { session_id?: string; elder_id?: string }): string {
    if (parsed.session_id) {
      const bound = this.profiles.elderForSession(parsed.session_id)
      if (!bound) throw new Error('尚未创建老人档案，请先新增一位老人。')
      if (parsed.elder_id && parsed.elder_id !== bound) {
        throw new Error('当前会话已绑定其他老人，请切换会话或刷新后重试。')
      }
      return bound
    }
    const target = parsed.elder_id ?? this.profiles.defaultElderId()
    if (!target) throw new Error('尚未创建老人档案，请先新增一位老人。')
    this.profiles.assertElder(target)
    return target
  }

  private exec<K extends keyof typeof requests, T>(
    key: K,
    request: unknown,
    fn: (parsed: z.infer<(typeof requests)[K]>) => T,
  ): T {
    const raw = this.owner(request)
    try {
      const parsed = requests[key].parse(raw) as z.infer<(typeof requests)[K]>
      return fn(parsed)
    } catch (error) {
      if (error instanceof RemoteError) throw error
      const msg = error instanceof z.ZodError ? error.issues[0]?.message || '请核对输入参数。' : (error as Error).message
      throw new RemoteError('gateway/bad-request', msg, {})
    }
  }

  async listElders(request: unknown) {
    return this.exec('listElders', request, () => ({
      elders: this.profiles.listElders(),
      defaultElderId: this.profiles.defaultElderId(),
      sessionMap: this.profiles.sessionMap(),
    }))
  }

  async createElder(request: unknown) {
    return this.exec('createElder', request, parsed => this.qdb.transaction(() => {
      if (parsed.session_id && (this.profiles.sessionLocked(parsed.session_id) || this.busy(parsed.session_id))) {
        throw new Error('当前会话已锁定或正在处理消息，请在工作台新建老人档案。')
      }
      const created = this.profiles.createElder(parsed.elder)
      for (const symptom of created.dynamicHealth) {
        this.symptoms.recordEvent(created.id, symptom, 'manual_symptom', { eventDateText: '建档时登记' })
      }
      if (parsed.session_id) this.profiles.bindSession(parsed.session_id, created.id, false)
      return {
        elder: created,
        boundElderId: created.id,
        elders: this.profiles.listElders(),
        defaultElderId: this.profiles.defaultElderId(),
      }
    }))
  }

  async updateElder(request: unknown) {
    return this.exec('updateElder', request, parsed => ({ elder: this.persistProfile(parsed).profile }))
  }

  async deleteElder(request: unknown) {
    return this.exec('deleteElder', request, parsed => ({
      ok: this.profiles.deleteElder(parsed.elder_id),
      elders: this.profiles.listElders(),
      defaultElderId: this.profiles.defaultElderId(),
    }))
  }

  async selectElder(request: unknown) {
    return this.exec('selectElder', request, parsed => {
      if (this.busy(parsed.session_id)) throw new Error('会话正在处理消息，请新建会话再切换老人。')
      this.profiles.bindSession(parsed.session_id, parsed.elder_id, false)
      this.profiles.setDefaultElder(parsed.elder_id)
      return {
        elder: this.profiles.assertElder(parsed.elder_id),
        defaultElderId: this.profiles.defaultElderId(),
        canChangeElder: !this.profiles.sessionLocked(parsed.session_id),
      }
    })
  }

  async getSessionState(request: unknown) {
    return this.exec('getSessionState', request, parsed => {
      const elderId = this.profiles.elderForSession(parsed.session_id)
      return {
        elder: elderId ? this.profiles.getElder(elderId) : null,
        elders: this.profiles.listElders(),
        defaultElderId: this.profiles.defaultElderId(),
        canChangeElder: !this.profiles.sessionLocked(parsed.session_id) && !this.busy(parsed.session_id),
      }
    })
  }

  async getOverview(request: unknown) {
    return this.exec('getOverview', request, parsed => this.reports.getOverview(this.resolveElderTarget(parsed)))
  }

  async getWeeklyReport(request: unknown) {
    return this.exec('getWeeklyReport', request, parsed => this.reports.getWeeklyReport(this.resolveElderTarget(parsed)))
  }

  async getProfile(request: unknown) {
    return this.exec('getProfile', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      return {
        profile: this.profiles.assertElder(elderId),
        dynamicHealthWithTime: this.symptoms.formatHealthStatusWithTime(elderId),
        timeline: this.symptoms.getTimeline(elderId, 20),
        editableTimelineRows: this.symptoms.getEditableRows(elderId),
      }
    })
  }

  async previewHealthTimeline(request: unknown) {
    return this.exec('previewHealthTimeline', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      const list = Array.isArray(parsed.dynamicHealth) ? parsed.dynamicHealth : parsed.dynamicHealth.split(/[，,;；、\n]/)
      return { rows: this.symptoms.getEditableRows(elderId, list) }
    })
  }

  async saveProfile(request: unknown) {
    return this.exec('saveProfile', request, parsed => this.persistProfile(parsed))
  }

  private persistProfile(parsed: z.infer<typeof requests.saveProfile>) {
    return this.qdb.transaction(() => {
      const elderId = this.resolveElderTarget(parsed)
      const previous = this.profiles.assertElder(elderId)
      const removed = new Set(parsed.removedSymptoms)
      let rows = parsed.timelineRows
      if (parsed.elder.dynamicHealth !== undefined) {
        const health = splitTagList(parsed.elder.dynamicHealth)
        for (const symptom of previous.dynamicHealth) {
          if (!health.includes(symptom)) removed.add(symptom)
        }
        rows = this.symptoms.mergeProfileRows(
          elderId, rows ?? this.symptoms.getEditableRows(elderId), health,
        )
      }
      this.profiles.updateElder(elderId, parsed.elder)
      const timelineUpdated = rows || removed.size
        ? this.symptoms.applyEditableRows(elderId, rows ?? [], new Date(), [...removed])
        : 0
      return {
        ok: true,
        profile: this.profiles.assertElder(elderId),
        previousVersion: previous.version,
        timelineUpdated,
      }
    })
  }

  async getHealthLogs(request: unknown) {
    return this.exec('getHealthLogs', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      return {
        unrecovered: this.symptoms.getUnrecoveredSymptoms(elderId),
        groups: this.symptoms.getGroupedLogs(elderId, parsed.limit ?? 100),
      }
    })
  }

  async getHealthStats(request: unknown) {
    return this.exec('getHealthStats', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      return this.symptoms.getHealthStats(elderId, new Date(), parsed.windowDays ?? 15)
    })
  }

  async getEmotionNeeds(request: unknown) {
    return this.exec('getEmotionNeeds', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      return this.emotions.getEmotionalNeedsAnalytics(elderId, new Date(), parsed.days ?? 15)
    })
  }

  async getDailyMood(request: unknown) {
    return this.exec('getDailyMood', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      return this.emotions.getDailyMoodPayload(elderId)
    })
  }

  async getEmotionSentences(request: unknown) {
    return this.exec('getEmotionSentences', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      return this.emotions.getEmotionSentences(elderId, parsed.emotion)
    })
  }

  async getTopics(request: unknown) {
    return this.exec('getTopics', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      const profile = this.profiles.assertElder(elderId)
      if (this.topics.listTopics(elderId).length < 2) {
        this.topics.syncFromProfile(elderId)
      }
      const topics = this.topics.listTopics(elderId)
      const recommended = this.topics.recommendTopics(elderId, {
        currentNeeds: profile.emotionalNeeds,
        topK: Math.max(1, topics.length),
        respectCooldown: false,
      })
      return {
        categories: TOPIC_CATEGORIES,
        currentNeeds: profile.emotionalNeeds,
        topics,
        recommended: recommended.map(r => ({ ...r.topic, score: r.score })),
      }
    })
  }

  async syncTopics(request: unknown) {
    return this.exec('syncTopics', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      const recent = this.recall.listRecentConversations(elderId, { limit: 3 })
      const msgs = recent.flatMap(c => c.messages)
      let added = this.topics.learnFromMessages(elderId, msgs, new Date(), true)
      if (this.topics.listTopics(elderId).length < 2) {
        added += this.topics.syncFromProfile(elderId)
      }
      return { ok: true, added }
    })
  }

  async upsertTopic(request: unknown) {
    return this.exec('upsertTopic', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      const topic = this.topics.upsertTopic(elderId, {
        topicId: parsed.topicId,
        title: parsed.title,
        starter: parsed.starter,
        categoryId: parsed.categoryId,
        needTags: parsed.needTags,
        interestTags: parsed.interestTags,
        cooldownDays: parsed.cooldownDays,
        source: 'manual',
      })
      return { ok: true, topic }
    })
  }

  async deleteTopic(request: unknown) {
    return this.exec('deleteTopic', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      return { ok: this.topics.deleteTopic(elderId, parsed.topicId) }
    })
  }

  async getProactiveContext(request: unknown) {
    return this.exec('getProactiveContext', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      return this.topics.getProactiveContext(elderId)
    })
  }

  async listReminders(request: unknown) {
    return this.exec('listReminders', request, parsed => ({
      reminders: this.reminders.listReminders(this.resolveElderTarget(parsed)),
    }))
  }

  async addReminder(request: unknown) {
    return this.exec('addReminder', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      const reminder = this.reminders.addReminder(elderId, {
        time: parsed.time,
        content: parsed.content,
        repeatType: parsed.repeatType,
        weekdays: parsed.weekdays,
        date: parsed.date ?? null,
      })
      return { ok: true, reminder }
    })
  }

  async deleteReminder(request: unknown) {
    return this.exec('deleteReminder', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      return { ok: this.reminders.deleteReminder(elderId, parsed.reminderId) }
    })
  }

  async pollReminders(request: unknown) {
    return this.exec('pollReminders', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      this.reminders.runDue()
      return { triggered: this.reminders.pollPending(elderId, parsed.consume ?? true) }
    })
  }

  async acknowledgeReminders(request: unknown) {
    return this.exec('acknowledgeReminders', request, parsed => {
      this.reminders.acknowledge(this.resolveElderTarget(parsed), parsed.ids)
      return { ok: true }
    })
  }

  async getConversations(request: unknown) {
    return this.exec('getConversations', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      return { conversations: this.recall.listRecentConversations(elderId, { limit: parsed.limit ?? 10 }) }
    })
  }

  async getConversationSummary(request: unknown) {
    return this.exec('getConversationSummary', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      return this.reports.getRecentConversationDigest(elderId)
    })
  }

  async saveConversationSummary(request: unknown) {
    return this.exec('saveConversationSummary', request, parsed => {
      const elderId = this.resolveElderTarget(parsed)
      this.reports.saveConversationSummary(elderId, parsed.digest, parsed.summary)
      return { ok: true }
    })
  }
}
