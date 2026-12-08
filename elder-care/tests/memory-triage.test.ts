import { test } from 'node:test'
import assert from 'node:assert/strict'
import { MemoryStore, today, usable } from '../src/memory-store.ts'
import { CareStore } from '../src/care-store.ts'
import { apply as memoryTools } from '../src/memory-tools.ts'
import { apply as answerTool } from '../src/present-answer.ts'

const shiftDays = (n: number) => {
  const d = new Date(`${today()}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + n)
  return d.toISOString().slice(0, 10)
}

function setup() {
  const store = new MemoryStore(':memory:')
  const care = new CareStore(store)
  const patient = store.createPatient({ displayName: '李老', sex: '男', age: 78 }).id
  store.bindSession('s1', patient, true)
  const tools = new Map<string, any>()
  const ctx = {
    careMemory: { store, care },
    tools: { register: (t: any) => tools.set(t.name, t) },
    logger: { warn() {} },
  } as any
  memoryTools(ctx)
  answerTool(ctx)
  return { store, care, patient, tools }
}

test('第 1 层（日常起居流水）：喝小米粥、晒太阳自动记入今日照护记录，不污染长期档案、不产生待确认', async () => {
  const { store, care, patient, tools } = setup()
  try {
    const quote = '今天降温了，早上给他喝了半碗小米粥，在阳台晒了会儿太阳。'
    store.source(patient, { id: 's1:m1', sessionId: 's1', quote, kind: 'user', recordedAt: new Date().toISOString() })
    const exec = { callId: 'c1', agent: { id: 's1' }, concludeTurn() {} } as any

    const r1 = JSON.parse(await tools.get('propose_patient_memory').execute({
      type: '饮食', content: '早上喝了半碗小米粥', source_id: 's1:m1', source_quote: '早上给他喝了半碗小米粥',
    }, exec))
    const r2 = JSON.parse(await tools.get('propose_patient_memory').execute({
      type: '日常照护记录', content: '上午在阳台晒太阳', source_id: 's1:m1', source_quote: '在阳台晒了会儿太阳',
    }, exec))

    assert.equal(r1.disposition, 'daily_log')
    assert.equal(r2.disposition, 'daily_log')
    // 长期档案保持为 0 条，待确认也为 0 条
    assert.equal(store.facts(patient).length, 0)
    assert.equal(store.profile(patient).pending.length, 0)

    // 自动出现在今日照护记录中（饮食 + 活动），且同一轮 present_care_answer 重复提交幂等不翻倍
    await tools.get('present_care_answer').execute({
      mode: 'direct', level: 'info', headline: '已记入今日照护记录', summary: '已记下早餐和晒太阳。',
      memory_revision: r2.memory_revision,
      new_facts: [
        { type: '饮食', content: '早上喝了半碗小米粥', source_quote: '早上给他喝了半碗小米粥' },
        { type: '日常照护记录', content: '上午在阳台晒太阳', source_quote: '在阳台晒了会儿太阳' },
      ],
    }, exec)

    const todayCare = care.read(patient)
    assert.equal(todayCare.observations.length, 2)
    assert.deepEqual(todayCare.observations.map((o: any) => o.category).sort(), ['活动', '饮食'].sort())
    assert.equal(store.facts(patient).length, 0)
  } finally {
    store.close()
  }
})

test('第 2 层（明确稳定情况与检查预约）：牛奶耐受、疫苗、胃镜预约直接自动入档生效，预约同步日历且无需人工点确认', async () => {
  const { store, care, patient, tools } = setup()
  try {
    const apptDate = shiftDays(7)
    const quote = '刚跟医院约好了，下周四上午九点带爸去做无痛胃镜，大姐请假陪他去。顺便记一下他喝普通纯牛奶会拉肚子，但喝温舒化奶和酸奶没事。上个月10号已经把肺炎疫苗打完了。'
    store.source(patient, { id: 's1:m2', sessionId: 's1', quote, kind: 'user', recordedAt: new Date().toISOString() })
    const exec = { callId: 'c2', agent: { id: 's1' }, concludeTurn() {} } as any

    const apptRes = JSON.parse(await tools.get('propose_patient_memory').execute({
      type: '检查预约', content: `${apptDate} 上午 09:00 无痛胃镜检查，大姐陪同`,
      source_id: 's1:m2', source_quote: '刚跟医院约好了，下周四上午九点带爸去做无痛胃镜，大姐请假陪他去。', valid_from: apptDate,
    }, exec))
    const milkRes = JSON.parse(await tools.get('propose_patient_memory').execute({
      type: '饮食耐受', content: '喝普通纯牛奶会拉肚子，喝温舒化奶和酸奶无不适',
      source_id: 's1:m2', source_quote: '他喝普通纯牛奶会拉肚子，但喝温舒化奶和酸奶没事',
    }, exec))
    const vacRes = JSON.parse(await tools.get('propose_patient_memory').execute({
      type: '预防接种', content: '已完成肺炎疫苗接种',
      source_id: 's1:m2', source_quote: '上个月10号已经把肺炎疫苗打完了',
    }, exec))

    assert.equal(apptRes.disposition, 'auto_profile')
    assert.equal(milkRes.disposition, 'auto_profile')
    assert.equal(vacRes.disposition, 'auto_profile')
    assert.equal(store.profile(patient).pending.length, 0)

    const facts = store.facts(patient)
    assert.equal(facts.length, 3)
    assert.ok(facts.every(f => f.status === '用户确认' && usable(f)))
    // 预约一旦过期自动转为历史记录
    assert.equal(store.facts(patient, shiftDays(8)).find(f => f.type === '检查预约')?.temporal, '历史记录')

    // 预约已自动同步到照护日历 09:00
    const calendar = care.read(patient, apptDate)
    assert.equal(calendar.appointments.length, 1)
    assert.equal(calendar.appointments[0].time, '09:00')

    // 自动入档的记录随时支持一键撤回
    store.review(patient, milkRes.id, milkRes.version, 'retract')
    assert.equal(store.facts(patient).find(f => f.id === milkRes.id)?.status, '已撤回')
  } finally {
    store.close()
  }
})

test('第 3 层（高风险医疗、症状、不确定口吻与冲突覆盖）：严格保留待确认人工把关', async () => {
  const { store, patient, tools } = setup()
  try {
    const quote = '今天消化科王主任说做无痛胃镜之前，阿司匹林得提前停5天。他好像对青霉素过敏，今天有点头晕。'
    store.source(patient, { id: 's1:m3', sessionId: 's1', quote, kind: 'user', recordedAt: new Date().toISOString() })
    const exec = { callId: 'c3', agent: { id: 's1' }, concludeTurn() {} } as any

    const med = JSON.parse(await tools.get('propose_patient_memory').execute({
      type: '用药', content: '胃镜前阿司匹林需提前停5天（须先问心内科）',
      source_id: 's1:m3', source_quote: '做无痛胃镜之前，阿司匹林得提前停5天',
    }, exec))
    const allergy = JSON.parse(await tools.get('propose_patient_memory').execute({
      type: '过敏', content: '疑似青霉素过敏',
      source_id: 's1:m3', source_quote: '他好像对青霉素过敏',
    }, exec))
    const sym = JSON.parse(await tools.get('propose_patient_memory').execute({
      type: '症状', content: '头晕',
      source_id: 's1:m3', source_quote: '今天有点头晕',
    }, exec))

    assert.equal(med.disposition, 'pending_review')
    assert.equal(allergy.disposition, 'pending_review')
    assert.equal(sym.disposition, 'pending_review')
    assert.equal(store.profile(patient).pending.length, 3)
  } finally {
    store.close()
  }
})
