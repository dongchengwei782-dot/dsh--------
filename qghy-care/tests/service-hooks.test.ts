import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { apply as applyHooks, ingestUserTurn, buildCompanionContextNotice } from '../src/qghy-hooks.ts'
import { apply as applyTools } from '../src/qghy-tools.ts'
import { QghyCareService, qghyDescriptors } from '../src/qghy-service.ts'

function createMockHost() {
  const ctx = new Context() as any
  const registeredTools = new Map<string, any>()
  const handlers = new Map<string, any>()
  let preset = 'qghy-companion'

  new TypertRegistry(ctx)
  ctx.provide('sessionQuery', {
    listSessions: async () => [],
    readSession: async () => ({ session: {}, events: [], inheritedEventCount: 0 }),
  })
  ctx.provide('agentPresets', {
    composedPreset: () => preset,
  })
  ctx.provide('tools', {
    register: (tool: any) => { registeredTools.set(tool.name, tool); return () => {} },
  })
  ctx.logger = { warn: () => {}, info: () => {}, error: () => {} }
  let principalKind = 'owner'
  ctx.provide('invocation', {
    get peer() { return { principal: { kind: principalKind } } },
  })

  return {
    ctx,
    registeredTools,
    handlers,
    setPreset: (p: string) => { preset = p },
    setPrincipal: (kind: string) => { principalKind = kind },
  }
}

test('Typert RPC 服务鉴权、全量方法校验与跨老人隔离', async () => {
  const { ctx, setPrincipal } = createMockHost()
  let service: QghyCareService | null = null
  const fiber = ctx.plugin({
    name: 'qghy-rpc-test',
    apply(pluginCtx: Context) {
      service = new QghyCareService(pluginCtx, ':memory:')
    },
  })
  await fiber
  try {
    assert.ok(service)
    assert.ok(qghyDescriptors.length >= 20)

    // 非本机所有者请求必须拒绝
    setPrincipal('guest')
    await assert.rejects(() => service!.listElders({}), /本机所有者/)

    setPrincipal('owner')
    const createdA = await service!.createElder({
      session_id: 'sess-a',
      elder: { name: '孙爷爷', age: 79, gender: '男', liveAlone: true, fixedInterests: ['听戏曲'] },
    })
    const createdB = await service!.createElder({
      elder: { name: '吴奶奶', age: 73, gender: '女' },
    })

    // 在 sess-a 中尝试用 elder_id=B 读取应报错（防跨档案串读）
    await assert.rejects(
      () => service!.getProfile({ session_id: 'sess-a', elder_id: createdB.elder.id }),
      /已绑定其他老人/,
    )

    // 添加提醒与话题并通过 RPC 查询
    const rem = await service!.addReminder({
      session_id: 'sess-a',
      time: '07:30',
      content: '量血压',
      repeatType: 'daily',
    })
    assert.equal(rem.ok, true)
    assert.equal((await service!.listReminders({ session_id: 'sess-a' })).reminders.length, 1)
    assert.equal((await service!.listReminders({ elder_id: createdB.elder.id })).reminders.length, 0)

    const topicRes = await service!.upsertTopic({
      session_id: 'sess-a',
      title: '老上海往事',
      starter: '想起您提过年轻时在上海工作，那会儿最难忘的是什么？',
      categoryId: 'nostalgia',
    })
    assert.equal(topicRes.ok, true)
    const topicsView = await service!.getTopics({ session_id: 'sess-a' })
    assert.ok(topicsView.topics.some((t: any) => t.title === '老上海往事'))

    // getTopics 会在话题不足 2 条时自动从画像兴趣同步，故包含手动新增 + 兴趣同步共 2 条
    const ov = await service!.getOverview({ session_id: 'sess-a' })
    assert.equal(ov.reminderCount, 1)
    assert.equal(ov.topicCount, 2)
  } finally {
    await fiber.dispose()
  }
})

test('真实 Cordis 挂载、agent/pre-step 采集与注入、智能体工具及 preset 隔离', async () => {
  const { ctx, registeredTools, handlers, setPreset } = createMockHost()
  const hookFiber = ctx.plugin({
    name: 'qghy-core-test',
    inject: ['typert', 'sessionQuery', 'agentPresets'],
    apply(pluginCtx: Context) {
      const origOn = pluginCtx.on.bind(pluginCtx)
      ;(pluginCtx as any).on = (event: string, fn: any, ...rest: any[]) => {
        handlers.set(event, fn)
        return (origOn as any)(event, fn, ...rest)
      }
      applyHooks(pluginCtx, { dbPath: ':memory:', schedulerIntervalMs: 60_000 })
    },
  })
  const toolFiber = ctx.plugin({
    name: 'qghy-tools-test',
    inject: ['tools', 'qghyCare'],
    apply: applyTools,
  })
  await hookFiber
  await toolFiber

  try {
    const service: QghyCareService = ctx.get('qghyCare')
    assert.ok(service)
    assert.ok(registeredTools.has('qghy_get_profile'))
    assert.ok(registeredTools.has('qghy_manage_reminders'))
    assert.ok(registeredTools.has('qghy_recommend_topics'))
    assert.ok(registeredTools.has('qghy_get_weekly_report'))
    assert.ok(registeredTools.has('qghy_recall_history'))

    const elder = service.profiles.createElder({ name: '刘爷爷', age: 81, gender: '男', fixedInterests: ['京剧'] })
    service.profiles.bindSession('main-sess', elder.id, true)

    // 真实 agent/pre-step 钩子触发：采集提醒/情感需求并注入 qghy-care notice
    const preStep = handlers.get('agent/pre-step')
    assert.ok(preStep)
    const msg1 = { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '明天早上八点提醒我吃降压药，我一个人有点孤单' }] }
    const agent = { id: 'main-sess', ctx: {} }
    const step1 = await preStep(
      { agent, messages: [msg1], turn: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [msg1] }),
    )
    assert.equal(step1.messages.length, 2)
    assert.equal(step1.messages[1].source.kind, 'qghy-care')
    assert.ok(step1.messages[1].content[0].text.includes('刘爷爷'))
    assert.ok(step1.messages[1].content[0].text.includes('08:00'))
    assert.equal(service.reminders.listReminders(elder.id).length, 1)

    // 非 qghy-companion 会话（如 care-lead）完全不采集、不注入，确保与 elder-care 彻底隔离
    setPreset('care-lead')
    const msgOther = { id: 'm-other', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '每天9点提醒我吃华法林' }] }
    const otherStep = await preStep(
      { agent: { id: 'care-sess', ctx: {} }, messages: [msgOther], turn: 1, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [msgOther] }),
    )
    assert.equal(otherStep.messages.length, 1)
    assert.equal(service.reminders.listReminders(elder.id).length, 1)

    // 切回 qghy-companion，测试症状与兴趣采集
    setPreset('qghy-companion')
    const now = new Date('2026-12-14T09:00:00+08:00')
    const sig2 = ingestUserTurn(service, elder.id, 'main-sess', 'm2', '我今天有点头晕，我平时喜欢养花', now)
    assert.deepEqual(sig2.reportedHealth, ['头晕'])
    assert.ok(service.profiles.assertElder(elder.id).fixedInterests.includes('养花'))
    const notice = buildCompanionContextNotice(service, elder.id, 'main-sess', 'm2', '我今天有点头晕', sig2, now)
    assert.ok(notice.includes('头晕'))

    // 验证子智能体继承父会话老人身份调用工具
    const subAgent = {
      id: 'sub-sess',
      ctx: {},
      session: { header: { parentSession: 'main-sess', origin: 'subagent' } },
    }
    const profileJson = await registeredTools.get('qghy_get_profile').execute({ include_stats: true }, { agent: subAgent })
    const parsed = JSON.parse(profileJson)
    assert.equal(parsed.profile.id, elder.id)
    assert.ok(parsed.unrecoveredSymptoms.includes('头晕'))
    assert.equal(parsed.healthStats.hasData, true)

    const remJson = await registeredTools.get('qghy_manage_reminders').execute({ action: 'list' }, { agent: subAgent })
    assert.equal(JSON.parse(remJson).reminders.length, 1)
  } finally {
    await toolFiber.dispose()
    await hookFiber.dispose()
  }
})

async function setupCare() {
  const host = createMockHost()
  const fiber = host.ctx.plugin({
    name: 'qghy-regression',
    inject: ['typert', 'sessionQuery', 'agentPresets'],
    apply(ctx: Context) {
      const on = ctx.on.bind(ctx)
      ;(ctx as any).on = (event: string, fn: any, ...args: any[]) => {
        host.handlers.set(event, fn)
        return (on as any)(event, fn, ...args)
      }
      applyHooks(ctx, { dbPath: ':memory:' })
    },
  })
  await fiber
  const service: QghyCareService = host.ctx.get('qghyCare')
  applyTools(host.ctx)
  const a = service.profiles.createElder({ name: '甲' })
  const b = service.profiles.createElder({ name: '乙' })
  const agent = { id: 'session-a', ctx: {} }
  service.profiles.bindSession(agent.id, a.id, true)
  const call = (name: string, args: object, caller: typeof agent = agent) => host.registeredTools.get(name).execute(args, { agent: caller })
  const step = (texts: string[], turn = 1) => {
    const messages = texts.map((text, i) => ({
      id: `msg-${turn}-${i}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }],
    }))
    return host.handlers.get('agent/pre-step')(
      { agent, messages, turn, signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages }),
    )
  }
  return { fiber, service, a, b, agent, call, step }
}

test('锁定会话拒绝建档，删除后旧会话无法回退到另一位老人', async t => {
  const { fiber, service, a, b, agent, call, step } = await setupCare()
  t.after(() => fiber.dispose())
  await assert.rejects(call('qghy_create_elder', { name: '丙' }), /锁定/)
  await assert.rejects(service.createElder({ session_id: agent.id, elder: { name: '丙' } }), /锁定/)
  assert.equal(service.profiles.listElders().length, 2)
  await service.deleteElder({ elder_id: a.id })
  assert.equal(service.profiles.defaultElderId(), b.id)
  assert.equal(service.profiles.elderForSession(agent.id), null)
  await assert.rejects(service.selectElder({ session_id: agent.id, elder_id: b.id }), /已删除/)
  await assert.rejects(call('qghy_get_profile', {}), /已删除/)
  assert.equal((await step(['我今天头晕'])).kind, 'reject')
  assert.deepEqual(service.symptoms.getTimeline(b.id), [])
  assert.equal(service.profiles.elderForSession('fresh'), b.id)
})

test('一批多条消息逐条处理，混合提醒保留症状，工具重试按原消息去重', async t => {
  const { fiber, service, a, call, step } = await setupCare()
  t.after(() => fiber.dispose())
  const texts = ['我今天胸闷，明早八点提醒我复诊', '我今天发热了']
  const first = await step(texts)
  assert.match(first.messages.at(-1).content[0].text, /复诊/)
  assert.equal((await step([])).messages.length, 0)
  await step(texts)
  const reminders = service.reminders.listReminders(a.id)
  assert.deepEqual(reminders.map(r => r.content), ['复诊'])
  const repeated = JSON.parse(await call('qghy_manage_reminders', {
    action: 'add', time: '08:00', date: reminders[0].date, content: '复诊',
  }))
  assert.equal(repeated.reminder.id, reminders[0].id)
  assert.equal(service.reminders.listReminders(a.id).length, 1)
  assert.equal(service.emotions.listRecords(a.id).length, 2)
  assert.deepEqual(service.symptoms.getUnrecoveredSymptoms(a.id), ['胸闷', '发烧'])
  for (const symptom of ['胸闷', '发热', '发烧']) {
    const saved = JSON.parse(await call('qghy_record_health_event', { status: 'symptom', symptom }))
    assert.equal(saved.deduplicated, true)
  }
  const child = { id: 'health-child', ctx: {}, session: { header: { parentSession: 'session-a', origin: 'subagent' } } }
  await call('qghy_record_health_event', { status: 'symptom', symptom: '发热' }, child)
  assert.equal(service.symptoms.getTimeline(a.id).length, 2)
  await step(['我又发热了'], 2)
  assert.equal(service.symptoms.getTimeline(a.id).length, 3)
})

test('建档时登记的症状进入统计，后续更新档案只同步改动', async t => {
  const { fiber, service } = await setupCare()
  t.after(() => fiber.dispose())
  const { elder } = await service.createElder({ elder: { name: '丙', dynamicHealth: '头晕、头晕' } })
  const target = { elder_id: elder.id }
  assert.equal((await service.getWeeklyReport(target)).healthCount, 1)
  assert.equal(service.symptoms.getTimeline(elder.id)[0].eventDate, null)
  assert.match(service.symptoms.formatHealthStatusWithTime(elder.id), /首次记录于/)
  await service.updateElder({ ...target, elder: { version: elder.version, dynamicHealth: '头晕、乏力' } })
  assert.equal(service.symptoms.getTimeline(elder.id).length, 2)
  await service.updateElder({ ...target, elder: { dynamicHealth: '乏力' } })
  assert.deepEqual(service.symptoms.getUnrecoveredSymptoms(elder.id), ['乏力'])
})

test('档案与时间线一起保存，备注、移除、版本冲突和失败回滚均生效', async t => {
  const { fiber, service, a } = await setupCare()
  t.after(() => fiber.dispose())
  const request = { elder_id: a.id }
  const initial = await service.saveProfile({
    ...request, elder: { version: a.version, dynamicHealth: '头晕' }, timelineRows: [],
  })
  assert.deepEqual(initial.profile.dynamicHealth, ['头晕'])
  const rows = service.symptoms.getEditableRows(a.id)
  rows[0].note = '已核实'
  const edited = await service.saveProfile({
    ...request, elder: { version: initial.profile.version, dynamicHealth: '头晕、失眠' }, timelineRows: rows,
  })
  assert.equal(service.symptoms.getEditableRows(a.id)[0].note, '已核实')
  assert.equal(service.symptoms.getTimeline(a.id).length, 2)
  await assert.rejects(service.saveProfile({ ...request, elder: { version: a.version }, timelineRows: [] }), /已被其他操作更新/)
  await assert.rejects(service.saveProfile({
    ...request, elder: { version: edited.profile.version, name: '不能提交' },
    timelineRows: [{ ...rows[0], eventDate: '2026-02-30' }],
  }), /有效/)
  assert.deepEqual(service.profiles.getElder(a.id), edited.profile)
  await service.saveProfile({
    ...request, elder: { version: edited.profile.version, dynamicHealth: '头晕、失眠' },
    timelineRows: rows, removedSymptoms: ['失眠'],
  })
  assert.deepEqual(service.symptoms.getUnrecoveredSymptoms(a.id), ['头晕'])
  await service.saveProfile({ ...request, elder: { dynamicHealth: '' }, timelineRows: rows })
  assert.deepEqual(service.symptoms.getEditableRows(a.id), [])
})

test('十五天健康统计按事件日筛选，周报总数独立于八条详情上限', async t => {
  const { fiber, service, a } = await setupCare()
  t.after(() => fiber.dispose())
  const now = new Date('2026-12-15T09:00:00+08:00')
  service.symptoms.recordEvent(a.id, '头痛', 'symptom', { now, eventDate: '2026-11-30' })
  service.symptoms.recordEvent(a.id, '乏力', 'symptom', { now, eventDate: '2026-12-01' })
  for (let i = 0; i < 12; i++) {
    service.symptoms.recordEvent(a.id, '头晕', 'symptom', { now })
    service.recall.recordMessage(a.id, {
      id: 'msg' + i, sessionId: 'chat' + i, role: 'user',
      content: '今天去公园散步见到了老朋友', recordedAt: '2026-12-15 08:00:00',
    })
  }
  service.recall.recordMessage(a.id, {
    id: 'future', sessionId: 'future', role: 'user', content: '今天和老朋友下棋', recordedAt: '2026-12-16 00:00:00',
  })
  const stats = service.symptoms.getHealthStats(a.id, now)
  assert.equal(stats.totalRecords, 13)
  assert.equal(stats.heatmap.matrix.flat().reduce((sum, n) => sum + n, 0), 13)
  const report = service.reports.getWeeklyReport(a.id, now)
  assert.equal(report.healthCount, 12)
  assert.equal(report.chatCount, 12)
  assert.equal(report.healthDetails.length, 8)
  assert.equal(report.chatDetails.length, 8)
})

test('刷新和同步话题不刷高计数，删除后不会自动复活', async t => {
  const { fiber, service, a } = await setupCare()
  t.after(() => fiber.dispose())
  const request = { elder_id: a.id }
  service.profiles.updateElder(a.id, { fixedInterests: ['京剧'] })
  const first = (await service.getTopics(request)).topics[0]
  await service.syncTopics(request)
  assert.deepEqual((await service.getTopics(request)).topics, [first])
  await service.deleteTopic({ ...request, topicId: first.id })
  assert.deepEqual((await service.getTopics(request)).topics, [])
  await service.upsertTopic({ ...request, title: '京剧', starter: '聊聊京剧' })
  assert.equal((await service.getTopics(request)).topics.length, 1)
})

test('构造对话上下文不消费提醒，确认只作用于当前老人的指定记录', async t => {
  const { fiber, service, a, b, agent } = await setupCare()
  t.after(() => fiber.dispose())
  const now = new Date('2026-12-15T09:00:00+08:00')
  const signals = ingestUserTurn(service, a.id, agent.id, 'm1', '你好', now)
  service.reminders.addReminder(a.id, { time: '09:00', content: '散步' }, now)
  const notice = buildCompanionContextNotice(service, a.id, agent.id, 'm1', '你好', signals, now)
  assert.match(notice, /散步/)
  const pending = service.reminders.pollPending(a.id, false)
  assert.equal(pending.length, 1)
  const ids = pending.map(item => item.id)
  await service.acknowledgeReminders({ elder_id: b.id, ids })
  assert.equal(service.reminders.pollPending(a.id, false).length, 1)
  await service.acknowledgeReminders({ elder_id: a.id, ids })
  assert.equal(service.reminders.pollPending(a.id, false).length, 0)
})
