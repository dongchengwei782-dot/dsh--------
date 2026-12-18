// 智慧康养智能体工具插件 `qghy-tools`：面向 qghy-companion 与 qghy-health 智能体提供只针对当前绑定老人的工具集。
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { elderForAgent } from './qghy-service.ts'

export const name = 'qghy-tools'
export const inject = ['tools', 'qghyCare']

const textOutput = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

export function apply(ctx: Context) {
  ctx.tools.register(defineTool({
    name: 'qghy_create_elder',
    description: '为未绑定的主会话创建首份老人档案。已锁定的会话需引导用户在工作台点＋新建档案。',
    parameters: {
      name: { type: 'string', required: true, description: '老人姓名或称呼，如 张爷爷' },
      age: { type: 'number', description: '可选，年龄' },
      gender: { type: 'string', enum: ['男', '女', '其他', '未设置'], description: '可选，性别' },
      live_alone: { type: 'boolean', description: '可选，是否独居' },
      has_children: { type: 'boolean', description: '可选，是否有子女' },
      work_experience: { type: 'string', description: '可选，工作经历' },
      fixed_interests: { type: 'string', description: '可选，兴趣爱好（逗号分隔）' },
      fixed_habits: { type: 'string', description: '可选，生活习惯（逗号分隔）' },
    },
    output: textOutput,
    async execute(args, exec) {
      const agent = exec.agent
      const { profiles, qdb } = ctx.qghyCare
      if (!agent?.id || agent.session?.header?.parentSession || agent.session?.header?.origin === 'subagent') {
        throw new Error('请在主会话或工作台中创建老人档案。')
      }
      const created = qdb.transaction(() => {
        if (profiles.sessionLocked(agent.id)) throw new Error('本会话已锁定，请在工作台点＋新建档案并切换会话。')
        const elder = profiles.createElder({
          name: args.name,
          age: args.age ?? null,
          gender: args.gender ?? '未设置',
          liveAlone: Boolean(args.live_alone),
          hasChildren: Boolean(args.has_children),
          workExperience: args.work_experience ?? '',
          fixedInterests: args.fixed_interests ?? '',
          fixedHabits: args.fixed_habits ?? '',
        })
        profiles.bindSession(agent.id, elder.id, true)
        return elder
      })
      return JSON.stringify({ ok: true, elder: created })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'qghy_get_profile',
    description: '读取当前绑定老人的完整画像（年龄、独居、子女、工作经历、兴趣、习惯、动态健康、情感需求）以及近期健康时间线与 15 天症状统计。',
    parameters: {
      include_stats: { type: 'boolean', description: '是否同时返回近 15 天症状统计，默认 false' },
    },
    output: textOutput,
    async execute(args, exec) {
      const elderId = elderForAgent(ctx.qghyCare.profiles, exec.agent)
      const profile = ctx.qghyCare.profiles.assertElder(elderId)
      const payload: Record<string, any> = {
        profile,
        dynamicHealthWithTime: ctx.qghyCare.symptoms.formatHealthStatusWithTime(elderId),
        unrecoveredSymptoms: ctx.qghyCare.symptoms.getUnrecoveredSymptoms(elderId),
        recentTimeline: ctx.qghyCare.symptoms.getTimeline(elderId, 12),
      }
      if (args.include_stats) {
        payload.healthStats = ctx.qghyCare.symptoms.getHealthStats(elderId)
      }
      return JSON.stringify(payload)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'qghy_record_health_event',
    description: '显式登记当前老人的症状发生或症状好转记录，并同步更新老人动态健康状态。',
    parameters: {
      symptom: { type: 'string', required: true, description: '症状名称，例如 头晕、咳嗽、失眠' },
      status: { type: 'string', enum: ['symptom', 'recovery'], required: true, description: 'symptom=新发/持续症状，recovery=已好转/痊愈' },
      event_date: { type: 'string', description: '可选，发生或好转日期 YYYY-MM-DD' },
      note: { type: 'string', description: '可选，简短原话或说明' },
    },
    output: textOutput,
    async execute(args, exec) {
      const elderId = elderForAgent(ctx.qghyCare.profiles, exec.agent)
      const sessionId = exec.agent!.session?.header?.parentSession || exec.agent!.id
      const sources = ctx.qghyCare.turnSources.get(sessionId) ?? []
      const result = ctx.qghyCare.symptoms.recordToolEvent(elderId, args.symptom, args.status, {
        eventDate: args.event_date || null,
        rawText: args.note || '',
        sessionId,
        sources,
      })
      return JSON.stringify({ ok: true, ...result })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'qghy_manage_reminders',
    description: '查看、创建、删除或轮询当前老人的日程/服药定时提醒（支持单次、每日、每周重复）。',
    parameters: {
      action: { type: 'string', enum: ['list', 'add', 'delete', 'poll'], required: true, description: '操作类型' },
      time: { type: 'string', description: 'add 时必填，24 小时制 HH:MM，如 08:30' },
      content: { type: 'string', description: 'add 时必填，提醒内容，如 吃降压药' },
      repeat_type: { type: 'string', enum: ['none', 'daily', 'weekly'], description: '重复方式，默认 none' },
      weekdays: { type: 'array', items: { type: 'number' }, description: 'repeat_type=weekly 时填 0(周一)..6(周日)' },
      date: { type: 'string', description: '单次提醒日期 YYYY-MM-DD' },
      reminder_id: { type: 'string', description: 'delete 时必填，提醒编号' },
    },
    output: textOutput,
    async execute(args, exec) {
      const elderId = elderForAgent(ctx.qghyCare.profiles, exec.agent)
      if (args.action === 'list') {
        return JSON.stringify({ reminders: ctx.qghyCare.reminders.listReminders(elderId) })
      }
      if (args.action === 'add') {
        const reminder = ctx.qghyCare.reminders.addReminder(elderId, {
          time: args.time ?? '',
          content: args.content ?? '',
          repeatType: (args.repeat_type as any) ?? 'none',
          weekdays: args.weekdays ?? [],
          date: args.date ?? null,
          reuseActive: true,
        })
        return JSON.stringify({ ok: true, reminder })
      }
      if (args.action === 'delete') {
        const ok = ctx.qghyCare.reminders.deleteReminder(elderId, args.reminder_id ?? '')
        return JSON.stringify({ ok })
      }
      ctx.qghyCare.reminders.runDue()
      return JSON.stringify({ triggered: ctx.qghyCare.reminders.pollPending(elderId, false) })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'qghy_recommend_topics',
    description: '获取当前老人的个人话题库推荐或主动聊天的开场话题引子，支持按分类筛选。',
    parameters: {
      category_id: { type: 'string', enum: ['all', 'nostalgia', 'news', 'daily', 'relax', 'practical'], description: '话题分类，默认 all' },
      top_k: { type: 'number', description: '返回条数，默认 3' },
      mark_used_id: { type: 'string', description: '可选，标记某条话题已使用以进入冷却期' },
    },
    output: textOutput,
    async execute(args, exec) {
      const elderId = elderForAgent(ctx.qghyCare.profiles, exec.agent)
      if (args.mark_used_id) {
        ctx.qghyCare.topics.markTopicUsed(elderId, args.mark_used_id)
      }
      const recs = ctx.qghyCare.topics.recommendTopics(elderId, {
        categoryId: (args.category_id as any) ?? 'all',
        topK: args.top_k ?? 3,
      })
      return JSON.stringify({
        recommendations: recs.map(r => ({ ...r.topic, score: r.score })),
        proactive: ctx.qghyCare.topics.getProactiveContext(elderId),
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'qghy_get_weekly_report',
    description: '获取当前老人的状态概览、近 7 天综合周报（情绪趋势、健康症状与好转、聊天亮点）或近 15 天情感需求统计。',
    parameters: {
      view: { type: 'string', enum: ['weekly', 'overview', 'emotion_needs', 'daily_mood'], description: '查看视图，默认 weekly' },
    },
    output: textOutput,
    async execute(args, exec) {
      const elderId = elderForAgent(ctx.qghyCare.profiles, exec.agent)
      const view = args.view ?? 'weekly'
      if (view === 'overview') return JSON.stringify(ctx.qghyCare.reports.getOverview(elderId))
      if (view === 'emotion_needs') return JSON.stringify(ctx.qghyCare.emotions.getEmotionalNeedsAnalytics(elderId))
      if (view === 'daily_mood') return JSON.stringify(ctx.qghyCare.emotions.getDailyMoodPayload(elderId))
      return JSON.stringify(ctx.qghyCare.reports.getWeeklyReport(elderId))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'qghy_recall_history',
    description: '按关键词或时间锚点（如昨天、前天、上周、上次、具体日期）检索当前老人的历史对话原话。',
    parameters: {
      query: { type: 'string', required: true, description: '查询内容或时间表达' },
      limit: { type: 'number', description: '最多返回条数，默认 6' },
    },
    output: textOutput,
    async execute(args, exec) {
      const elderId = elderForAgent(ctx.qghyCare.profiles, exec.agent)
      const res = ctx.qghyCare.recall.recall(elderId, args.query, {
        excludeSessionId: exec.agent?.id,
        limit: args.limit ?? 6,
      })
      return JSON.stringify(res)
    },
  }))
}
