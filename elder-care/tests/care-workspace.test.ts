import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { MemoryStore, today } from '../src/memory-store.ts'
import { CareStore, activeOn } from '../src/care-store.ts'
import { CareMemory, descriptors } from '../src/memory-service.ts'

const shift = (n: number) => { const d = new Date(`${today()}T00:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
function fixture(path = ':memory:') {
  const memory = new MemoryStore(path), care = new CareStore(memory)
  const a = memory.createPatient({ displayName: '照护测试甲', sex: '未填写' }).id
  const b = memory.createPatient({ displayName: '照护测试乙', sex: '未填写' }).id
  return { memory, care, a, b }
}
const planInput = () => ({ kind: 'plan', name: '测试药品', dose: '按核实药单的测试剂量', source: '测试处方', times: ['08:00', '20:00'], startDate: shift(-2), actor: '家属' })

test('工作台空白起步，所有业务记录隔离到老人，不向另一位老人写入', () => {
  const f = fixture()
  try {
    assert.equal(f.care.read(f.a).plans.length, 0)
    const plan = f.care.save(f.a, planInput())
    const { createdAt, recordedAt, ...edit } = plan
    assert.throws(() => f.care.save(f.b, { ...edit, name: '错误改写' }), /没有找到/)
    assert.throws(() => f.care.recordDose(f.b, { planId: plan.id, date: today(), time: '08:00', status: '未服用', actor: '家属' }), /当前老人/)
    assert.equal(f.care.read(f.b).plans.length, 0)
    assert.equal(f.care.history(f.b, plan.id).length, 0)
    assert.equal(f.care.read(f.a).doses.length, 0) // 尚未打卡不是漏服。
  } finally { f.memory.close() }
})

test('剂次状态唯一，更新需要当前版本，实际服药时间和处方快照保留', () => {
  const f = fixture()
  try {
    const p = f.care.save(f.a, planInput())
    const input = { planId: p.id, date: today(), time: '08:00', status: '待确认', actor: '家属' }
    const first = f.care.recordDose(f.a, input)
    assert.throws(() => f.care.recordDose(f.a, input), /记录已变化/)
    const latest = f.care.recordDose(f.a, { ...input, version: first.version, status: '已服用', takenAt: new Date().toISOString() })
    assert.equal(f.care.read(f.a).doses.length, 1)
    assert.equal(latest.planSnapshot.dose, planInput().dose)
    assert.equal(f.care.history(f.a, latest.id).length, 2)
    assert.throws(() => f.care.recordDose(f.a, { ...input, version: first.version, status: '未服用' }), /记录已变化/)
    assert.throws(() => f.care.recordDose(f.a, { ...input, time: '12:00' }), /有效用药计划/)
    assert.throws(() => f.care.recordDose(f.a, { ...input, date: shift(1) }), /不能提前/)
    assert.throws(() => f.care.recordDose(f.a, { ...input, version: latest.version, status: '已服用' }), /实际服药时间/)
    const { createdAt, recordedAt, ...edit } = p
    assert.throws(() => f.care.save(f.a, { ...edit, dose: '改变剂量' }), /结束原计划/)
    assert.throws(() => f.care.save(f.a, { ...edit, endDate: shift(-1) }), /结束日期不能早于已有/)
    f.care.save(f.a, { ...edit, endDate: today() })
    assert.equal(f.care.read(f.a).doses[0].planSnapshot.dose, planInput().dose)
  } finally { f.memory.close() }
})

test('按日生成任务，完成状态按日期保存，取消完成不抹掉执行历史', () => {
  const f = fixture()
  try {
    const task = f.care.save(f.a, { kind: 'task', title: '测试照护任务', date: shift(-1), repeat: 'daily', actor: '家属' })
    assert.equal(activeOn(task, shift(-2)), false)
    assert.equal(activeOn(task, today()), true)
    const first = f.care.complete(f.a, { taskId: task.id, date: today(), done: true, actor: '家属' })
    assert.equal(f.care.read(f.a).completions[0].done, true)
    assert.equal(f.care.read(f.a, shift(-1)).completions.length, 0)
    f.care.complete(f.a, { taskId: task.id, date: today(), done: false, actor: '家属', version: first.version })
    assert.equal(f.care.history(f.a, first.id).length, 2)
    assert.equal(f.care.read(f.a).completions[0].done, false)
    assert.throws(() => f.care.complete(f.a, { taskId: task.id, date: shift(1), done: true, actor: '家属' }), /不能提前/)
  } finally { f.memory.close() }
})

test('测量数值和时间有效，编辑与撤回留痕，撤回记录不进入问答上下文', () => {
  const f = fixture()
  try {
    const input = { kind: 'observation', category: '血压', date: today(), time: '08:30', systolic: 130, diastolic: 80, actor: '家属' }
    const item = f.care.save(f.a, input)
    f.care.save(f.a, { ...input, id: item.id, version: item.version, systolic: 135 })
    assert.throws(() => f.care.retract(f.a, item.id, item.version, '家属'), /记录已变化/)
    const latest = f.care.read(f.a).observations[0]
    f.care.retract(f.a, latest.id, latest.version, '家属')
    assert.equal(f.care.read(f.a).observations[0].retracted, true)
    assert.equal(f.care.context(f.a).observations.length, 0)
    assert.equal(f.care.history(f.a, item.id).length, 3)
    assert.throws(() => f.care.save(f.a, { ...input, date: '2026-02-30' }))
    assert.throws(() => f.care.save(f.a, { ...input, date: shift(1) }), /未来/)
    assert.throws(() => f.care.save(f.a, { ...input, diastolic: undefined }), /舒张压/)
  } finally { f.memory.close() }
})

test('复诊跨月可查看，业务数据重开数据库后保留且不覆盖档案', () => {
  const directory = mkdtempSync(join(tmpdir(), 'care-workspace-')), path = join(directory, 'care.sqlite')
  const f = fixture(path)
  try {
    const item = f.care.save(f.a, { kind: 'appointment', title: '测试复诊', date: shift(35), time: '09:00', owner: '子女', actor: '家属', status: '已安排' })
    const reopened = new MemoryStore(path)
    try {
      const care = new CareStore(reopened)
      assert.equal(care.read(f.a).appointments[0].id, item.id)
      assert.equal(care.read(f.b).appointments.length, 0)
      assert.equal(reopened.profile(f.a).facts.length, 0)
      assert.equal(reopened.metadata(f.a).displayName, '照护测试甲')
    } finally { reopened.close() }
  } finally {
    f.memory.close()
    assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + '\\'))
    rmSync(directory, { recursive: true, force: true })
  }
})

test('所有工作台 RPC 要求会话与预期老人编号，不能通过参数选择其他老人', () => {
  for (const descriptor of descriptors.filter(d => d.method.startsWith('care'))) {
    const schema = descriptor.parameters[0].codec.create()
    assert.equal(schema.safeParse({ session_id: 's1' }).success, false)
    if (descriptor.method === 'careRead') assert.equal(schema.safeParse({ session_id: 's1', expected_patient_id: 'p1' }).success, true)
  }
})

test('合法切换老人不被旧页面校验拦截，旧页面提交仍被拒绝，锁定会话不可切换', async () => {
  const f = fixture()
  try {
    const service = Object.create(CareMemory.prototype) as CareMemory
    Object.defineProperty(service, 'ctx', { value: { invocation: { peer: { principal: { kind: 'owner' } } },
      sessionQuery: { readSession: async () => ({ events: [], session: {}, inheritedEventCount: 0 }) }, get: () => undefined } })
    service.store = f.memory; service.care = f.care
    f.memory.bindSession('ui-switch', f.a)
    const selected = await service.selectPatient({ session_id: 'ui-switch', patient_id: f.b }) as any
    assert.equal(selected.id, f.b)
    await assert.rejects(() => service.careRead({ session_id: 'ui-switch', expected_patient_id: f.a }), /照护对象已切换/)
    await assert.rejects(() => service.careSave({ session_id: 'ui-switch', expected_patient_id: f.a, item: planInput() }), /照护对象已切换/)
    assert.equal(f.care.read(f.b).plans.length, 0)
    const current = await service.careRead({ session_id: 'ui-switch', expected_patient_id: f.b }) as any
    assert.equal(current.patientId, f.b)
    f.memory.bindSession('ui-switch', f.b, true)
    await assert.rejects(() => service.selectPatient({ session_id: 'ui-switch', patient_id: f.a }), /新建会话/)
  } finally { f.memory.close() }
})
