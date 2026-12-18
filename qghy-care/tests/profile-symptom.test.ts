import { test } from 'node:test'
import assert from 'node:assert/strict'
import { QghyDatabase } from '../src/db.ts'
import { ProfileStore, extractInterestsAndHabits } from '../src/profile-store.ts'
import {
  SymptomStore,
  extractDateFromText,
  extractSymptomsFromText,
  extractAllergiesFromText,
  reconcileReportedHealth,
} from '../src/symptom-store.ts'

function fixture() {
  const qdb = new QghyDatabase(':memory:')
  const profiles = new ProfileStore(qdb)
  const symptoms = new SymptomStore(qdb, profiles)
  const a = profiles.createElder({
    name: '张爷爷',
    age: 76,
    gender: '男',
    liveAlone: true,
    hasChildren: true,
    workExperience: '退休中学教师',
    fixedInterests: ['京剧'],
    fixedHabits: ['早起散步'],
  })
  const b = profiles.createElder({ name: '李奶奶', age: 72, gender: '女' })
  return { qdb, profiles, symptoms, a, b }
}

test('老人档案 CRUD、乐观锁版本校验、会话隔离与第一人称兴趣/习惯自动抽取', () => {
  const f = fixture()
  try {
    assert.equal(f.profiles.listElders().length, 2)
    assert.equal(f.profiles.defaultElderId(), f.a.id)

    const updated = f.profiles.updateElder(f.a.id, { version: f.a.version, age: 77 })
    assert.equal(updated.age, 77)
    assert.throws(() => f.profiles.updateElder(f.a.id, { version: f.a.version, age: 78 }), /已被其他操作更新/)

    // 会话绑定锁定后不允许跨老人切换
    f.profiles.bindSession('sess-1', f.a.id, true)
    assert.throws(() => f.profiles.bindSession('sess-1', f.b.id, false), /已锁定原老人/)

    // 第一人称兴趣/习惯抽取，过滤否定与疑问句
    const extracted = extractInterestsAndHabits('我平时很喜欢听评书和养花，我每天早起打太极。我不喜欢跳舞，你觉得我喜欢什么？')
    assert.deepEqual(extracted.interests, ['听评书', '养花'])
    assert.deepEqual(extracted.habits, ['早起打太极'])

    const synced = f.profiles.syncInterestsAndHabitsFromText(f.a.id, '我特别喜欢书法和种菜，我经常饭后散步。')
    assert.deepEqual(synced.addedInterests, ['书法', '种菜'])
    assert.deepEqual(synced.addedHabits, ['饭后散步'])
    assert.ok(synced.profile.fixedInterests.includes('京剧'))
  } finally {
    f.qdb.close()
  }
})

test('症状与过敏识别、否定与第三人称过滤、好转核销及相对日期解析', () => {
  assert.deepEqual(extractSymptomsFromText('我今天有点头晕，还有点咳嗽'), ['头晕', '咳嗽'])
  assert.deepEqual(extractSymptomsFromText('我儿子昨天发烧了，我自己没有发烧，也不头晕'), [])
  assert.deepEqual(extractSymptomsFromText('我头晕好多了'), [])
  assert.deepEqual(extractAllergiesFromText('我对青霉素过敏，对花生不过敏'), ['青霉素过敏'])

  const rec = reconcileReportedHealth(['头晕', '咳嗽', '青霉素过敏'], '头晕好多了，今天又有点失眠')
  assert.deepEqual(rec.nextHealth, ['咳嗽', '青霉素过敏', '失眠'])
  assert.deepEqual(rec.reported, ['失眠'])
  assert.deepEqual(rec.recovered, ['头晕'])

  const refNow = new Date('2026-12-14T10:00:00+08:00')
  assert.equal(extractDateFromText('昨天开始咳嗽', refNow)?.date, '2026-12-13')
  assert.equal(extractDateFromText('3天前开始头晕', refNow)?.date, '2026-12-11')
  assert.equal(extractDateFromText('2026年12月5日复查', refNow)?.date, '2026-12-05')
})

test('症状时间线、幂等去重、手动行编辑以及 15 天统计与热力图按老人隔离', () => {
  const f = fixture()
  try {
    const day1 = new Date('2026-12-10T09:00:00+08:00')
    const day2 = new Date('2026-12-12T09:00:00+08:00')
    const day3 = new Date('2026-12-14T09:00:00+08:00')

    const r1 = f.symptoms.ingestDialogue(f.a.id, '昨天开始有点头晕和咳嗽', { now: day1, sourceMessageId: 's1:m1' })
    assert.deepEqual(r1.reported, ['头晕', '咳嗽'])
    // 同一条消息重放幂等
    const dup = f.symptoms.ingestDialogue(f.a.id, '昨天开始有点头晕和咳嗽', { now: day1, sourceMessageId: 's1:m1' })
    assert.deepEqual(dup.reported, [])

    const r2 = f.symptoms.ingestDialogue(f.a.id, '头晕已经好转了', { now: day2, sourceMessageId: 's1:m2' })
    assert.deepEqual(r2.recovered, ['头晕'])
    assert.deepEqual(f.symptoms.getUnrecoveredSymptoms(f.a.id), ['咳嗽'])
    assert.equal(f.symptoms.getUnrecoveredSymptoms(f.b.id).length, 0)

    const formatted = f.symptoms.formatHealthStatusWithTime(f.a.id)
    assert.ok(formatted.includes('咳嗽（2026-12-09 起）'))

    // 手动行编辑将咳嗽标为已好转，并新增腰痛
    const written = f.symptoms.applyEditableRows(f.a.id, [
      { symptom: '咳嗽', status: '已好转', eventDate: '2026-12-14', note: '已痊愈' },
      { symptom: '腰痛', status: '未好转', eventDate: '2026-12-13', note: '搬重物后' },
    ], day3)
    assert.equal(written, 2)
    assert.deepEqual(f.symptoms.getUnrecoveredSymptoms(f.a.id), ['腰痛'])

    const stats = f.symptoms.getHealthStats(f.a.id, day3, 15)
    assert.equal(stats.hasData, true)
    assert.equal(stats.heatmap.fullDates.length, 15)
    assert.equal(stats.heatmap.symptoms.length, stats.uniqueSymptoms)
    assert.equal(f.symptoms.getHealthStats(f.b.id, day3, 15).hasData, false)
  } finally {
    f.qdb.close()
  }
})
