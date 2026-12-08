import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore, usable, temporal } from '../src/memory-store.ts'
import { captureMessage, apply as memoryHooks } from '../src/memory-hooks.ts'
import { Context } from '@deepseek-ai/cordis'
import { TypertRegistry } from '@deepseek-ai/dsh-typert-registry'
import { apply as memoryTools } from '../src/memory-tools.ts'
import { apply as answerTool } from '../src/present-answer.ts'
import { descriptors } from '../src/memory-service.ts'

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'care-memory-'))
  const seeds = join(directory, 'patients'); mkdirSync(seeds)
  for (const id of ['elder-a', 'elder-b']) writeFileSync(join(seeds, `${id}.json`), JSON.stringify({ id, displayName: id, age: 78, sex: '男', facts: [
    { id: 'f1', type: '用药', content: '华法林', status: '已确认', source: '测试药单', recordedAt: '2026-01-01' },
    { id: 'f2', type: '监测', content: '过去血压记录', status: '已确认', source: '测试记录', recordedAt: '2025-01-01', validTo: '2025-12-31' },
  ] }))
  const path = join(directory, 'memory.sqlite'), store = new MemoryStore(path); store.seed(seeds)
  const source = (patient = 'elder-a', id = 'chat:message', quote = '他今天头晕，昨天吃了两次布洛芬') => store.source(patient, { id, quote, kind: 'user', sessionId: 'chat', seq: 5, recordedAt: new Date().toISOString() })
  const candidate = (extra = {}) => store.propose('elder-a', { type: '症状', content: '头晕', sourceId: 'chat:message', sourceQuote: '今天头晕', ...extra })
  return { store, source, candidate, path, seeds, close: () => { store.close(); rmSync(directory, { recursive: true, force: true }) } }
}

test('待确认报告跨进程重开仍保留，导入不会覆盖用户更正', () => {
  const f = fixture()
  try {
    f.source(); const c = f.candidate()
    f.store.review('elder-a', c.id, c.version, 'confirm')
    const imported = f.store.facts('elder-a').find(x => x.id === 'f1')!
    f.store.review('elder-a', imported.id, imported.version, 'correct', { type: '用药', content: '华法林，按新药单记录' })
    const reopened = new MemoryStore(f.path)
    try {
      reopened.seed(f.seeds)
      assert.equal(reopened.facts('elder-a').find(x => x.id === c.id)?.status, '用户确认')
      assert.equal(reopened.facts('elder-a').find(x => x.id === 'f1')?.content, '华法林，按新药单记录')
      assert.equal(reopened.history('elder-a', 'f1').length, 2)
    } finally { reopened.close() }
  } finally { f.close() }
})
test('拒绝伪造原话、其他患者来源和助手转述', () => {
  const f = fixture()
  try {
    f.source('elder-b', 'b:message')
    assert.throws(() => f.candidate({ sourceId: 'b:message' }), /不属于/)
    f.source()
    assert.throws(() => f.candidate({ sourceQuote: '医生已经确认' }), /原话/)
    f.store.source('elder-a', { id: 'assistant', quote: '今天头晕', kind: 'assistant', recordedAt: '2026-11-16' })
    assert.throws(() => f.candidate({ sourceId: 'assistant' }), /用户原话/)
    assert.equal(f.store.facts('elder-b').length, 2)
  } finally { f.close() }
})
test('相同来源重试幂等，已否认报告不会因重试复活', () => {
  const f = fixture()
  try {
    f.source(); const first = f.candidate()
    assert.equal(f.candidate().id, first.id)
    f.store.review('elder-a', first.id, first.version, 'reject')
    assert.equal(f.candidate().status, '已否认')
    assert.equal(f.store.profile('elder-a').pending.length, 0)
    assert.equal(f.store.facts('elder-a').length, 3)
  } finally { f.close() }
})
test('两人同时确认只有首个版本生效，冲突更正遇到旧记录变化会回滚', () => {
  const f = fixture()
  try {
    f.source(); const first = f.candidate({ supersedes: 'f1' })
    const old = f.store.facts('elder-a').find(x => x.id === 'f1')!
    f.store.review('elder-a', 'f1', old.version, 'correct', { type: '用药', content: '新的药单' })
    const revision = f.store.revision('elder-a')
    assert.throws(() => f.store.review('elder-a', first.id, first.version, 'confirm'), /原记录已变化/)
    assert.equal(f.store.revision('elder-a'), revision)
    assert.equal(f.store.facts('elder-a').find(x => x.id === first.id)?.status, '待确认')
    const second = f.candidate({ content: '昨天吃了两次布洛芬', sourceQuote: '昨天吃了两次布洛芬' })
    f.store.review('elder-a', second.id, second.version, 'confirm')
    assert.throws(() => f.store.review('elder-a', second.id, second.version, 'confirm'), /记录已变化/)
  } finally { f.close() }
})
test('明确替代在用户确认后生效，并保留双方历史', () => {
  const f = fixture()
  try {
    f.source(); const draft = f.candidate({ supersedes: 'f1' })
    assert.equal(f.store.facts('elder-a').find(x => x.id === 'f1')?.status, '已确认')
    f.store.review('elder-a', draft.id, draft.version, 'confirm')
    assert.equal(f.store.facts('elder-a').find(x => x.id === 'f1')?.status, '已替代')
    assert.equal(f.store.history('elder-a', 'f1').length, 2)
    assert.equal(f.store.history('elder-a', draft.id).length, 2)
    assert.equal(f.candidate({ supersedes: 'f1' }).status, '用户确认')
  } finally { f.close() }
})
test('年月精度的有效期按整个月或整年处理', () => {
  assert.equal(temporal('2026', '2026-11', '2026-11-16'), '当前适用')
  assert.equal(temporal('2026', '2026-11', '2026-12-01'), '历史记录')
  assert.equal(temporal('2027', undefined, '2026-12-31'), '尚未生效')
})
test('待核对更正使原记录进入争议视图，否认后恢复原记录', () => {
  const f = fixture()
  try {
    f.source(); const c = f.candidate({ supersedes: 'f1' })
    assert.ok(!f.store.view('elder-a').confirmed.some(x => x.id === 'f1'))
    assert.ok(f.store.view('elder-a').contested.some(x => x.id === 'f1'))
    assert.throws(() => f.store.validateReferences('elder-a', ['f1']), /冲突/)
    f.store.review('elder-a', c.id, c.version, 'reject')
    assert.ok(f.store.view('elder-a').confirmed.some(x => x.id === 'f1'))
  } finally { f.close() }
})
test('检索可找两个字的中文；过期、未来和待确认记录不进入可用前提', () => {
  const f = fixture()
  try {
    f.source(); const c = f.candidate({ validFrom: '2099-01-01' })
    f.store.review('elder-a', c.id, c.version, 'confirm')
    assert.equal(f.store.sources('elder-a', '头晕').length, 1)
    const view = f.store.view('elder-a', '头晕')
    assert.ok(view.confirmed.every(usable))
    assert.ok(!view.confirmed.some(x => x.id === c.id || x.id === 'f2'))
    assert.ok(view.historical.some(x => x.id === c.id))
    assert.throws(() => f.candidate({ validFrom: '2026-02-30' }), /有效/)
    assert.throws(() => f.candidate({ validFrom: '2026-11-16', validTo: '2026-01-01' }), /早于/)
  } finally { f.close() }
})
test('答复拒绝过期、待确认和已变更的档案引用', () => {
  const f = fixture()
  try {
    f.source(); const c = f.candidate()
    f.store.validateReferences('elder-a', ['f1'], f.store.revision('elder-a'))
    assert.throws(() => f.store.validateReferences('elder-a', ['f2']), /失效/)
    assert.throws(() => f.store.validateReferences('elder-a', [c.id]), /待确认/)
    const revision = f.store.revision('elder-a')
    f.store.review('elder-a', c.id, c.version, 'confirm')
    assert.throws(() => f.store.validateReferences('elder-a', ['f1'], revision), /版本已变化/)
  } finally { f.close() }
})

test('对话采集与工具形成闭环，答复不会把模型转述当作原话保存', async () => {
  const f = fixture()
  try {
    const memory = { store: f.store } as any
    captureMessage(memory, 'chat', { id: 'msg', source: { kind: 'user' }, content: [{ type: 'text', text: '今天头晕' }] }, Date.now(), 2)
    captureMessage(memory, 'chat', { id: 'summary', source: { kind: 'care-memory' }, content: [{ type: 'text', text: '模型摘要' }] }, Date.now(), 3)
    assert.equal(f.store.sources('elder-a').length, 1)
    const tools = new Map<string, any>()
    const ctx = { careMemory: memory, tools: { register: (tool: any) => tools.set(tool.name, tool) }, logger: { warn() {} } } as any
    memoryTools(ctx); answerTool(ctx)
    let ended = false
    const exec = { callId: 'answer1', agent: { id: 'chat' }, concludeTurn: () => { ended = true } } as any
    const search = JSON.parse(await tools.get('search_patient_memory').execute({ query: '头晕' }, exec))
    assert.equal(search.sources[0].id, 'chat:msg')
    const args = { level: 'info', headline: '需要核对', summary: '请核对报告', memory_revision: search.revision,
      new_facts: [{ type: '症状', content: '头晕', source_quote: '今天头晕' }, { type: '疾病', content: '模型猜测的疾病' }] }
    await tools.get('present_care_answer').execute(args, exec)
    assert.ok(ended)
    assert.equal(f.store.profile('elder-a').pending.length, 1)
    assert.equal(f.store.profile('elder-a').pending[0].sourceQuote, '今天头晕')
    assert.ok(descriptors.every(d => d.parameters.every(p => p.codec.mode === 'strict')))
    ended = false
    await assert.rejects(() => tools.get('present_care_answer').execute({ ...args, new_facts: [] }, exec), /版本已变化/)
    assert.equal(ended, false)
  } finally { f.close() }
})
test('急症呈现不被数据库写入故障或旧版本阻断', async () => {
  const tools = new Map<string, any>()
  const fail = () => { throw new Error('模拟数据库故障') }
  answerTool({ tools: { register: (tool: any) => tools.set(tool.name, tool) }, careMemory: { store: { validateReferences: fail, sources: fail, answer: fail } }, logger: { warn() {} } } as any)
  let ended = false
  await tools.get('present_care_answer').execute({ level: 'emergency', headline: '立即就医', summary: '请及时寻求帮助', new_facts: [{ type: '症状', content: '测试报告' }] },
    { callId: 'emergency', agent: { id: 'chat' }, concludeTurn: () => { ended = true } })
  assert.ok(ended)
})

test('真实 Cordis 挂点注入有长度边界的记忆，普通会话不采集', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'care-memory-hook-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = directory
  const ctx = new Context(), handlers = new Map<string, any>()
  let preset = 'care-lead'
  new TypertRegistry(ctx)
  ctx.provide('sessionQuery', { listSessions: async () => [] } as any)
  ctx.provide('agentPresets', { composedPreset: () => preset } as any)
  const fiber = ctx.plugin({ name: 'memory-hook-test', apply(pluginCtx: Context) {
    const on = pluginCtx.on.bind(pluginCtx)
    pluginCtx.on = ((event: string, fn: any, ...rest: any[]) => { handlers.set(event, fn); return (on as any)(event, fn, ...rest) }) as any
    memoryHooks(pluginCtx)
  } })
  try {
    await fiber
    const message = { id: 'msg', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '今天头晕。' + '原始报告'.repeat(10000) }] }
    const agent = { id: 'hook-test', ctx: {} }
    const payload = { agent, messages: [message], turn: 1, signal: new AbortController().signal }
    const listener = handlers.get('agent/pre-step')
    const first = await listener(payload, async () => ({ kind: 'enter', messages: [message] }))
    assert.equal(first.messages.length, 2)
    assert.equal(first.messages[1].source.kind, 'care-memory')
    assert.ok(first.messages[1].content[0].text.length < 16500)
    const second = await listener(payload, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(second.messages.length, 0)
    const memory = ctx.get('careMemory')!
    assert.equal(memory.store.sources('elder-a').length, 1)
    assert.equal(memory.store.sources('elder-a')[0].quote, message.content[0].text)
    preset = 'standard'
    await listener({ ...payload, agent: { id: 'ordinary', ctx: {} }, messages: [{ ...message, id: 'other' }] }, async () => ({ kind: 'enter', messages: [] }))
    assert.equal(memory.store.sources('elder-a').length, 1)
  } finally {
    await fiber.dispose()
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(directory, { recursive: true, force: true })
  }
})
