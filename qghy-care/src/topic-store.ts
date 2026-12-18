// 个人话题库：5 大分类自动学习、CRUD、冷却期（7 天）与需求/兴趣加权推荐、场景过滤与使用追踪。
import { createHash } from 'node:crypto'
import { QghyDatabase, beijingDateTime, parseLocalDateTimeMs, splitTagList } from './db.ts'
import { ProfileStore, rejectsPersonalPreference } from './profile-store.ts'

export const TOPIC_CATEGORIES = {
  nostalgia: '怀旧',
  news: '新闻',
  daily: '日常',
  relax: '轻松',
  practical: '实用',
} as const

export type TopicCategoryId = keyof typeof TOPIC_CATEGORIES

const NEED_WEIGHT: Record<string, number> = {
  安慰: 6, 安全感: 6, 理解共情: 5, 陪伴: 5, 倾诉: 4.5,
  尊重认可: 4.5, 娱乐: 3.5, 鼓励: 3, 建议指导: 3, 关心健康: 1,
}

const QUESTION_RE = /[？?]|什么|啥|哪些|哪个|怎么|如何|为何|为什么|咋样|是不是|是否|吗(?:$|[。！!，,])/
const ACTIVITY_RE = /京剧|越剧|豫剧|黄梅戏|戏曲|唱戏|相声|评书|小品|电影|电视(?:剧|节目)|老歌|歌曲|音乐|唱歌|跳舞|散步|公园|太极|钓鱼|养花|种花|种菜|下棋|象棋|书法|画画|读书|看书|跑步|游泳|棋牌|球赛|新闻|旅行|烹饪|摄影|编织|做饭|手工/
const NOSTALGIA_PART = '(?:小时候|年轻时候|年轻时|年轻那会儿|那会儿|以前|从前|过去|当年)'
const FAMILY_PART = '(?:孙子|孙女|外孙女|外孙|儿子|女儿|老伴|丈夫|妻子|妈妈|爸爸|父亲|母亲|姐姐|妹妹|哥哥|弟弟|孩子|家里人)'
const FAMILY_EVENT_RE = /放假回来|回来|回家|来看|来家|打电话|打了电话|视频|发(?:了|来)|陪|读书|上学|上班|工作|毕业|结婚|搬家|退休|到家|带来|过来|住了|来住|考试|生了/
const FIRST_PREF_RE = /^(?:(?:唉|哎|其实|说起来|平时)[，,、\s]*)?我(?:自己|个人|本人)?(?:现在|平时|一直|向来|最|特别|真|挺|很|就|还是|比较|尤其|蛮|还|也|更)*(?:喜欢|爱好|的兴趣是|的爱好是|爱)\s*[：:]?\s*(.+)$/
const PRAISE_RE = /真(?:好|棒|过瘾|好听|有意思)|特别(?:好|过瘾|有意思)|挺(?:好|棒|有意思)|好听|过瘾|精彩|有意思|合我胃口/
const OTHER_SUBJECT_RE = /^(?:我?听说|据说|有人说|他说|她说|他|她|别人|朋友说|邻居说|同事说|我(?:的)?(?:孙子|孙女|儿子|女儿|老伴|朋友|同事|邻居))/
const STOP_RE = /不聊了|不说了|先不聊|先这样|先歇|歇会儿|累了|睡了|睡觉|休息|再见|拜拜|晚安|去忙|算了/
const URGENT_RE = /救命|求救|打120|拨120|急救|紧急救助|喘不上气|喘不过气|呼吸困难|昏倒|晕倒|摔倒|自杀|想死|活不下去|不想活/
const HEALTH_BLOCK_RE = /看病|吃药|服药|头晕|头痛|胸痛|发烧|血压|血糖|过敏|失眠|挂号|复诊|复查|打针|症状|诊断|身体不舒服/
const TOOL_BLOCK_RE = /天气|气温|下雨吗|啥时候下雨|降温|几点|星期几|调.{0,4}音量|时间查询/
const FORCE_PHRASES = [
  '无聊', '闷', '不知道聊什么', '不知道聊啥', '聊点啥', '聊点什么', '找点话题', '换个话题',
  '陪我聊点', '记得我喜欢什么话题', '我喜欢聊什么', '我喜欢什么话题', '记得我喜欢聊',
  '记得我爱聊', '你知道我喜欢', '随便聊', '说点啥', '说点什么', '你说点', '你讲点', '给我讲讲',
]
const SHORT_UTTERANCES = new Set([
  '嗯', '嗯嗯', '嗯呢', '啊', '哦', '哦哦', '好', '好的', '好吧', '行', '行吧', '可以',
  '随便', '随便吧', '不知道', '没啥', '没啥事', '一般', '还行', '还行吧', '嗯还行', '嗯还行吧', '差不多',
])

export interface PersonalTopic {
  id: string
  elderId: string
  title: string
  starter: string
  categoryId: TopicCategoryId
  categoryLabel: string
  needTags: string[]
  interestTags: string[]
  count: number
  cooldownDays: number
  source: string
  lastSeen: string
  lastUsedAt: string | null
  createdAt: string
}

function normKey(text: string): string {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
}

function cleanValue(text: string, limit = 26): string {
  let v = String(text || '').trim().replace(/^(?:一些|一点|点儿|去|聊聊|看看|听听)\s*/, '')
  v = v.replace(/(?:的话题|这件事|罢了|吧|呀|啊|呢|嘛)$/, '').replace(/^[ ，、,。！？!?；;]+|[ ，、,。！？!?；;]+$/g, '')
  return v.length >= 2 && v.length <= limit && !rejectsPersonalPreference(v) ? v : ''
}

function mainTag(value: string): string {
  let normalized = normKey(value).replace(/^(?:你喜欢|您喜欢|我喜欢|喜欢|听|看|聊)+/, '')
  if (['京剧', '老京剧', '老戏曲', '戏曲'].includes(normalized)) return '戏曲'
  const fam = normalized.match(new RegExp(`^${FAMILY_PART}`))
  return fam ? fam[0] : normalized
}

export function inferTopicCategory(text: string): TopicCategoryId {
  const s = String(text || '')
  if (new RegExp(NOSTALGIA_PART).test(s) || ['老家', '家乡', '老照片', '老电影', '老歌', '老物件'].some(w => s.includes(w))) {
    return 'nostalgia'
  }
  if (/新闻|时事|热点|政策/.test(s)) return 'news'
  if (ACTIVITY_RE.test(s)) return 'relax'
  if (/买菜|缴费|做饭/.test(s)) return 'practical'
  return 'daily'
}

function buildStarter(title: string, kind: 'interest' | 'family' | 'nostalgia', tags: string[]): string {
  if (kind === 'family') return `想起您提过${tags[0]}，近来怎么样？`
  if (kind === 'nostalgia') return `想起您提过${title}的往事，要不要聊聊那会儿最难忘的一件事？`
  if (title.startsWith('听')) return `想起您平时爱${title}，最近有没有哪段特别过瘾的？`
  return `想起您挺喜欢${title}的，最近有没有哪次让您印象特别深？`
}

export interface TopicCandidate {
  title: string
  starter: string
  categoryId: TopicCategoryId
  needTags: string[]
  interestTags: string[]
}

function makeCandidate(rawTitle: string, kind: 'interest' | 'family' | 'nostalgia'): TopicCandidate | null {
  const title = cleanValue(rawTitle, 32)
  if (!title) return null
  const fam = kind === 'family' ? title.match(new RegExp(`^${FAMILY_PART}`)) : null
  const act = title.match(ACTIVITY_RE)
  const main = fam ? fam[0] : (act && kind !== 'nostalgia' ? act[0] : title)
  const tags = ['京剧', '豫剧', '越剧', '黄梅戏'].includes(main) ? [main, '戏曲'] : [main]
  return {
    title,
    starter: buildStarter(title, kind, tags),
    categoryId: kind === 'nostalgia' ? 'nostalgia' : inferTopicCategory(title),
    needTags: kind === 'interest' ? ['陪伴', '娱乐'] : ['陪伴', '倾诉'],
    interestTags: tags,
  }
}

export function extractTopicCandidates(text: string): TopicCandidate[] {
  const map = new Map<string, TopicCandidate>()
  const sentences = String(text || '').match(/[^。！？!?；;\n]+[。！？!?；;]?/g) ?? []
  const familyRe = new RegExp(`^(?:我(?:的)?|我家|我们家|咱家|家里)(${FAMILY_PART})(.+)$`)
  const nostalgiaRe = new RegExp(`^(?:我(${NOSTALGIA_PART})|(${NOSTALGIA_PART})我?)(.+)$`)

  for (const sentence of sentences) {
    if (QUESTION_RE.test(sentence)) continue
    for (const rawClause of sentence.split(/[，,。！!；;]/)) {
      const clause = rawClause.trim()
      if (!clause || rejectsPersonalPreference(clause)) continue
      let kind: 'interest' | 'family' | 'nostalgia' = 'interest'
      let title = ''
      const pref = clause.match(FIRST_PREF_RE)
      const fam = clause.match(familyRe)
      const nost = clause.match(nostalgiaRe)
      if (pref) {
        title = pref[1]
      } else if (fam) {
        const ev = fam[2].match(FAMILY_EVENT_RE)
        if (ev) {
          kind = 'family'
          title = fam[1] + (ev[0] === '放假回来' ? ev[0] : fam[2].slice(0, 18))
        }
      } else if (nost && !OTHER_SUBJECT_RE.test(nost[3])) {
        kind = 'nostalgia'
        const prefix = nost[1] || nost[2] || ''
        title = prefix.includes('年轻') ? `年轻时${nost[3]}` : `${prefix}${nost[3]}`
      } else if (!OTHER_SUBJECT_RE.test(clause) && PRAISE_RE.test(clause)) {
        const act = clause.match(ACTIVITY_RE)
        if (act) {
          const listenable = ['京剧', '戏曲', '越剧', '豫剧', '黄梅戏', '相声', '老歌', '音乐'].includes(act[0])
          title = `${listenable ? '听' : ''}${act[0]}`
        }
      }
      if (!title) continue
      const candidate = makeCandidate(title, kind)
      if (candidate) {
        const key = mainTag(candidate.interestTags[0] || candidate.title)
        if (!map.has(key)) map.set(key, candidate)
      }
    }
  }
  return Array.from(map.values())
}

function topicBlocked(text: string, isHealth: boolean, isReminder: boolean): boolean {
  return isHealth || isReminder || STOP_RE.test(text) || URGENT_RE.test(text)
    || HEALTH_BLOCK_RE.test(text) || TOOL_BLOCK_RE.test(text)
}

export function shouldForceTopic(userText: string, opts: { isHealth?: boolean; isReminder?: boolean } = {}): boolean {
  const s = String(userText || '').trim()
  if (!s || topicBlocked(s, Boolean(opts.isHealth), Boolean(opts.isReminder))) return false
  return FORCE_PHRASES.some(p => s.includes(p))
}

export function shouldOfferTopic(opts: {
  userText: string
  emotionalNeeds?: string[]
  isHealth?: boolean
  isReminder?: boolean
}): boolean {
  const s = String(opts.userText || '').trim()
  if (!s || topicBlocked(s, Boolean(opts.isHealth), Boolean(opts.isReminder))) return false
  if (shouldForceTopic(s, opts)) return true
  const compact = s.replace(/[，,。！!？?\s]/g, '')
  if (SHORT_UTTERANCES.has(compact)) return true
  const needs = opts.emotionalNeeds ?? []
  return needs.includes('陪伴') || needs.includes('娱乐') || needs.includes('倾诉')
}

function rowToTopic(row: Record<string, any>): PersonalTopic {
  const cat = (row.category_id in TOPIC_CATEGORIES ? row.category_id : 'daily') as TopicCategoryId
  return {
    id: String(row.id),
    elderId: String(row.elder_id),
    title: String(row.title),
    starter: String(row.starter),
    categoryId: cat,
    categoryLabel: TOPIC_CATEGORIES[cat],
    needTags: JSON.parse(String(row.need_tags || '[]')),
    interestTags: JSON.parse(String(row.interest_tags || '[]')),
    count: Number(row.count || 1),
    cooldownDays: Number(row.cooldown_days || 7),
    source: String(row.source || ''),
    lastSeen: String(row.last_seen),
    lastUsedAt: row.last_used_at ? String(row.last_used_at) : null,
    createdAt: String(row.created_at),
  }
}

export class TopicStore {
  qdb: QghyDatabase
  profiles: ProfileStore

  constructor(qdb: QghyDatabase, profiles: ProfileStore) {
    this.qdb = qdb
    this.profiles = profiles
  }

  listTopics(elderId: string): PersonalTopic[] {
    this.profiles.assertElder(elderId)
    const rows = this.qdb.db.prepare(`
      SELECT * FROM personal_topics
      WHERE elder_id = ?
      ORDER BY count DESC, last_seen DESC
    `).all(elderId) as Record<string, any>[]
    return rows.map(rowToTopic)
  }

  upsertTopic(
    elderId: string,
    input: {
      topicId?: string
      title: string
      starter: string
      categoryId?: TopicCategoryId
      needTags?: string[]
      interestTags?: string[]
      cooldownDays?: number
      source?: string
    },
    now: Date = new Date(),
  ): PersonalTopic {
    this.profiles.assertElder(elderId)
    const title = input.title.trim()
    const starter = input.starter.trim()
    if (!title || !starter) throw new Error('话题标题和开场引子不能为空。')
    const cat: TopicCategoryId = input.categoryId && input.categoryId in TOPIC_CATEGORIES
      ? input.categoryId
      : inferTopicCategory(title)
    const ts = beijingDateTime(now)
    const needTags = splitTagList(input.needTags)
    const interestTags = splitTagList(input.interestTags?.length ? input.interestTags : [title])
    const cooldownDays = Math.max(1, Math.min(90, Math.floor(input.cooldownDays ?? 7)))

    return this.qdb.transaction(() => {
      if (input.topicId) {
        const old = this.qdb.db.prepare('SELECT * FROM personal_topics WHERE id = ? AND elder_id = ?')
          .get(input.topicId, elderId) as Record<string, any> | undefined
        if (old) {
          this.qdb.db.prepare(`
            UPDATE personal_topics SET
              title = ?, starter = ?, category_id = ?, need_tags = ?, interest_tags = ?,
              cooldown_days = ?, last_seen = ?
            WHERE id = ? AND elder_id = ?
          `).run(
            title, starter, cat, JSON.stringify(needTags), JSON.stringify(interestTags),
            cooldownDays, ts, input.topicId, elderId,
          )
          return rowToTopic(this.qdb.db.prepare('SELECT * FROM personal_topics WHERE id = ?').get(input.topicId) as Record<string, any>)
        }
        throw new Error('该话题已删除或不属于当前老人，请刷新后重试。')
      }

      const tagKey = mainTag(interestTags[0] || title)
      if (!input.source || input.source === 'manual') {
        this.qdb.db.prepare('DELETE FROM dismissed_topics WHERE elder_id = ? AND tag = ?').run(elderId, tagKey)
      }
      const existing = this.listTopics(elderId).find(t => mainTag(t.interestTags[0] || t.title) === tagKey)
      if (existing) {
        const mergedNeeds = Array.from(new Set([...existing.needTags, ...needTags]))
        const mergedInterests = Array.from(new Set([...existing.interestTags, ...interestTags]))
        this.qdb.db.prepare(`
          UPDATE personal_topics SET
            count = count + 1, last_seen = ?, need_tags = ?, interest_tags = ?
          WHERE id = ? AND elder_id = ?
        `).run(ts, JSON.stringify(mergedNeeds), JSON.stringify(mergedInterests), existing.id, elderId)
        return rowToTopic(this.qdb.db.prepare('SELECT * FROM personal_topics WHERE id = ?').get(existing.id) as Record<string, any>)
      }

      const id = `topic_${createHash('sha1').update(`${elderId}:${tagKey || title}`).digest('hex').slice(0, 12)}`
      this.qdb.db.prepare(`
        INSERT INTO personal_topics (
          id, elder_id, title, starter, category_id, need_tags, interest_tags,
          count, cooldown_days, source, last_seen, last_used_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL, ?)
      `).run(
        id, elderId, title, starter, cat,
        JSON.stringify(needTags), JSON.stringify(interestTags),
        cooldownDays, input.source ?? 'manual', ts, ts,
      )
      return rowToTopic(this.qdb.db.prepare('SELECT * FROM personal_topics WHERE id = ?').get(id) as Record<string, any>)
    })
  }

  deleteTopic(elderId: string, topicId: string): boolean {
    return this.qdb.transaction(() => {
      const topic = this.listTopics(elderId).find(item => item.id === topicId)
      if (!topic) return false
      const tag = mainTag(topic.interestTags[0] || topic.title)
      this.qdb.db.prepare('INSERT OR IGNORE INTO dismissed_topics(elder_id, tag) VALUES (?, ?)').run(elderId, tag)
      this.qdb.db.prepare('DELETE FROM personal_topics WHERE id = ? AND elder_id = ?').run(topicId, elderId)
      return true
    })
  }

  private importCandidates(elderId: string, candidates: TopicCandidate[], source: 'profile' | 'dialogue', now: Date, onlyMissing: boolean): number {
    return this.qdb.transaction(() => {
      const existing = this.listTopics(elderId)
      const seen = new Set(onlyMissing ? existing.map(t => mainTag(t.interestTags[0] || t.title)) : [])
      const dismissed = this.qdb.db.prepare('SELECT 1 FROM dismissed_topics WHERE elder_id = ? AND tag = ?')
      let count = 0
      for (const candidate of candidates) {
        const key = mainTag(candidate.interestTags[0] || candidate.title)
        if (seen.has(key) || dismissed.get(elderId, key)) continue
        this.upsertTopic(elderId, { ...candidate, source }, now)
        if (onlyMissing) seen.add(key)
        count += 1
      }
      return count
    })
  }

  learnFromMessages(elderId: string, messages: Array<{ role: string; content: string }>, now: Date = new Date(), onlyMissing = false): number {
    const candidates = messages.filter(m => m.role === 'user').flatMap(m => extractTopicCandidates(m.content))
    return this.importCandidates(elderId, candidates, 'dialogue', now, onlyMissing)
  }

  syncFromProfile(elderId: string, now: Date = new Date()): number {
    const profile = this.profiles.assertElder(elderId)
    const candidates = [...profile.fixedInterests, ...profile.fixedHabits]
      .map(item => makeCandidate(item, 'interest')).filter(item => item !== null)
    return this.importCandidates(elderId, candidates, 'profile', now, true)
  }

  markTopicUsed(elderId: string, topicId: string, now: Date = new Date()): void {
    this.profiles.assertElder(elderId)
    this.qdb.db.prepare('UPDATE personal_topics SET last_used_at = ? WHERE id = ? AND elder_id = ?')
      .run(beijingDateTime(now), topicId, elderId)
  }

  recommendTopics(
    elderId: string,
    opts: {
      currentNeeds?: string[]
      recentUserText?: string
      categoryId?: TopicCategoryId | 'all'
      topK?: number
      respectCooldown?: boolean
      now?: Date
    } = {},
  ): Array<{ topic: PersonalTopic; score: number }> {
    const profile = this.profiles.assertElder(elderId)
    let topics = this.listTopics(elderId)
    if (topics.length < 2) {
      this.syncFromProfile(elderId, opts.now)
      topics = this.listTopics(elderId)
    }
    const category = opts.categoryId ?? 'all'
    const respectCooldown = opts.respectCooldown ?? true
    const nowMs = (opts.now ?? new Date()).getTime()
    const needs = opts.currentNeeds?.length ? opts.currentNeeds : profile.emotionalNeeds
    const recentText = String(opts.recentUserText || '')
    const profileInterests = new Set([...profile.fixedInterests, ...profile.fixedHabits].map(mainTag))

    const scored: Array<{ topic: PersonalTopic; score: number }> = []
    for (const topic of topics) {
      if (category !== 'all' && topic.categoryId !== category) continue
      if (respectCooldown && topic.lastUsedAt) {
        const usedMs = parseLocalDateTimeMs(topic.lastUsedAt)
        if (usedMs !== null && nowMs - usedMs < topic.cooldownDays * 86400 * 1000) continue
      }

      let score = 1.0 + Math.min(topic.count, 5) * 0.8
      for (const n of needs) {
        if (topic.needTags.includes(n)) score += NEED_WEIGHT[n] ?? 2
      }
      for (const tag of topic.interestTags) {
        if (profileInterests.has(mainTag(tag))) score += 3
        if (recentText && recentText.includes(tag)) score += 2
      }
      if (!topic.lastUsedAt) score += 1.5
      scored.push({ topic, score: Math.round(score * 100) / 100 })
    }

    scored.sort((a, b) => b.score - a.score || b.topic.lastSeen.localeCompare(a.topic.lastSeen))
    const limit = Math.max(1, opts.topK ?? 5)
    return scored.slice(0, limit)
  }

  prepareTopicTurn(
    elderId: string,
    opts: {
      userText: string
      emotionalNeeds?: string[]
      isHealth?: boolean
      isReminder?: boolean
      enabled?: boolean
      now?: Date
    },
  ): {
    choice: PersonalTopic | null
    force: boolean
    hint: string
    stage: string
  } {
    if (opts.enabled === false) return { choice: null, force: false, hint: '', stage: 'disabled' }
    const force = shouldForceTopic(opts.userText, opts)
    const offer = force || shouldOfferTopic(opts)
    if (!offer) return { choice: null, force: false, hint: '', stage: 'not_needed' }

    const recs = this.recommendTopics(elderId, {
      currentNeeds: opts.emotionalNeeds,
      recentUserText: opts.userText,
      topK: 1,
      respectCooldown: !force,
      now: opts.now,
    })
    const top = recs[0]?.topic ?? null
    if (!top) return { choice: null, force, hint: '', stage: 'no_candidate' }
    const hint = force
      ? `用户正在找话题聊天，请自然顺着这个个人话题引子展开（不要提及“话题库”或“系统推荐”）：${top.starter}`
      : `若自然衔接合适，可轻柔引入一个老人熟悉的个人话题：${top.starter}（不要提及“话题库”或“系统推荐”）`
    return { choice: top, force, hint, stage: force ? 'forced' : 'offered' }
  }

  getProactiveContext(elderId: string, now: Date = new Date()): {
    elderId: string
    elderName: string
    hobbies: string[]
    topicPool: string[]
  } {
    const profile = this.profiles.assertElder(elderId)
    const hobbies = Array.from(new Set([...profile.fixedInterests, ...profile.fixedHabits]))
    const recs = this.recommendTopics(elderId, {
      currentNeeds: profile.emotionalNeeds,
      topK: 8,
      respectCooldown: true,
      now,
    })
    const topicPool = Array.from(new Set(recs.map(r => r.topic.starter || `要不我们聊聊${r.topic.title}？`))).slice(0, 20)
    return {
      elderId: profile.id,
      elderName: profile.name,
      hobbies,
      topicPool,
    }
  }
}
