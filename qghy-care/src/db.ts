// 独立于 elder-care 的智慧康养 SQLite 数据库与上海时区日期时间工具。
// 空库起步，不迁移旧数据，所有业务表按 elder_id 严格隔离。
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const SHANGHAI_TZ = 'Asia/Shanghai'

export interface BeijingClock {
  timezone: string
  datetime: string
  date: string
  time: string
  weekday: string
  weekdayIndex: number // 0=周一 .. 6=周日，与原 Python weekday() 对齐
}

const WEEKDAY_NAMES = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日']
const WEEKDAY_SHORT_MAP: Record<string, number> = {
  Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6,
}

export function getBeijingParts(now: Date = new Date()): {
  year: number
  month: number
  day: number
  hour: number
  minute: number
  second: number
  weekdayIndex: number
} {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: SHANGHAI_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    weekday: 'short',
    hourCycle: 'h23',
  }).formatToParts(now)
  const map: Record<string, string> = {}
  for (const p of parts) {
    if (p.type !== 'literal') map[p.type] = p.value
  }
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    second: Number(map.second),
    weekdayIndex: WEEKDAY_SHORT_MAP[map.weekday] ?? 0,
  }
}

export function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function beijingClock(now: Date = new Date()): BeijingClock {
  const p = getBeijingParts(now)
  const date = `${p.year}-${pad2(p.month)}-${pad2(p.day)}`
  const time = `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`
  return {
    timezone: SHANGHAI_TZ,
    datetime: `${date}T${time}+08:00`,
    date,
    time,
    weekday: WEEKDAY_NAMES[p.weekdayIndex],
    weekdayIndex: p.weekdayIndex,
  }
}

export function beijingDate(now: Date = new Date()): string {
  return beijingClock(now).date
}

export function beijingDateTime(now: Date = new Date()): string {
  const c = beijingClock(now)
  return `${c.date} ${c.time}`
}

export function shiftYmd(ymd: string, deltaDays: number): string {
  const d = new Date(`${ymd}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + deltaDays)
  return d.toISOString().slice(0, 10)
}

export function isValidYmd(ymd: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd)) return false
  const d = new Date(`${ymd}T00:00:00Z`)
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === ymd
}

export function parseLocalDateTimeMs(value: string): number | null {
  const raw = String(value || '').trim()
  if (!raw) return null
  let norm = raw
  if (/^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/.test(norm)) {
    norm = `${norm.slice(0, 10)}T${norm.slice(11).replace(/-/g, ':')}+08:00`
  } else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(norm)) {
    const timePart = norm.slice(11)
    norm = `${norm.slice(0, 10)}T${timePart.length === 5 ? `${timePart}:00` : timePart}+08:00`
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(norm)) {
    norm = `${norm}T00:00:00+08:00`
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(norm)) {
    norm = `${norm}+08:00`
  }
  const ms = Date.parse(norm)
  return Number.isFinite(ms) ? ms : null
}

export function splitTagList(value: unknown): string[] {
  if (value == null) return []
  const rawList = typeof value === 'string'
    ? value.replace(/[，；;、\n]/g, ',').split(',')
    : Array.isArray(value)
      ? value.map(x => String(x))
      : [String(value)]
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of rawList) {
    const cleaned = item.trim()
    if (!cleaned) continue
    const key = cleaned.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cleaned)
  }
  return out
}

export function mergeTagList(existing: unknown, incoming: unknown, maxLen = 30): string[] {
  if (maxLen <= 0) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const group of [existing, incoming]) {
    for (const item of splitTagList(group)) {
      const key = item.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push(item)
      if (out.length >= maxLen) return out
    }
  }
  return out
}

export function excerptText(value: unknown, limit = 88): string {
  const cleaned = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''
  return cleaned.length <= limit ? cleaned : `${cleaned.slice(0, limit).trimEnd()}…`
}

export class QghyDatabase {
  db: DatabaseSync
  private txDepth = 0

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    const ver = Number(this.db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
    if (ver > 1) {
      this.db.close()
      throw new Error('qghy-care 数据库版本高于当前程序版本，请升级程序后再打开。')
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS elders (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        age INTEGER,
        gender TEXT NOT NULL DEFAULT '未设置',
        live_alone INTEGER NOT NULL DEFAULT 0,
        has_children INTEGER NOT NULL DEFAULT 0,
        work_experience TEXT NOT NULL DEFAULT '',
        fixed_interests TEXT NOT NULL DEFAULT '[]',
        fixed_habits TEXT NOT NULL DEFAULT '[]',
        dynamic_health TEXT NOT NULL DEFAULT '[]',
        emotional_needs TEXT NOT NULL DEFAULT '[]',
        version TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS elder_sessions (
        session_id TEXT PRIMARY KEY,
        elder_id TEXT NOT NULL REFERENCES elders(id) ON DELETE CASCADE,
        locked INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      -- 档案删除后保留失效的会话编号，防止旧对话绑定到其他老人。
      CREATE TABLE IF NOT EXISTS retired_sessions (
        session_id TEXT PRIMARY KEY
      );

      CREATE TABLE IF NOT EXISTS qghy_settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS health_events (
        id TEXT PRIMARY KEY,
        elder_id TEXT NOT NULL REFERENCES elders(id) ON DELETE CASCADE,
        symptom TEXT NOT NULL,
        event_type TEXT NOT NULL CHECK (event_type IN ('symptom', 'recovery', 'manual_symptom', 'manual_recovery')),
        is_resolved INTEGER NOT NULL DEFAULT 0,
        log_date TEXT NOT NULL,
        event_date TEXT,
        event_date_text TEXT,
        said_at TEXT NOT NULL,
        raw_text TEXT NOT NULL DEFAULT '',
        session_id TEXT,
        source_message_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_health_events_elder_said
        ON health_events(elder_id, said_at DESC);
      CREATE INDEX IF NOT EXISTS idx_health_events_elder_date
        ON health_events(elder_id, log_date DESC);

      CREATE TABLE IF NOT EXISTS health_event_edits (
        event_id TEXT PRIMARY KEY REFERENCES health_events(id) ON DELETE CASCADE,
        note TEXT,
        hidden INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS emotion_records (
        id TEXT PRIMARY KEY,
        elder_id TEXT NOT NULL REFERENCES elders(id) ON DELETE CASCADE,
        role TEXT NOT NULL DEFAULT 'user',
        emotion TEXT NOT NULL,
        mood_group TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        event_kind TEXT,
        event_text TEXT,
        session_id TEXT,
        source_message_id TEXT,
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_emotion_records_elder_time
        ON emotion_records(elder_id, recorded_at DESC);

      CREATE TABLE IF NOT EXISTS emotional_needs_log (
        id TEXT PRIMARY KEY,
        elder_id TEXT NOT NULL REFERENCES elders(id) ON DELETE CASCADE,
        need_type TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 1,
        session_id TEXT,
        source_message_id TEXT,
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_needs_log_elder_time
        ON emotional_needs_log(elder_id, recorded_at DESC);

      CREATE TABLE IF NOT EXISTS personal_topics (
        id TEXT PRIMARY KEY,
        elder_id TEXT NOT NULL REFERENCES elders(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        starter TEXT NOT NULL,
        category_id TEXT NOT NULL DEFAULT 'daily',
        need_tags TEXT NOT NULL DEFAULT '[]',
        interest_tags TEXT NOT NULL DEFAULT '[]',
        count INTEGER NOT NULL DEFAULT 1,
        cooldown_days INTEGER NOT NULL DEFAULT 7,
        source TEXT NOT NULL DEFAULT '',
        last_seen TEXT NOT NULL,
        last_used_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_topics_elder ON personal_topics(elder_id, last_seen DESC);
      CREATE TABLE IF NOT EXISTS dismissed_topics (
        elder_id TEXT NOT NULL REFERENCES elders(id) ON DELETE CASCADE,
        tag TEXT NOT NULL,
        PRIMARY KEY (elder_id, tag)
      );
    `)

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS reminders (
        id TEXT PRIMARY KEY,
        elder_id TEXT NOT NULL REFERENCES elders(id) ON DELETE CASCADE,
        time TEXT NOT NULL,
        content TEXT NOT NULL,
        repeat_type TEXT NOT NULL DEFAULT 'none' CHECK (repeat_type IN ('none', 'daily', 'weekly')),
        weekdays TEXT NOT NULL DEFAULT '[]',
        date TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_reminders_elder ON reminders(elder_id, time ASC);

      CREATE TABLE IF NOT EXISTS reminder_triggers (
        trigger_key TEXT PRIMARY KEY,
        trigger_date TEXT NOT NULL,
        elder_id TEXT NOT NULL REFERENCES elders(id) ON DELETE CASCADE,
        reminder_id TEXT NOT NULL,
        triggered_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_reminders (
        id TEXT PRIMARY KEY,
        trigger_key TEXT NOT NULL UNIQUE,
        elder_id TEXT NOT NULL REFERENCES elders(id) ON DELETE CASCADE,
        reminder_id TEXT NOT NULL,
        content TEXT NOT NULL,
        time TEXT NOT NULL,
        repeat_type TEXT NOT NULL,
        triggered_at TEXT NOT NULL,
        consumed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_pending_reminders_elder
        ON pending_reminders(elder_id, consumed_at, triggered_at ASC);

      CREATE TABLE IF NOT EXISTS dialogue_messages (
        id TEXT PRIMARY KEY,
        elder_id TEXT NOT NULL REFERENCES elders(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL,
        seq INTEGER,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        is_reminder INTEGER NOT NULL DEFAULT 0,
        recorded_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_dialogue_messages_elder_time
        ON dialogue_messages(elder_id, recorded_at DESC);
      CREATE INDEX IF NOT EXISTS idx_dialogue_messages_session
        ON dialogue_messages(elder_id, session_id, seq ASC);

      CREATE TABLE IF NOT EXISTS conversation_summaries (
        elder_id TEXT PRIMARY KEY REFERENCES elders(id) ON DELETE CASCADE,
        digest TEXT NOT NULL,
        summary TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      PRAGMA user_version = 1;
    `)
  }

  close(): void {
    this.db.close()
  }

  transaction<T>(fn: () => T): T {
    const depth = this.txDepth
    if (depth === 0) {
      this.db.exec('BEGIN IMMEDIATE')
      this.txDepth += 1
      try {
        const result = fn()
        this.db.exec('COMMIT')
        return result
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      } finally {
        this.txDepth -= 1
      }
    }
    const sp = `qghy_sp_${depth}`
    this.db.exec(`SAVEPOINT ${sp}`)
    this.txDepth += 1
    try {
      const result = fn()
      this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      return result
    } catch (error) {
      this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`)
      this.db.exec(`RELEASE SAVEPOINT ${sp}`)
      throw error
    } finally {
      this.txDepth -= 1
    }
  }
}
