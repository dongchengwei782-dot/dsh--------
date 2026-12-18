// 老人基础画像、多会话绑定隔离，以及第一人称兴趣/习惯自动抽取。
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { QghyDatabase, beijingDateTime, mergeTagList, splitTagList } from './db.ts'

export interface ElderProfile {
  id: string
  name: string
  age: number | null
  gender: '男' | '女' | '其他' | '未设置'
  liveAlone: boolean
  hasChildren: boolean
  workExperience: string
  fixedInterests: string[]
  fixedHabits: string[]
  dynamicHealth: string[]
  emotionalNeeds: string[]
  version: string
  createdAt: string
  updatedAt: string
}

export const elderCreateSchema = z.object({
  name: z.string().trim().min(1, '姓名不能为空。').max(60),
  age: z.number().int().min(0).max(130).nullable().optional(),
  gender: z.enum(['男', '女', '其他', '未设置']).optional(),
  liveAlone: z.boolean().optional(),
  hasChildren: z.boolean().optional(),
  workExperience: z.string().trim().max(500).optional(),
  fixedInterests: z.union([z.string().max(1000), z.array(z.string().max(60))]).optional(),
  fixedHabits: z.union([z.string().max(1000), z.array(z.string().max(60))]).optional(),
  dynamicHealth: z.union([z.string().max(1000), z.array(z.string().max(60))]).optional(),
  emotionalNeeds: z.union([z.string().max(1000), z.array(z.string().max(60))]).optional(),
}).strict()

export const elderUpdateSchema = elderCreateSchema.partial().extend({
  version: z.string().min(1).optional(),
}).strict()

export type ElderCreateInput = z.infer<typeof elderCreateSchema>
export type ElderUpdateInput = z.infer<typeof elderUpdateSchema>

// 偏好过滤：排除否定、疑问、医疗/工具/情绪噪声，避免把负面或提问误学成兴趣。
const PREF_NEGATION = /不(?!错|赖|差)|没|讨厌|并非|^别|(?<![特分区])别(?:再|想|聊|看|提|做|吃|听|问|去|忘|说|跟)/
const PREF_QUESTION = /[？?]|什么|啥|哪些|哪个|怎么|如何|为何|为什么|咋样|是不是|是否|吗(?:$|[。！!，,])/
const PREF_NOISE = /瞎想|胡思乱想|自嘲|心烦|生气|发愁|难受|失眠|头晕|(?:吃|服|喝|用)(?:过|了)?(?:降压|降糖|感冒|止痛|安眠|抗过敏|中|西)?药|看病|打针|复诊|复查|血压|过敏|无聊|太累|不舒服|废物|没用|糊涂|想不开|天气|降温|下雨|刮风|几点|星期几|出门安排|闹钟|提醒|音量/

export function rejectsPersonalPreference(text: string): boolean {
  return PREF_NEGATION.test(text) || PREF_QUESTION.test(text) || PREF_NOISE.test(text)
    || /[“”"‘’]|假如|如果|有人说/.test(text)
}

export function extractInterestsAndHabits(userText: string): { interests: string[]; habits: string[] } {
  const interests: string[] = []
  const habits: string[] = []
  const sentences = String(userText || '').match(/[^。！？!?；;\n]+[。！？!?；;]?/g) ?? []
  for (const sentence of sentences) {
    if (sentence.endsWith('?') || sentence.endsWith('？')) continue
    for (const rawClause of sentence.split(/[，,。！!；;]/)) {
      const clause = rawClause.trim()
      if (!clause) continue
      if (
        rejectsPersonalPreference(clause)
        || /["“”‘’]|不再|不喜欢|不爱|不怎么|没兴趣|以前|过去|曾经|假如|如果|是不是|你觉得|你猜|记得我/.test(clause)
      ) {
        continue
      }
      const interestMatch = clause.match(/^(?:其实|平时)?我(?:现在|平时)?(?:很|挺|特别|最)?(?:喜欢|爱好|的兴趣是)[：:\s]*(.+)$/)
      const habitMatch = clause.match(/^(?:其实)?(?:我(?:现在)?(?:每天|平时会|经常|每周)|平时我会|我的习惯是)[：:\s]*(.+)$/)
      const match = interestMatch ?? habitMatch
      if (!match) continue
      const target = interestMatch ? interests : habits
      const items = match[1].split(/、|和(?=[看听打下种养做唱跳])/)
      for (const rawItem of items) {
        const value = rawItem.trim()
        if (
          value.length >= 1 && value.length <= 32
          && /^[\p{L}\p{N}_\s]+$/u.test(value)
          && !/^(?:(?:都|也|已经|现在)?(?:不|没)|什么|哪些|哪个|这个|那个)|(?:吧|吗|嘛|呢|罢了|的话题|好不好)$/.test(value)
        ) {
          target.push(value)
        }
      }
    }
  }
  return {
    interests: mergeTagList([], interests, 20),
    habits: mergeTagList([], habits, 20),
  }
}

export function buildProfileSummary(profile: ElderProfile): string {
  const parts: string[] = []
  if (profile.age != null) parts.push(`${profile.age} 岁`)
  if (profile.gender && profile.gender !== '未设置') parts.push(profile.gender)
  parts.push(profile.liveAlone ? '独居' : '与家人同住')
  parts.push(profile.hasChildren ? '有子女' : '无子女')
  if (profile.workExperience) parts.push(`工作经历：${profile.workExperience}`)
  if (profile.fixedInterests.length) parts.push(`兴趣：${profile.fixedInterests.slice(0, 5).join('、')}`)
  if (profile.fixedHabits.length) parts.push(`习惯：${profile.fixedHabits.slice(0, 5).join('、')}`)
  return parts.join(' · ')
}

export function buildProfilePrompt(profile: ElderProfile): string {
  return [
    `姓名：${profile.name}`,
    `年龄：${profile.age != null ? `${profile.age} 岁` : '未填写'}`,
    `性别：${profile.gender}`,
    `居住情况：${profile.liveAlone ? '独居' : '与家人同住'}`,
    `子女情况：${profile.hasChildren ? '有子女' : '无子女'}`,
    `工作经历：${profile.workExperience || '未填写'}`,
    `兴趣爱好：${profile.fixedInterests.length ? profile.fixedInterests.join('、') : '未填写'}`,
    `生活习惯：${profile.fixedHabits.length ? profile.fixedHabits.join('、') : '未填写'}`,
    `动态健康：${profile.dynamicHealth.length ? profile.dynamicHealth.join('、') : '暂无记录'}`,
    `情感需求：${profile.emotionalNeeds.length ? profile.emotionalNeeds.join('、') : '暂无记录'}`,
  ].join('\n')
}

function rowToProfile(row: Record<string, any>): ElderProfile {
  return {
    id: String(row.id),
    name: String(row.name),
    age: row.age == null ? null : Number(row.age),
    gender: (row.gender || '未设置') as ElderProfile['gender'],
    liveAlone: Boolean(row.live_alone),
    hasChildren: Boolean(row.has_children),
    workExperience: String(row.work_experience || ''),
    fixedInterests: JSON.parse(String(row.fixed_interests || '[]')),
    fixedHabits: JSON.parse(String(row.fixed_habits || '[]')),
    dynamicHealth: JSON.parse(String(row.dynamic_health || '[]')),
    emotionalNeeds: JSON.parse(String(row.emotional_needs || '[]')),
    version: String(row.version),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

export class ProfileStore {
  qdb: QghyDatabase

  constructor(qdb: QghyDatabase) {
    this.qdb = qdb
  }

  assertElder(elderId: string): ElderProfile {
    const profile = this.getElder(elderId)
    if (!profile) throw new Error('没有找到对应的老人档案。')
    return profile
  }

  getElder(elderId: string): ElderProfile | null {
    const row = this.qdb.db.prepare('SELECT * FROM elders WHERE id = ?').get(elderId) as Record<string, any> | undefined
    return row ? rowToProfile(row) : null
  }

  getElderByName(name: string): ElderProfile | null {
    const row = this.qdb.db.prepare('SELECT * FROM elders WHERE name = ? LIMIT 1').get(name.trim()) as Record<string, any> | undefined
    return row ? rowToProfile(row) : null
  }

  listElders(): ElderProfile[] {
    const rows = this.qdb.db.prepare('SELECT * FROM elders ORDER BY created_at ASC, name ASC').all() as Record<string, any>[]
    return rows.map(rowToProfile)
  }

  createElder(input: unknown): ElderProfile {
    const data = elderCreateSchema.parse(input)
    const now = beijingDateTime()
    const id = `elder-${randomUUID().slice(0, 8)}`
    const version = randomUUID()
    const interests = splitTagList(data.fixedInterests)
    const habits = splitTagList(data.fixedHabits)
    const health = splitTagList(data.dynamicHealth)
    const needs = splitTagList(data.emotionalNeeds)

    this.qdb.transaction(() => {
      this.qdb.db.prepare(`
        INSERT INTO elders (
          id, name, age, gender, live_alone, has_children, work_experience,
          fixed_interests, fixed_habits, dynamic_health, emotional_needs,
          version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        data.name,
        data.age ?? null,
        data.gender ?? '未设置',
        data.liveAlone ? 1 : 0,
        data.hasChildren ? 1 : 0,
        data.workExperience ?? '',
        JSON.stringify(interests),
        JSON.stringify(habits),
        JSON.stringify(health),
        JSON.stringify(needs),
        version,
        now,
        now,
      )
      if (!this.getSetting('default_elder_id')) {
        this.setSetting('default_elder_id', id)
      }
    })
    return this.assertElder(id)
  }

  updateElder(elderId: string, input: unknown): ElderProfile {
    const data = elderUpdateSchema.parse(input)
    return this.qdb.transaction(() => {
      const current = this.assertElder(elderId)
      if (data.version && data.version !== current.version) {
        throw new Error('老人档案已被其他操作更新，请刷新后重试。')
      }
      const nextVersion = randomUUID()
      const now = beijingDateTime()
      this.qdb.db.prepare(`
        UPDATE elders SET
          name = ?, age = ?, gender = ?, live_alone = ?, has_children = ?,
          work_experience = ?, fixed_interests = ?, fixed_habits = ?,
          dynamic_health = ?, emotional_needs = ?, version = ?, updated_at = ?
        WHERE id = ?
      `).run(
        data.name ?? current.name,
        data.age !== undefined ? data.age : current.age,
        data.gender ?? current.gender,
        data.liveAlone !== undefined ? (data.liveAlone ? 1 : 0) : (current.liveAlone ? 1 : 0),
        data.hasChildren !== undefined ? (data.hasChildren ? 1 : 0) : (current.hasChildren ? 1 : 0),
        data.workExperience !== undefined ? data.workExperience : current.workExperience,
        JSON.stringify(data.fixedInterests !== undefined ? splitTagList(data.fixedInterests) : current.fixedInterests),
        JSON.stringify(data.fixedHabits !== undefined ? splitTagList(data.fixedHabits) : current.fixedHabits),
        JSON.stringify(data.dynamicHealth !== undefined ? splitTagList(data.dynamicHealth) : current.dynamicHealth),
        JSON.stringify(data.emotionalNeeds !== undefined ? splitTagList(data.emotionalNeeds) : current.emotionalNeeds),
        nextVersion,
        now,
        elderId,
      )
      return this.assertElder(elderId)
    })
  }

  deleteElder(elderId: string): boolean {
    return this.qdb.transaction(() => {
      const exists = this.getElder(elderId)
      if (!exists) return false
      this.qdb.db.prepare(`
        INSERT OR IGNORE INTO retired_sessions(session_id)
        SELECT session_id FROM elder_sessions WHERE elder_id = ?
      `).run(elderId)
      this.qdb.db.prepare('DELETE FROM elders WHERE id = ?').run(elderId)
      if (this.getSetting('default_elder_id') === elderId) {
        const fallback = this.qdb.db.prepare('SELECT id FROM elders ORDER BY created_at ASC LIMIT 1').get() as { id?: string } | undefined
        if (fallback?.id) this.setSetting('default_elder_id', fallback.id)
        else this.qdb.db.prepare('DELETE FROM qghy_settings WHERE key = ?').run('default_elder_id')
      }
      return true
    })
  }

  setDynamicHealth(elderId: string, healthList: string[]): ElderProfile {
    return this.qdb.transaction(() => {
      this.assertElder(elderId)
      const dedup = splitTagList(healthList)
      const now = beijingDateTime()
      this.qdb.db.prepare('UPDATE elders SET dynamic_health = ?, version = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(dedup), randomUUID(), now, elderId)
      return this.assertElder(elderId)
    })
  }

  mergeEmotionalNeeds(elderId: string, incomingNeeds: string[]): ElderProfile {
    const clean = splitTagList(incomingNeeds)
    if (!clean.length) return this.assertElder(elderId)
    return this.qdb.transaction(() => {
      const current = this.assertElder(elderId)
      const merged = mergeTagList(current.emotionalNeeds, clean, 20)
      if (JSON.stringify(merged) === JSON.stringify(current.emotionalNeeds)) return current
      this.qdb.db.prepare('UPDATE elders SET emotional_needs = ?, version = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(merged), randomUUID(), beijingDateTime(), elderId)
      return this.assertElder(elderId)
    })
  }

  syncInterestsAndHabitsFromText(elderId: string, text: string): {
    addedInterests: string[]
    addedHabits: string[]
    profile: ElderProfile
  } {
    const { interests, habits } = extractInterestsAndHabits(text)
    if (!interests.length && !habits.length) {
      return { addedInterests: [], addedHabits: [], profile: this.assertElder(elderId) }
    }
    return this.qdb.transaction(() => {
      const current = this.assertElder(elderId)
      const nextInterests = mergeTagList(current.fixedInterests, interests, 30)
      const nextHabits = mergeTagList(current.fixedHabits, habits, 30)
      const addedInterests = nextInterests.filter(x => !current.fixedInterests.includes(x))
      const addedHabits = nextHabits.filter(x => !current.fixedHabits.includes(x))
      if (!addedInterests.length && !addedHabits.length) {
        return { addedInterests: [], addedHabits: [], profile: current }
      }
      this.qdb.db.prepare('UPDATE elders SET fixed_interests = ?, fixed_habits = ?, version = ?, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(nextInterests), JSON.stringify(nextHabits), randomUUID(), beijingDateTime(), elderId)
      return { addedInterests, addedHabits, profile: this.assertElder(elderId) }
    })
  }

  // ── 设置与会话绑定 ──────────────────────────────────────────────────────────
  getSetting(key: string): string | null {
    const row = this.qdb.db.prepare('SELECT value FROM qghy_settings WHERE key = ?').get(key) as { value?: string } | undefined
    return row?.value ?? null
  }

  setSetting(key: string, value: string): void {
    this.qdb.db.prepare('INSERT INTO qghy_settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value)
  }

  defaultElderId(): string | null {
    const configured = this.getSetting('default_elder_id')
    if (configured && this.getElder(configured)) return configured
    const first = this.qdb.db.prepare('SELECT id FROM elders ORDER BY created_at ASC LIMIT 1').get() as { id?: string } | undefined
    return first?.id ?? null
  }

  setDefaultElder(elderId: string): void {
    this.assertElder(elderId)
    this.setSetting('default_elder_id', elderId)
  }

  boundElder(sessionId: string): string | null {
    const row = this.qdb.db.prepare('SELECT elder_id FROM elder_sessions WHERE session_id = ?').get(sessionId) as { elder_id?: string } | undefined
    return row?.elder_id ?? null
  }

  sessionRetired(sessionId: string): boolean {
    return Boolean(this.qdb.db.prepare('SELECT 1 FROM retired_sessions WHERE session_id = ?').get(sessionId))
  }

  sessionLocked(sessionId: string): boolean {
    if (this.sessionRetired(sessionId)) return true
    const row = this.qdb.db.prepare('SELECT locked FROM elder_sessions WHERE session_id = ?').get(sessionId) as { locked?: number } | undefined
    return Boolean(row?.locked)
  }

  bindSession(sessionId: string, elderId: string, lock = false): string {
    this.assertElder(elderId)
    const now = beijingDateTime()
    return this.qdb.transaction(() => {
      if (this.sessionRetired(sessionId)) throw new Error('该会话的老人档案已删除，请新建会话。')
      const existing = this.qdb.db.prepare('SELECT elder_id, locked FROM elder_sessions WHERE session_id = ?').get(sessionId) as { elder_id: string; locked: number } | undefined
      if (existing && existing.locked && existing.elder_id !== elderId) {
        throw new Error('当前会话已锁定原老人，请新建会话再切换老人。')
      }
      const nextLocked = lock || Boolean(existing?.locked) ? 1 : 0
      this.qdb.db.prepare(`
        INSERT INTO elder_sessions(session_id, elder_id, locked, updated_at)
        VALUES(?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET elder_id = excluded.elder_id, locked = excluded.locked, updated_at = excluded.updated_at
      `).run(sessionId, elderId, nextLocked, now)
      return elderId
    })
  }

  elderForSession(sessionId: string): string | null {
    if (this.sessionRetired(sessionId)) return null
    const existing = this.boundElder(sessionId)
    if (existing) return existing
    const def = this.defaultElderId()
    if (!def) return null
    return this.bindSession(sessionId, def, false)
  }

  sessionMap(): Record<string, string> {
    const rows = this.qdb.db.prepare('SELECT session_id, elder_id FROM elder_sessions').all() as { session_id: string; elder_id: string }[]
    const out: Record<string, string> = {}
    for (const r of rows) out[r.session_id] = r.elder_id
    return out
  }
}
