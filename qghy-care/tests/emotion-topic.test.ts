import { test } from 'node:test'
import assert from 'node:assert/strict'
import { QghyDatabase } from '../src/db.ts'
import { ProfileStore } from '../src/profile-store.ts'
import {
  EmotionStore,
  inferTextEmotion,
  classifyMoodGroup,
  summarizeEmotionEvent,
  extractEmotionalNeeds,
} from '../src/emotion-store.ts'
import { TopicStore, extractTopicCandidates, shouldForceTopic, shouldOfferTopic } from '../src/topic-store.ts'

test('情绪标签、心情分组、事件摘录（过滤假设句）与 10 类情感需求抽取', () => {
  assert.equal(inferTextEmotion('今天孙子来看我，真开心'), '快乐')
  assert.equal(classifyMoodGroup('快乐'), '开心或放松')
  assert.equal(inferTextEmotion('一个人待着好孤独好难过'), '悲伤')
  assert.equal(classifyMoodGroup('悲伤'), '低落或不安')

  const ev1 = summarizeEmotionEvent('因为儿子今天来看我，所以我心里特别开心')
  assert.equal(ev1?.kind, 'stated')
  const ev2 = summarizeEmotionEvent('如果下雨了我可能会难过')
  assert.equal(ev2, null)
  const ev3 = summarizeEmotionEvent('女儿刚才给我打了电话')
  assert.equal(ev3?.kind, 'related')

  const needs = extractEmotionalNeeds('我一个人好孤单，心里难受，想找人说说，血压也有点高')
  assert.ok(needs.includes('陪伴'))
  assert.ok(needs.includes('安慰'))
  assert.ok(needs.includes('倾诉'))
  assert.ok(needs.includes('关心健康'))
})

test('每日情绪趋势（超 2 小时分段与情绪转折标记）与近 15 天情感需求统计', () => {
  const qdb = new QghyDatabase(':memory:')
  const profiles = new ProfileStore(qdb)
  const emotions = new EmotionStore(qdb, profiles)
  try {
    const elder = profiles.createElder({ name: '王奶奶', age: 80, gender: '女' })
    const t1 = new Date('2026-12-14T08:00:00+08:00')
    const t2 = new Date('2026-12-14T08:30:00+08:00')
    const t3 = new Date('2026-12-14T12:00:00+08:00') // 间隔 3.5 小时 -> 新 segment

    emotions.recordUtterance(elder.id, '今天早上心里有点难过，好孤单', { now: t1, sourceMessageId: 's:1' })
    // 幂等校验
    const dup = emotions.recordUtterance(elder.id, '今天早上心里有点难过，好孤单', { now: t1, sourceMessageId: 's:1' })
    assert.equal(dup.deduplicated, true)

    emotions.recordUtterance(elder.id, '女儿给我打了电话，现在真开心', { now: t2, sourceMessageId: 's:2' })
    emotions.recordUtterance(elder.id, '中午吃了面条，觉得很平静', { now: t3, sourceMessageId: 's:3' })

    const daily = emotions.getDailyMoodPayload(elder.id)
    assert.equal(daily.days.length, 1)
    assert.equal(daily.days[0].points.length, 3)
    assert.equal(daily.days[0].points[0].segment, 0)
    assert.equal(daily.days[0].points[1].segment, 0)
    assert.equal(daily.days[0].points[2].segment, 1)
    assert.equal(daily.days[0].changes.length, 2)
    assert.equal(daily.days[0].changes[0].fromEmotion, '悲伤')
    assert.equal(daily.days[0].changes[0].toEmotion, '快乐')

    const needAnalytics = emotions.getEmotionalNeedsAnalytics(elder.id, t3, 15)
    assert.ok(needAnalytics.total >= 2)
    assert.ok(needAnalytics.stats.some(s => s.needType === '陪伴'))

    const sentences = emotions.getEmotionSentences(elder.id, '快乐')
    assert.equal(sentences.records.length, 1)
  } finally {
    qdb.close()
  }
})

test('个人话题库自动学习、冷却期推荐、场景屏蔽与主动对话上下文', () => {
  const qdb = new QghyDatabase(':memory:')
  const profiles = new ProfileStore(qdb)
  const topics = new TopicStore(qdb, profiles)
  try {
    const elder = profiles.createElder({
      name: '赵爷爷',
      age: 74,
      fixedInterests: ['京剧', '下象棋'],
      emotionalNeeds: ['陪伴'],
    })

    const cands = extractTopicCandidates('我特别喜欢听京剧，我孙子放假回来了，我年轻时候在工厂修火车')
    assert.ok(cands.some(c => c.interestTags.includes('戏曲')))
    assert.ok(cands.some(c => c.categoryId === 'nostalgia'))

    topics.learnFromMessages(elder.id, [
      { role: 'user', content: '我特别喜欢听京剧，我年轻时候在工厂修火车' },
    ])
    topics.syncFromProfile(elder.id)
    assert.ok(topics.listTopics(elder.id).length >= 3)

    // 场景门控：无聊强制推，健康/提醒场景严格屏蔽
    assert.equal(shouldForceTopic('好无聊啊，给我讲点啥'), true)
    assert.equal(shouldForceTopic('好无聊，但是我现在头晕吃药', { isHealth: true }), false)
    assert.equal(shouldOfferTopic({ userText: '明天8点提醒我吃药', isReminder: true }), false)

    const now = new Date('2026-12-14T10:00:00+08:00')
    const turn1 = topics.prepareTopicTurn(elder.id, { userText: '好无聊，聊点啥', emotionalNeeds: ['陪伴'], now })
    assert.equal(turn1.stage, 'forced')
    assert.ok(turn1.choice)

    // 标记使用后进入 7 天冷却期，非强制推荐不会重复推该话题
    topics.markTopicUsed(elder.id, turn1.choice!.id, now)
    const nextDay = new Date('2026-12-15T10:00:00+08:00')
    const recs = topics.recommendTopics(elder.id, { topK: 5, respectCooldown: true, now: nextDay })
    assert.ok(!recs.some(r => r.topic.id === turn1.choice!.id))

    const proactive = topics.getProactiveContext(elder.id, nextDay)
    assert.ok(proactive.hobbies.includes('京剧'))
    assert.ok(proactive.topicPool.length > 0)
  } finally {
    qdb.close()
  }
})
