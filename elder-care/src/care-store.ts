import { createHash, randomUUID } from 'node:crypto'
import { z } from 'zod'
import { MemoryStore, today } from './memory-store.ts'

const text = (max = 200) => z.string().trim().min(1).max(max)
export const careDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(v => {
  const d = new Date(`${v}T00:00:00Z`)
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === v
}, '请输入有效日期。')
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, '请输入有效时间。')
const common = { id: text().optional(), version: text().optional(), actor: text(60), note: z.string().trim().max(2000).default('') }
export const careItem = z.discriminatedUnion('kind', [
  z.object({ ...common, kind: z.literal('plan'), name: text(100), dose: text(100), source: text(300),
    times: z.array(time).min(1).max(12), startDate: careDate, endDate: careDate.optional() }).strict(),
  z.object({ ...common, kind: z.literal('task'), title: text(), date: careDate, time: time.optional(),
    repeat: z.enum(['once', 'daily']), endDate: careDate.optional() }).strict(),
  z.object({ ...common, kind: z.literal('observation'), category: z.enum(['血压', '血糖', '体温', '体重', '饮食', '饮水', '睡眠', '排便', '活动', '不适', '其他']),
    date: careDate, time, content: z.string().trim().max(2000).default(''), value: z.number().positive().max(10000).optional(),
    systolic: z.number().int().positive().max(500).optional(), diastolic: z.number().int().positive().max(500).optional() }).strict(),
  z.object({ ...common, kind: z.literal('appointment'), title: text(), date: careDate, time,
    location: z.string().trim().max(200).default(''), owner: text(60), status: z.enum(['已安排', '已完成', '已取消']) }).strict(),
]).superRefine((v, ctx) => {
  const fail = (message: string) => ctx.addIssue({ code: 'custom', message })
  if (!!v.id !== !!v.version) fail('编辑记录需要同时提供编号和版本。')
  if (v.kind === 'plan') {
    if (new Set(v.times).size !== v.times.length) fail('用药时间不能重复。')
    if (v.endDate && v.endDate < v.startDate) fail('结束日期不能早于开始日期。')
  }
  if (v.kind === 'task' && v.endDate && v.endDate < v.date) fail('结束日期不能早于开始日期。')
  if (v.kind === 'observation') {
    if (v.date > today()) fail('不能提前记录未来的照护情况。')
    if (v.category === '血压' && (!v.systolic || !v.diastolic)) fail('请填写收缩压和舒张压。')
    if (['血糖', '体温', '体重'].includes(v.category) && !v.value) fail('请填写测量数值。')
    if (!['血压', '血糖', '体温', '体重'].includes(v.category) && !v.content) fail('请填写照护情况。')
  }
})
export const doseInput = z.object({ planId: text(), date: careDate, time,
  status: z.enum(['已服用', '未服用', '延后', '待确认']), takenAt: z.string().datetime({ offset: true }).optional(),
  actor: text(60), note: z.string().trim().max(2000).default(''), version: text().optional() }).strict()
export const completionInput = z.object({ taskId: text(), date: careDate, done: z.boolean(),
  actor: text(60), version: text().optional() }).strict()
type Entry = Record<string, any> & { id: string; version: string; kind: string }
export const activeOn = (item: Record<string, any>, day: string) => item.kind === 'plan'
  ? item.startDate <= day && (!item.endDate || item.endDate >= day)
  : item.date <= day && (item.repeat === 'daily' || item.date === day) && (!item.endDate || item.endDate >= day)
const slotId = (patient: string, ...parts: string[]) => createHash('sha256').update(JSON.stringify([patient, ...parts])).digest('hex')

// 与长期记忆共用 SQLite；业务记录独立存表，任何更正均追加版本。
export class CareStore {
  memory: MemoryStore
  constructor(memory: MemoryStore) {
    this.memory = memory
    memory.db.exec(`CREATE TABLE IF NOT EXISTS care_entries(
      sequence INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, patient_id TEXT NOT NULL REFERENCES patients(id),
      kind TEXT NOT NULL, version TEXT NOT NULL UNIQUE, payload TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS care_entries_patient ON care_entries(patient_id,id,sequence);`)
  }
  entries(patient: string): Entry[] {
    this.memory.assertPatient(patient)
    return this.memory.db.prepare(`SELECT payload FROM care_entries e WHERE patient_id=? AND NOT EXISTS
      (SELECT 1 FROM care_entries n WHERE n.patient_id=e.patient_id AND n.id=e.id AND n.sequence>e.sequence)
      ORDER BY sequence DESC`).all(patient).map(r => JSON.parse(r.payload as string))
  }
  private get(patient: string, id: string) {
    const row = this.memory.db.prepare('SELECT payload FROM care_entries WHERE patient_id=? AND id=? ORDER BY sequence DESC LIMIT 1').get(patient, id)
    return row ? JSON.parse(row.payload as string) as Entry : undefined
  }
  private append(patient: string, data: Record<string, any>, expected?: string) {
    const old = this.get(patient, data.id)
    if (old ? old.version !== expected : !!expected) throw new Error('记录已变化或不属于当前老人，请刷新后重试。')
    if (old?.retracted) throw new Error('该记录已撤回。')
    const next = { ...data, version: randomUUID(), recordedAt: new Date().toISOString(), createdAt: old?.createdAt || new Date().toISOString() }
    this.memory.db.prepare('INSERT INTO care_entries(id,patient_id,kind,version,payload) VALUES(?,?,?,?,?)')
      .run(next.id, patient, next.kind, next.version, JSON.stringify(next))
    return next
  }
  save(patient: string, input: unknown) {
    this.memory.assertPatient(patient)
    const data = careItem.parse(input)
    return this.memory.transaction(() => {
      if (data.id) {
        const old = this.get(patient, data.id)
        if (!old || old.kind !== data.kind) throw new Error('没有找到当前老人的该类记录。')
        // 已有的服药时间槽和处方内容保留，避免改计划后当天剂次消失或重复。
        if (data.kind === 'plan' && this.entries(patient).some(e => e.kind === 'dose' && e.planId === data.id)) {
          if (JSON.stringify([...data.times].sort()) !== JSON.stringify([...old.times].sort()) || data.name !== old.name || data.dose !== old.dose || data.startDate !== old.startDate) {
            throw new Error('此计划已有服药记录。调整药物、剂量或时间请结束原计划，再新增计划；历史记录会保留。')
          }
          if (data.endDate && this.entries(patient).some(e => e.kind === 'dose' && e.planId === data.id && e.date > data.endDate!)) throw new Error('结束日期不能早于已有服药记录。')
        }
        if (data.kind === 'task' && this.entries(patient).some(e => e.kind === 'completion' && e.taskId === data.id)) {
          if (data.title !== old.title || data.date !== old.date || data.repeat !== old.repeat || data.time !== old.time
            || data.endDate && this.entries(patient).some(e => e.kind === 'completion' && e.taskId === data.id && e.date > data.endDate!)) {
            throw new Error('任务已有执行记录。调整任务内容或日期请结束原任务，再新增任务。')
          }
        }
      }
      return this.append(patient, { ...data, id: data.id || randomUUID() }, data.version)
    })
  }
  recordDose(patient: string, input: unknown) {
    this.memory.assertPatient(patient)
    const data = doseInput.parse(input)
    if (data.date > today()) throw new Error('不能提前确认未来的服药情况。')
    if (data.status === '已服用' && (!data.takenAt || new Date(data.takenAt).getTime() > Date.now() + 60000)) throw new Error('请填写实际服药时间，不能晚于当前时间。')
    return this.memory.transaction(() => {
      const plan = this.get(patient, data.planId)
      if (!plan || plan.kind !== 'plan' || plan.retracted || !activeOn(plan, data.date) || !plan.times.includes(data.time)) throw new Error('此剂次不在当前老人的有效用药计划内。')
      const id = slotId(patient, 'dose', data.planId, data.date, data.time), old = this.get(patient, id)
      const localTakenDay = data.takenAt && new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(data.takenAt))
      if (data.status === '已服用' && localTakenDay! < data.date) throw new Error('实际服药日期不能早于计划日期。')
      return this.append(patient, { ...data, id, kind: 'dose', takenAt: data.status === '已服用' ? data.takenAt : undefined,
        planSnapshot: old?.planSnapshot || { name: plan.name, dose: plan.dose, source: plan.source, version: plan.version } }, data.version)
    })
  }
  complete(patient: string, input: unknown) {
    this.memory.assertPatient(patient)
    const data = completionInput.parse(input)
    if (data.date > today()) throw new Error('不能提前完成未来的照护任务。')
    return this.memory.transaction(() => {
      const task = this.get(patient, data.taskId)
      if (!task || task.kind !== 'task' || task.retracted || !activeOn(task, data.date)) throw new Error('没有找到当天有效的照护任务。')
      return this.append(patient, { ...data, id: slotId(patient, 'completion', data.taskId, data.date), kind: 'completion', title: task.title }, data.version)
    })
  }
  retract(patient: string, id: string, version: string, actor: string) {
    this.memory.assertPatient(patient)
    text(60).parse(actor)
    return this.memory.transaction(() => {
      const old = this.get(patient, id)
      if (!old || old.kind !== 'observation') throw new Error('只能撤回当前老人的照护记录。')
      return this.append(patient, { ...old, retracted: true, actor }, version)
    })
  }
  history(patient: string, id: string) {
    this.memory.assertPatient(patient)
    return this.memory.db.prepare('SELECT payload FROM care_entries WHERE patient_id=? AND id=? ORDER BY sequence DESC').all(patient, id).map(r => JSON.parse(r.payload as string))
  }
  context(patient: string) {
    const view = this.read(patient)
    const brief = (e: Entry) => Object.fromEntries(Object.entries(e).map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 180) : v]))
    return { date: view.date, revision: view.revision, note: view.note,
      plans: view.plans.filter(p => activeOn(p, view.date)).slice(0, 12).map(brief),
      doses: view.doses.slice(0, 12).map(brief), observations: view.observations.filter(o => !o.retracted).slice(0, 6).map(brief),
      appointments: view.appointments.filter(a => a.date >= view.date && a.status === '已安排').slice(0, 3).map(brief) }
  }
  read(patient: string, day = today()) {
    careDate.parse(day)
    const all = this.entries(patient), entries = all.filter(e => !e.retracted)
    const lower = new Date(`${day}T00:00:00Z`); lower.setUTCDate(lower.getUTCDate() - 29)
    return { date: day, patientId: patient,
      plans: entries.filter(e => e.kind === 'plan'), tasks: entries.filter(e => e.kind === 'task'),
      doses: entries.filter(e => e.kind === 'dose' && e.date === day), completions: entries.filter(e => e.kind === 'completion' && e.date === day),
      observations: all.filter(e => e.kind === 'observation' && e.date >= lower.toISOString().slice(0, 10) && e.date <= day).sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`)),
      appointments: entries.filter(e => e.kind === 'appointment').sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`)),
      revision: Number(this.memory.db.prepare('SELECT COALESCE(MAX(sequence),0) AS revision FROM care_entries WHERE patient_id=?').get(patient)?.revision),
      note: '人工照护记录，不等于医学核验。待确认不是漏服。用药以核实的处方为准；页面内待办不代表已发送外部通知。' }
  }
}
