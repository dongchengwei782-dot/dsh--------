import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QghyDatabase } from '../src/db.ts'
import { ProfileStore } from '../src/profile-store.ts'
import { SymptomStore } from '../src/symptom-store.ts'
import { EmotionStore } from '../src/emotion-store.ts'
import { TopicStore } from '../src/topic-store.ts'
import { ReminderStore, extractReminderFromText, isReminderIntent } from '../src/reminder-store.ts'
import { DialogueRecallStore, parseTemporalAnchor } from '../src/memory-recall.ts'
import { ReportService } from '../src/report-service.ts'
import { clearWeatherCache, getCityWeather } from '../src/weather-tool.ts'

test('中文自然语言提醒解析（单次/每日/每周、中文数字、半点/刻钟、过去句排除）', () => {
  // 2026-12-14 为星期一
  const base = new Date('2026-12-14T09:00:00+08:00')

  const r1 = extractReminderFromText('明天早上八点半提醒我吃降压药', base)
  assert.equal(r1?.time, '08:30')
  assert.equal(r1?.date, '2026-12-15')
  assert.equal(r1?.repeatType, 'none')
  assert.equal(r1?.content, '吃降压药')

  const r2 = extractReminderFromText('每天晚上9点一刻提醒我测血糖', base)
  assert.equal(r2?.time, '21:15')
  assert.equal(r2?.repeatType, 'daily')
  assert.equal(r2?.content, '测血糖')

  const r3 = extractReminderFromText('每周一、三、五下午3点提醒我做康复操', base)
  assert.equal(r3?.time, '15:00')
  assert.equal(r3?.repeatType, 'weekly')
  assert.deepEqual(r3?.weekdays, [0, 2, 4])
  assert.equal(r3?.content, '做康复操')

  // 过去已发生或取消句不应创建提醒
  assert.equal(extractReminderFromText('昨天早上8点吃了降压药', base), null)
  assert.equal(extractReminderFromText('取消明天早上8点的提醒', base), null)
  assert.equal(isReminderIntent('我之前设了哪些提醒'), true)
  assert.equal(extractReminderFromText('我之前设了哪些提醒', base), null)
})

test('提醒保留数量与分数，区分单次和每周，取消、查询和多个时间不自动创建', () => {
  const base = new Date('2026-12-14T09:00:00+08:00')
  const parse = (text: string) => extractReminderFromText(text, base)
  for (const content of ['带1.5升水', '带1/2升水', '准备1-2袋牛奶']) {
    const item = parse('明早八点提醒我，' + content)
    assert.equal(item?.content, content)
    assert.equal(item?.date, '2026-12-15')
  }
  assert.equal(parse('2026.12.16早上八点提醒我带伞')?.date, '2026-12-16')
  assert.equal(parse('明早8点提醒我散步，可以吗？')?.content, '散步')
  assert.equal(parse('周三八点提醒我体检')?.date, '2026-12-16')
  assert.equal(parse('周日8点提醒我买菜')?.date, '2026-12-20')
  assert.deepEqual(parse('每周一、三、五8点提醒我散步')?.weekdays, [0, 2, 4])
  for (const text of [
    '明早八点提醒我吃药的提醒取消了', '不要提醒我明天八点吃药', '明天8点有提醒吗？',
    '明天8点提醒我散步，九点提醒我买菜', '今天早上八点提醒我复诊', '每周早上八点提醒我散步',
  ]) assert.equal(parse(text), null, text)
  assert.equal(parseTemporalAnchor('大前天说了什么', '2026-12-14').targetDate, '2026-12-11')
})

test('数据库重开后补发错过的单次及当天重复提醒，已确认的不重发，已删会话保持失效', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qghy-reminders-'))
  const path = join(dir, 'test.sqlite')
  let db = new QghyDatabase(path)
  try {
    const profiles = new ProfileStore(db)
    const old = profiles.createElder({ name: '甲' })
    profiles.bindSession('old-session', old.id, true)
    profiles.deleteElder(old.id)
    const elder = profiles.createElder({ name: '乙' })
    const reminders = new ReminderStore(db, profiles)
    const created = new Date('2026-12-14T09:10:00+08:00')
    const single = reminders.addReminder(elder.id, { time: '08:00', content: '带伞' }, created)
    assert.equal(single.date, '2026-12-15')
    assert.throws(() => reminders.addReminder(elder.id, { time: '08:00', date: '2026-12-14', content: '买菜' }, created), /已过/)
    assert.throws(() => reminders.addReminder(elder.id, { time: '08:00', repeatType: 'weekly', content: '买菜' }, created), /至少/)
    reminders.addReminder(elder.id, { time: '08:00', repeatType: 'daily', content: '散步' }, created)
    reminders.addReminder(elder.id, { time: '08:00', repeatType: 'weekly', weekdays: [2], content: '买菜' }, created)
    assert.equal(reminders.runDue(created), 0)
    db.close()
    db = new QghyDatabase(path)
    const reopened = new ProfileStore(db)
    assert.equal(reopened.elderForSession('old-session'), null)
    const second = new ReminderStore(db, reopened)
    const wed = new Date('2026-12-16T10:35:00+08:00')
    assert.equal(second.runDue(wed), 3)
    const pending = second.pollPending(elder.id, false, wed)
    assert.deepEqual(pending.map(p => p.scheduledDate).sort(), ['2026-12-15', '2026-12-16', '2026-12-16'])
    second.acknowledge(elder.id, pending.map(p => p.id), wed)
    db.close()
    db = new QghyDatabase(path)
    const third = new ReminderStore(db, new ProfileStore(db))
    assert.equal(third.runDue(new Date('2026-12-16T23:59:00+08:00')), 0)
    assert.deepEqual(third.pollPending(elder.id, false), [])
    assert.equal(third.runDue(new Date('2026-12-17T08:01:00+08:00')), 1)
  } finally {
    db.close()
    unlinkSync(path)
    rmdirSync(dir)
  }
})

test('定时提醒调度触发、幂等防重、单次自动清理与待推送队列消费', () => {
  const qdb = new QghyDatabase(':memory:')
  const profiles = new ProfileStore(qdb)
  const reminders = new ReminderStore(qdb, profiles)
  try {
    const elder = profiles.createElder({ name: '陈爷爷', age: 78 })
    const createdAt = new Date('2026-12-13T12:00:00+08:00')
    reminders.addReminder(elder.id, { time: '08:30', content: '吃早药', repeatType: 'daily' }, createdAt)
    reminders.addReminder(elder.id, { time: '08:30', content: '去社区体检', repeatType: 'none', date: '2026-12-14' }, createdAt)
    reminders.addReminder(elder.id, { time: '08:30', content: '周三复诊', repeatType: 'weekly', weekdays: [2] }, createdAt)

    const monday0830 = new Date('2026-12-14T08:30:12+08:00')
    assert.equal(reminders.runDue(monday0830), 2) // 每日 + 今日单次；周三未到
    // 同一分钟再次调度必须幂等为 0
    assert.equal(reminders.runDue(monday0830), 0)

    // 单次提醒触发后已被移除，剩余每日 + 周三共 2 条
    assert.equal(reminders.listReminders(elder.id).length, 2)

    const polled = reminders.pollPending(elder.id, true, monday0830)
    assert.equal(polled.length, 2)
    // 消费后队列为空
    assert.equal(reminders.pollPending(elder.id, true, monday0830).length, 0)
  } finally {
    qdb.close()
  }
})

test('跨会话原话回忆、老人概览与近 7 天周报聚合', () => {
  const qdb = new QghyDatabase(':memory:')
  const profiles = new ProfileStore(qdb)
  const symptoms = new SymptomStore(qdb, profiles)
  const emotions = new EmotionStore(qdb, profiles)
  const topics = new TopicStore(qdb, profiles)
  const reminders = new ReminderStore(qdb, profiles)
  const recall = new DialogueRecallStore(qdb, profiles)
  const reports = new ReportService({ qdb, profiles, symptoms, emotions, topics, reminders, recall })

  try {
    const elder = profiles.createElder({ name: '周奶奶', age: 75, gender: '女', liveAlone: false, hasChildren: true })
    const dayYesterday = new Date('2026-12-13T10:00:00+08:00')
    const dayToday = new Date('2026-12-14T11:00:00+08:00')

    recall.recordMessage(elder.id, {
      id: 's1:u1', sessionId: 's1', seq: 1, role: 'user',
      content: '昨天去公园散步，碰见老同事聊了半天很开心', recordedAt: '2026-12-13 10:00:00',
    })
    emotions.recordUtterance(elder.id, '碰见老同事很开心', { now: dayYesterday, sessionId: 's1', sourceMessageId: 's1:u1' })
    emotions.recordUtterance(elder.id, '今天孙女来看我了，高兴极了', { now: dayToday, sessionId: 's2', sourceMessageId: 's2:u1' })
    symptoms.ingestDialogue(elder.id, '昨天有点咳嗽', { now: dayYesterday, sessionId: 's1', sourceMessageId: 's1:u2' })
    symptoms.ingestDialogue(elder.id, '咳嗽已经好多了', { now: dayToday, sessionId: 's2', sourceMessageId: 's2:u2' })

    // 时间锚点回忆
    assert.equal(parseTemporalAnchor('我昨天说了什么？', '2026-12-14').targetDate, '2026-12-13')
    const rec = recall.recall(elder.id, '我昨天去公园见了谁', { excludeSessionId: 's2', now: dayToday })
    assert.equal(rec.hits.length, 1)
    assert.ok(rec.contextPrompt.includes('老同事'))

    // 周报与概览
    const weekly = reports.getWeeklyReport(elder.id, dayToday)
    assert.equal(weekly.hasData, true)
    assert.ok(weekly.moodSummary.includes('开心或放松'))
    assert.ok(weekly.healthSummary.includes('好转'))
    assert.equal(weekly.chatDetails.length, 1)

    const overview = reports.getOverview(elder.id, dayToday)
    assert.equal(overview.latestEmotion, '快乐')
    assert.equal(overview.dynamicHealthSummary, '暂无异常记录')

    // 对话摘要缓存
    const digestInfo = reports.getRecentConversationDigest(elder.id)
    assert.equal(digestInfo.hasData, true)
    assert.equal(digestInfo.cachedSummary, null)
    reports.saveConversationSummary(elder.id, digestInfo.digest, '老人近期去公园散步并与老同事聊天，状态愉快。', dayToday)
    assert.ok(reports.getRecentConversationDigest(elder.id).cachedSummary?.includes('公园'))
  } finally {
    qdb.close()
  }
})

test('城市天气工具支持主备双源回退与 15 分钟缓存', async () => {
  clearWeatherCache()
  const now = new Date('2026-12-14T10:00:00+08:00')
  let calls = 0
  const mockFetcher = async (url: string) => {
    calls += 1
    if (url.includes('itboy')) {
      return {
        status: 200,
        cityInfo: { city: '北京市' },
        data: {
          wendu: '6', shidu: '35%', quality: '良', ganmao: '早晚偏凉注意保暖',
          forecast: [
            { ymd: '2026-12-14', type: '晴', high: '高温 9℃', low: '低温 -2℃', fx: '北风', fl: '2级', notice: '阳光不错' },
          ],
        },
      }
    }
    throw new Error('unexpected url')
  }

  const first = await getCityWeather('北京市', { fetcher: mockFetcher, now })
  assert.equal(first.source, 'itboy')
  assert.equal(first.current.temperatureC, 6)
  assert.equal(calls, 1)

  // 缓存命中不重复发请求
  const second = await getCityWeather('北京', { fetcher: mockFetcher, now: new Date('2026-12-14T10:05:00+08:00') })
  assert.equal(second.city, '北京市')
  assert.equal(calls, 1)

  // 主源失败自动回退 Open-Meteo
  clearWeatherCache()
  const fallbackFetcher = async (url: string) => {
    if (url.includes('itboy')) throw new Error('itboy down')
    if (url.includes('geocoding')) return { results: [{ name: '杭州', latitude: 30.27, longitude: 120.15 }] }
    return {
      current: { temperature_2m: 12, relative_humidity_2m: 60, weather_code: 2 },
      daily: { time: ['2026-12-14'], weather_code: [2], temperature_2m_max: [15], temperature_2m_min: [7] },
    }
  }
  const hz = await getCityWeather('杭州', { fetcher: fallbackFetcher, now })
  assert.equal(hz.source, 'open-meteo')
  assert.equal(hz.current.condition, '多云')
})
