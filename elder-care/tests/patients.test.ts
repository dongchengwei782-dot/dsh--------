import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore, today } from '../src/memory-store.ts'
import { patientForAgent } from '../src/memory-service.ts'
import { captureMessage } from '../src/memory-hooks.ts'
import { apply as profileTool } from '../src/patient-profile.ts'
import { apply as memoryTools } from '../src/memory-tools.ts'

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'care-patients-')), seeds = join(directory, 'seeds'), path = join(directory, 'memory.sqlite')
  mkdirSync(seeds)
  writeFileSync(join(seeds, 'elder-a.json'), JSON.stringify({ id: 'elder-a', displayName: '老人 A（虚构示例）', age: 78, sex: '男', facts: [
    { id: 'f1', type: '用药', content: '仅属于示例的药物', status: '已确认', source: '演示', recordedAt: '2026-01-01' },
  ] }))
  const store = new MemoryStore(path); store.seed(seeds)
  return { store, path, seeds, close: () => { store.close(); rmSync(directory, { recursive: true, force: true }) } }
}

test('自由新增档案从空白开始，未知年龄和过敏不自动补成示例信息', () => {
  const f = fixture()
  try {
    const p = f.store.createPatient({ displayName: '王爷爷', sex: '未填写' })
    assert.notEqual(p.id, 'elder-a')
    assert.equal(p.age, undefined)
    assert.equal(p.isDemo, false)
    assert.equal(p.facts.length, 0)
    assert.equal(f.store.facts('elder-a').length, 1)
    const q = f.store.createPatient({ displayName: '王爷爷', sex: '女', age: 80 })
    assert.notEqual(p.id, q.id) // 同名不等于同一人。
    assert.equal(f.store.listPatients().length, 3)
    assert.equal(f.store.defaultPatient(), q.id)
  } finally { f.close() }
})
test('出生日期计算年龄，基本资料更新有版本校验并使旧答复版本失效', () => {
  const f = fixture()
  try {
    const p = f.store.createPatient({ displayName: '测试老人', sex: '男', birthDate: `${Number(today().slice(0, 4)) - 80}-01-01` })
    assert.equal(p.age, 80)
    const revision = p.revision
    const changed = f.store.updatePatient(p.id, p.profileVersion, { displayName: '测试老人新称呼', sex: '男', age: 81 })
    assert.equal(changed.age, 81)
    assert.equal(changed.birthDate, undefined)
    assert.ok(changed.revision > revision)
    assert.throws(() => f.store.validateReferences(p.id, [], revision), /版本已变化/)
    assert.throws(() => f.store.updatePatient(p.id, p.profileVersion, { displayName: '并发修改', sex: '女' }), /基本资料已变化/)
    assert.throws(() => f.store.createPatient({ displayName: '坏日期', sex: '男', birthDate: '2025-02-30' }), /有效日期/)
    assert.throws(() => f.store.createPatient({ displayName: '未来出生', sex: '男', birthDate: '2099-01-01' }), /晚于今天/)
    assert.throws(() => f.store.createPatient({ displayName: '年龄不合法', sex: '男', age: 200 }), /年龄/)
  } finally { f.close() }
})
test('手动录入疾病、药单、监测和自定义类别保留来源，不伪造医学核验', () => {
  const f = fixture()
  try {
    const p = f.store.createPatient({ displayName: '实际档案测试', sex: '女' })
    for (const type of ['疾病', '用药', '监测', '吞咽与进食']) f.store.addRecord(p.id, { type, content: `${type}的原始记录`, source: '家属提供的记录', validFrom: today() })
    const facts = f.store.facts(p.id)
    assert.equal(facts.length, 4)
    assert.ok(facts.every(x => x.status === '用户确认'))
    assert.equal(f.store.readSource(p.id, facts[0].sourceId).kind, 'manual')
    assert.throws(() => f.store.addRecord(p.id, { type: '监测', content: '来源未知', source: '' }), /来源说明/)
    assert.throws(() => f.store.readSource('elder-a', facts[0].sourceId), /不属于/)
  } finally { f.close() }
})
test('发送前可选择老人，发送后绑定固定，新建档案不会挪用原会话', () => {
  const f = fixture()
  try {
    f.store.bindSession('old-chat', 'elder-a')
    const p = f.store.createPatient({ displayName: '新老人', sex: '男' })
    f.store.bindSession('blank-chat', 'elder-a')
    f.store.bindSession('blank-chat', p.id)
    captureMessage({ store: f.store } as any, 'blank-chat', { id: 'msg', source: { kind: 'user' }, content: [{ type: 'text', text: '今天的情况' }] }, Date.now(), 1)
    assert.equal(f.store.sessionLocked('blank-chat'), true)
    assert.throws(() => f.store.bindSession('blank-chat', 'elder-a'), /新建会话/)
    assert.equal(f.store.patientForSession('old-chat'), 'elder-a')
    const q = f.store.createPatient({ displayName: '另一位老人', sex: '女' })
    assert.equal(f.store.patientForSession('blank-chat'), p.id)
    assert.equal(f.store.patientForSession('brand-new-chat'), q.id)
  } finally { f.close() }
})
test('子智能体继承父会话，档案和来源工具不能跨老人读取', async () => {
  const f = fixture()
  try {
    const p = f.store.createPatient({ displayName: '新老人', sex: '女' })
    f.store.addRecord(p.id, { type: '照护需求', content: '仅新老人需要的照护', source: '本人提供' })
    f.store.bindSession('parent', p.id, true)
    const agent = { id: 'child', session: { header: { origin: 'subagent', parentSession: 'parent' } } }
    assert.equal(patientForAgent(f.store, agent), p.id)
    assert.throws(() => f.store.source('elder-a', { id: 'wrong-owner', sessionId: 'parent', quote: '写错对象的原话', kind: 'user', recordedAt: today() }), /绑定了其他老人/)
    assert.throws(() => patientForAgent(f.store, { id: 'orphan', session: { header: { origin: 'subagent' } } }), /父会话/)
    const tools = new Map<string, any>()
    const ctx = { careMemory: { store: f.store }, tools: { register: (t: any) => tools.set(t.name, t) } } as any
    profileTool(ctx); memoryTools(ctx)
    const result = await tools.get('read_patient_profile').execute({}, { agent })
    assert.match(result, /仅新老人需要的照护/)
    assert.doesNotMatch(result, /仅属于示例的药物/)
    await assert.rejects(() => tools.get('read_patient_profile').execute({ patient_id: 'elder-a' }, { agent }), /跨档案/)
    await assert.rejects(() => tools.get('read_memory_source').execute({ source_id: 'seed:elder-a:f1' }, { agent }), /不属于/)
  } finally { f.close() }
})
test('旧数据库升级和重启保留来源归属、新档案、手动记录与默认选择', () => {
  const f = fixture()
  try {
    f.store.source('elder-a', { id: 'old-source', quote: '旧会话原话', kind: 'user', sessionId: 'legacy-chat', recordedAt: today() })
    const p = f.store.createPatient({ displayName: '重启测试', sex: '男' })
    f.store.addRecord(p.id, { type: '监测', content: '家庭记录', source: '家属测量' })
    f.store.bindSession('new-chat', p.id, true)
    const reopened = new MemoryStore(f.path)
    try {
      reopened.seed(f.seeds)
      assert.equal(reopened.patientForSession('legacy-chat'), 'elder-a')
      assert.equal(reopened.patientForSession('new-chat'), p.id)
      assert.equal(reopened.defaultPatient(), p.id)
      assert.equal(reopened.facts(p.id).length, 1)
      assert.equal(reopened.listPatients().length, 2)
    } finally { reopened.close() }
  } finally { f.close() }
})
test('v1 数据库无损迁移，未来版本不会被旧程序降级', () => {
  const f = fixture()
  try {
    f.store.source('elder-a', { id: 'old-v1-source', quote: '旧版来源', kind: 'user', sessionId: 'v1-chat', recordedAt: today() })
    f.store.db.exec('DROP TABLE patient_sessions; DROP TABLE memory_settings; DROP TABLE patient_profile_history; PRAGMA user_version=1;')
    const migrated = new MemoryStore(f.path)
    try {
      assert.equal(migrated.db.prepare('PRAGMA user_version').get()?.user_version, 2)
      assert.equal(migrated.patientForSession('v1-chat'), 'elder-a')
      assert.equal(migrated.sessionLocked('v1-chat'), true)
      assert.equal(migrated.facts('elder-a')[0].content, '仅属于示例的药物')
      assert.equal(migrated.readSource('elder-a', 'old-v1-source').quote, '旧版来源')
      migrated.db.exec('PRAGMA user_version=3')
      assert.throws(() => new MemoryStore(f.path), /高于当前程序/)
      assert.equal(migrated.db.prepare('PRAGMA user_version').get()?.user_version, 3)
    } finally { migrated.close() }
  } finally { f.close() }
})
