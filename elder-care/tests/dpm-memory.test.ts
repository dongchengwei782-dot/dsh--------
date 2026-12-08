import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryStore } from '../src/memory-store.ts'
import { captureMessage } from '../src/memory-hooks.ts'
import { apply as memoryTools } from '../src/memory-tools.ts'
import { apply as profileTool } from '../src/patient-profile.ts'
import { apply as answerTool } from '../src/present-answer.ts'

function dpmFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'care-dpm-'))
  const seeds = join(dir, 'patients')
  mkdirSync(seeds)
  writeFileSync(join(seeds, 'elder-a.json'), JSON.stringify({
    id: 'elder-a', displayName: '陈爷爷', age: 81, sex: '男',
    facts: [
      { id: 'f1', type: '疾病', content: '心房颤动、高血压', status: '已确认', source: '出院小结', recordedAt: '2026-09-01' },
      { id: 'f2', type: '用药', content: '阿司匹林肠溶片 100mg 每日一次', status: '已确认', source: '心内科药单', recordedAt: '2026-09-01' },
    ],
  }))
  writeFileSync(join(seeds, 'elder-b.json'), JSON.stringify({
    id: 'elder-b', displayName: '李奶奶', age: 76, sex: '女',
    facts: [
      { id: 'fb1', type: '过敏', content: '青霉素严重皮疹过敏', status: '已确认', source: '病历首页', recordedAt: '2026-09-01' },
    ],
  }))
  const store = new MemoryStore(join(dir, 'care-memory.sqlite'))
  store.seed(seeds)
  return {
    store,
    close: () => {
      store.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('DPM-Pack：索引与阅读严格解耦，跨会话实体图 PPR + 步进桥接召回两跳原文且严格守住预算', () => {
  const f = dpmFixture()
  try {
    // 会话 2：消化科医嘱（含无痛胃镜 + 停阿司匹林 + 先问心内科李主任）
    f.store.source('elder-a', {
      id: 's2:u1', sessionId: 's2', seq: 1, kind: 'user', recordedAt: '2026-10-15T10:00:00+08:00',
      quote: '今天去消化科看过了，王主任说做无痛胃镜前，阿司匹林得提前停5天，不过停之前必须先问心内科李主任同不同意。',
    })
    // 插入若干日常闲聊会话作为干扰项
    for (let i = 3; i <= 7; i++) {
      f.store.source('elder-a', {
        id: `s${i}:u1`, sessionId: `s${i}`, seq: 1, kind: 'user', recordedAt: `2026-10-${15 + i}T09:00:00+08:00`,
        quote: `今天天气不错，老爷子早上喝了一碗小米粥，在阳台晒太阳听了会儿京剧第${i}回。`,
      })
    }
    // 会话 8：确定检查排期（只提无痛胃镜和下周四，不提阿司匹林）
    f.store.source('elder-a', {
      id: 's8:u1', sessionId: 's8', seq: 1, kind: 'user', recordedAt: '2026-11-04T15:00:00+08:00',
      quote: '刚跟医院约上了，下周四上午九点带爸去做无痛胃镜，大姐请假陪他去。',
    })

    // 提问完全不出现“无痛胃镜”和“阿司匹林”，测试跨会话实体桥接能力
    const pack = f.store.packMemory('elder-a', '下周四带我爸去医院检查，提前几天要准备什么？药要停吗？', { budgetTokens: 250 })
    assert.equal(pack.verbatimTraceable, true)
    assert.ok(pack.tokens <= 250, `实际 token (${pack.tokens}) 应不超过 250`)
    assert.match(pack.context, /下周四上午九点带爸去做无痛胃镜/)
    assert.match(pack.context, /阿司匹林得提前停5天/)
    assert.match(pack.context, /先问心内科李主任/)
    assert.ok(pack.bridgedEntities.includes('无痛胃镜') || pack.bridgedEntities.includes('胃镜'))

    // 逐字节验证所有打包片段均来自真实来源原话子串，绝无索引层 claim 改写混入正文
    for (const span of pack.spans) {
      const origin = f.store.readSource('elder-a', span.sourceId) as any
      assert.ok((origin.quote as string).includes(span.verbatimText))
      assert.doesNotMatch(span.verbatimText, /指代:/)
    }
  } finally {
    f.close()
  }
})

test('DPM-Pack：向量正交残差与步进边际选证防止开放汇总题坍缩到重复症状', () => {
  const f = dpmFixture()
  try {
    const episodes = [
      { id: 'e1', sid: 'c1', date: '2026-10-08T08:00:00+08:00', text: '老爷子昨天早上起床猛一坐起来觉得头晕，缓了两分钟才好。' },
      { id: 'e2', sid: 'c2', date: '2026-10-14T08:00:00+08:00', text: '这两天刷牙的时候发现牙龈出血，吐出来的泡沫带血丝。' },
      { id: 'e3', sid: 'c3', date: '2026-10-21T08:00:00+08:00', text: '昨晚半夜右小腿抽筋疼醒了，给他热敷按揉了一会儿。' },
      { id: 'e4', sid: 'c4', date: '2026-10-29T08:00:00+08:00', text: '前天夜里起夜去卫生间地面有水滑了一下，左肘磕青了一块。' },
      // 连续三条重复提头晕，模拟近期高频重复噪声
      { id: 'e5', sid: 'c5', date: '2026-11-05T08:00:00+08:00', text: '今天早上起来还是说有点头晕，坐了一会儿。' },
      { id: 'e6', sid: 'c6', date: '2026-11-06T08:00:00+08:00', text: '上午跟邻居聊天又提到早上起床头晕那件事。' },
    ]
    for (const ep of episodes) {
      f.store.source('elder-a', { id: ep.id, sessionId: ep.sid, seq: 1, kind: 'user', recordedAt: ep.date, quote: ep.text })
    }
    const pack = f.store.packMemory('elder-a', '明天复诊帮我汇总一下这一个月他出现过哪些不舒服和异常症状？', { budgetTokens: 350 })
    assert.match(pack.context, /头晕/)
    assert.match(pack.context, /牙龈出血/)
    assert.match(pack.context, /小腿抽筋/)
    assert.match(pack.context, /滑了一下/)
    assert.ok(pack.tokens <= 350)
  } finally {
    f.close()
  }
})

test('DPM-Pack：区分 PLAN 与 FACT/UPDATE 微支架、自动生成 Timeline 跨度并护送同会话指代前文', () => {
  const f = dpmFixture()
  try {
    f.store.source('elder-a', {
      id: 't1', sessionId: 'med-adj', seq: 1, kind: 'user', recordedAt: '2026-10-10T09:00:00+08:00',
      quote: '社区医院昨天给他打了肺炎疫苗，观察半小时没反应。',
    })
    f.store.source('elder-a', {
      id: 't2', sessionId: 'med-adj', seq: 2, kind: 'user', recordedAt: '2026-10-25T09:00:00+08:00',
      quote: '本来打算下周带他去打流感疫苗，看天气冷还没打。',
    })
    f.store.source('elder-a', {
      id: 't3', sessionId: 'med-adj2', seq: 1, kind: 'user', recordedAt: '2026-10-05T09:00:00+08:00',
      quote: '心内科把托拉塞米片改成了每天早上半片5mg。',
    })
    f.store.source('elder-a', {
      id: 't4', sessionId: 'med-adj2', seq: 2, kind: 'user', recordedAt: '2026-10-05T09:05:00+08:00',
      quote: '这药改量之后夜尿确实少了一次，准备先观察两周。',
    })
    f.store.source('elder-a', {
      id: 't5', sessionId: 'med-adj3', seq: 1, kind: 'user', recordedAt: '2026-10-25T10:00:00+08:00',
      quote: '脚踝又有点肿，复诊医生把托拉塞米恢复为每天早上一片10mg。',
    })

    const vaxPack = f.store.packMemory('elder-a', '他今年打过哪些疫苗了？流感疫苗打了吗？', { budgetTokens: 300 })
    assert.match(vaxPack.context, /\[FACT.*\] 社区医院昨天给他打了肺炎疫苗/)
    assert.match(vaxPack.context, /\[PLAN.*\] 本来打算下周带他去打流感疫苗，看天气冷还没打/)

    const medPack = f.store.packMemory('elder-a', '托拉塞米剂量前后怎么调整的？相隔了多久？改量后夜尿怎么样？', { budgetTokens: 400 })
    assert.match(medPack.context, /\[Timeline: .*span=20d\]/)
    assert.match(medPack.context, /UPDATE/)
    assert.match(medPack.context, /半片5mg/)
    assert.match(medPack.context, /一片10mg/)
    assert.match(medPack.context, /夜尿确实少了一次/)
  } finally {
    f.close()
  }
})

test('DPM-Pack：严格患者隔离、排除已否认记录与助手转述，工具返回兼容现有协议', async () => {
  const f = dpmFixture()
  try {
    f.store.source('elder-a', { id: 'a:s1', sessionId: 'sa', seq: 1, kind: 'user', recordedAt: '2026-11-01T10:00:00+08:00', quote: '他喝纯牛奶会腹胀拉肚子，但是喝温酸奶和舒化奶完全没事。' })
    f.store.source('elder-a', { id: 'a:false', sessionId: 'sa', seq: 2, kind: 'user', recordedAt: '2026-11-02T10:00:00+08:00', quote: '听说他好像对海鲜过敏' })
    const cand = f.store.propose('elder-a', { type: '过敏', content: '海鲜过敏', sourceId: 'a:false', sourceQuote: '对海鲜过敏' })
    f.store.review('elder-a', cand.id, cand.version, 'reject')
    // 助手消息绝不进入指针索引与患者原文证据包
    f.store.source('elder-a', { id: 'a:assistant', sessionId: 'sa', seq: 3, kind: 'assistant', recordedAt: '2026-11-02T10:01:00+08:00', quote: '建议记录青霉素过敏与糖化血红蛋白 6.8%' })

    // elder-a 查询青霉素（仅存在于 elder-b 档案与被忽略的 assistant 消息中）
    const crossCheck = f.store.packMemory('elder-a', '他对青霉素过敏吗？海鲜过敏吗？', { budgetTokens: 300 })
    assert.doesNotMatch(crossCheck.context, /青霉素/)
    assert.doesNotMatch(crossCheck.context, /海鲜过敏/)

    // 工具层联调：search_patient_memory 与 read_patient_profile(query)
    f.store.bindSession('session-a', 'elder-a', true)
    const tools = new Map<string, any>()
    const ctx = { careMemory: { store: f.store }, tools: { register: (t: any) => tools.set(t.name, t) } } as any
    memoryTools(ctx)
    profileTool(ctx)
    const exec = { agent: { id: 'session-a' } } as any

    const memRes = JSON.parse(await tools.get('search_patient_memory').execute({ query: '平时补钙能不能喝牛奶或者酸奶？', budget_tokens: 250 }, exec))
    assert.ok(memRes.dpmPack)
    assert.equal(memRes.dpmPack.verbatimTraceable, true)
    assert.match(memRes.dpmPack.context, /纯牛奶会腹胀拉肚子/)
    assert.match(memRes.dpmPack.context, /温酸奶和舒化奶完全没事/)
    assert.ok(memRes.sources.some((s: any) => s.id === 'a:s1'))

    const profRes = await tools.get('read_patient_profile').execute({ query: '牛奶 酸奶' }, exec)
    assert.match(profRes, /温酸奶和舒化奶完全没事/)
    assert.doesNotMatch(profRes, /李奶奶/)
  } finally {
    f.close()
  }
})

test('DPM-Pack：纯提问句不污染指针库、排除当轮自回显，且连续新建会话保持同一老人不跳变', async () => {
  const f = dpmFixture()
  try {
    // 模拟用户在 elder-b（李奶奶）会话发消息后，后续新建会话默认延续 elder-b，不会跳回 elder-a
    f.store.bindSession('sess-1', 'elder-b')
    captureMessage({ store: f.store } as any, 'sess-1', {
      id: 'm1', source: { kind: 'user' },
      content: [{ type: 'text', text: '今天消化科王主任说做无痛胃镜之前，阿司匹林得提前停5天，但停药前必须先问心内科李主任同不同意。' }],
    }, Date.now(), 1, true)
    assert.equal(f.store.defaultPatient(), 'elder-b')
    assert.equal(f.store.patientForSession('sess-2-brand-new'), 'elder-b')

    // 纯提问句不应生成伪事实指针，且 excludeSourceIds 防止把当前提问回显进 dpmPack
    captureMessage({ store: f.store } as any, 'sess-2-brand-new', {
      id: 'q1', source: { kind: 'user' },
      content: [{ type: 'text', text: '他最近实际已经打完的疫苗有哪些？流感疫苗打了吗？' }],
    }, Date.now(), 1, true)
    assert.equal(f.store.dpm.pointersForSource('elder-b', 'sess-2-brand-new:q1').length, 0)

    const view = f.store.view('elder-b', '下周去做无痛胃镜，药能自己停吗？', undefined, 8, {
      budgetTokens: 300,
      excludeSourceIds: new Set(['sess-2-brand-new:q1']),
    })
    assert.match(view.dpmPack?.context ?? '', /阿司匹林得提前停5天/)
    assert.doesNotMatch(view.dpmPack?.context ?? '', /流感疫苗打了吗/)

    // 未来日期的已确认预约误传入 profile_facts 时不阻断答复提交
    const appt = f.store.addRecord('elder-b', { type: '就诊安排', content: '已预约下周四无痛胃镜', source: '家属录入', validFrom: '2099-12-03' })
    const tools = new Map<string, any>()
    answerTool({ careMemory: { store: f.store }, tools: { register: (t: any) => tools.set(t.name, t) }, logger: { warn() {} } } as any)
    let done = false
    await tools.get('present_care_answer').execute({
      mode: 'direct', level: 'info', headline: '胃镜准备', summary: '停药前请先问心内科李主任。',
      memory_revision: f.store.revision('elder-b'), profile_facts: [`${appt.id}@${appt.version}`],
    }, { callId: 'c1', agent: { id: 'sess-2-brand-new' }, concludeTurn: () => { done = true } })
    assert.equal(done, true)
  } finally {
    f.close()
  }
})
