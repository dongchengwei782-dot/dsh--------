import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { TypertRemoteService, RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import type { Context } from '@deepseek-ai/cordis'
import { MemoryStore } from './memory-store.ts'
import { CareStore, careDate, careItem, doseInput, completionInput } from './care-store.ts'
import { z } from 'zod'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
export const LEGACY_PATIENT = 'elder-a' // 仅用于迁移旧版演示会话，不作为新会话固定身份。
const id = z.string().min(1).max(200)
const base = { session_id: id }
const careBase = { ...base, expected_patient_id: id }
const patientInput = z.object({ displayName: z.string().min(1).max(60), sex: z.enum(['男', '女', '其他', '未填写']),
  age: z.number().int().min(0).max(130).optional(), birthDate: z.string().max(10).optional(), relationship: z.string().max(40).optional() }).strict()
const requests = {
  read: z.object(base).strict(),
  overview: z.object({ patient_id: id.optional() }).strict(),
  bindCareSession: z.object({ ...base, patient_id: id }).strict(),
  review: z.object({ ...base, id, version: id, action: z.enum(['confirm', 'reject', 'correct', 'retract']),
    edit: z.object({ content: z.string().min(1).max(2000), type: z.string().min(1).max(40), validFrom: z.string().optional(), validTo: z.string().optional() }).strict().optional() }).strict(),
  history: z.object({ ...base, id }).strict(), search: z.object({ ...base, query: z.string().max(200) }).strict(),
  createPatient: z.object({ ...base, patient: patientInput }).strict(),
  updatePatient: z.object({ ...base, version: id, patient: patientInput }).strict(),
  selectPatient: z.object({ ...base, patient_id: id }).strict(),
  addRecord: z.object({ ...base, record: z.object({ type: z.string().min(1).max(40), content: z.string().min(1).max(2000),
    source: z.string().min(1).max(300), validFrom: z.string().optional(), validTo: z.string().optional() }).strict() }).strict(),
  careRead: z.object({ ...careBase, date: careDate.optional() }).strict(),
  careSave: z.object({ ...careBase, item: careItem, date: careDate.optional() }).strict(),
  careDose: z.object({ ...careBase, dose: doseInput }).strict(),
  careComplete: z.object({ ...careBase, completion: completionInput }).strict(),
  careRetract: z.object({ ...careBase, id, version: id, actor: z.string().trim().min(1).max(60), date: careDate.optional() }).strict(),
  careHistory: z.object({ ...careBase, id }).strict(),
}
export const REMOTE_METHODS = Object.keys(requests)
export const descriptors = REMOTE_METHODS.map(method => ({
  id: `dsh-elder-care:careMemory/${method}`, service: 'careMemory', namespace: 'careMemory', method,
  invocation: { kind: 'direct' as const },
  parameters: [{ name: 'request', wire: 'request', source: 'json' as const, codec: { mode: 'strict' as const,
    typeSymbol: `CareMemory.${method}.Request`, create: () => requests[method as keyof typeof requests] } }],
  result: { mode: 'src-json' as const },
}))
declare module '@deepseek-ai/cordis' { interface Context { careMemory: CareMemory } }

// 身份只来自宿主会话；子智能体继承父会话，模型参数不能选择老人。
export function patientForAgent(store: MemoryStore, agent: any): string {
  if (!agent?.id) throw new Error('缺少已绑定的照护会话。')
  const existing = store.boundPatient(agent.id)
  const header = agent.session?.header
  const parent = header?.parentSession && store.boundPatient(header.parentSession)
  if (existing && parent && existing !== parent) throw new Error('子会话与父会话的照护对象不一致。')
  if (existing) return existing
  if (parent) return store.bindSession(agent.id, parent, true)
  if (header?.origin === 'subagent' || header?.isSeeded) throw new Error('无法确认父会话的照护对象，请在主会话选择老人。')
  return store.patientForSession(agent.id)
}

export class CareMemory extends TypertRemoteService {
  store: MemoryStore
  care: CareStore
  constructor(ctx: Context) {
    super(ctx, 'careMemory')
    this.store = new MemoryStore(join(process.env.DSH_HOME || join(ROOT, '..', '.dsh-home'), 'care-memory.sqlite'))
    this.store.seed(join(ROOT, 'data', 'patients'))
    this.care = new CareStore(this.store)
    ctx.effect(() => () => this.store.close(), 'care-memory: database')
  }
  private owner(request: unknown): Record<string, any> {
    if (this.ctx.invocation?.peer.principal.kind !== 'owner') throw new RemoteError('gateway/bad-request', '患者记忆仅允许本机所有者访问。', {})
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new RemoteError('gateway/bad-request', '请求格式不正确。', {})
    return request as Record<string, any>
  }
  private async resolve(session: string) {
    const log = await this.ctx.sessionQuery.readSession(session as any)
    const hasInput = log.events.some(e => e.type === 'user/message' && e.data.source.kind === 'user')
    if (!this.store.boundPatient(session)) {
      const parent = log.session.parentSession && this.store.boundPatient(log.session.parentSession)
      if (parent) this.store.bindSession(session, parent, true)
      else if (log.inheritedEventCount > 0) throw new Error('分支会话的老人身份不明确，请新建照护会话后选择老人。')
      else if (hasInput) this.store.bindSession(session, this.store.defaultPatient(), true)
    }
    const patient = this.store.patientForSession(session)
    if (hasInput) this.store.bindSession(session, patient, true)
    return patient
  }
  private busy(session: string) {
    const agent = this.ctx.get('agents')?.get(session as any)
    return !!(agent && (agent.status === 'running' || agent.inbox.nextTurn.length || agent.inbox.nextStep.length))
  }
  private view(session: string, patient: string) {
    return {
      ...this.store.profile(patient),
      defaultPatientId: this.store.defaultPatient(),
      sessionMap: this.store.sessionMap(),
      roster: this.store.listPatients(),
      canChangePatient: !this.store.sessionLocked(session) && !this.busy(session),
    }
  }
  private async run(request: unknown, fn: (r: Record<string, any>, patient: string) => unknown) {
    const r = this.owner(request)
    try {
      const patient = await this.resolve(r.session_id)
      if (r.expected_patient_id && r.expected_patient_id !== patient) throw new Error('照护对象已切换，请刷新当前页面后重试。')
      return await fn(r, patient)
    }
    catch (error) { throw new RemoteError('gateway/bad-request', error instanceof z.ZodError ? error.issues[0]?.message || '请核对填写内容。' : (error as Error).message, {}) }
  }
  async read(request: unknown) { return this.run(request, (r, patient) => this.view(r.session_id, patient)) }
  async overview(request: unknown) {
    const r = this.owner(request)
    try {
      const parsed = requests.overview.parse(r)
      if (parsed.patient_id) this.store.setDefaultPatient(parsed.patient_id)
      const patient = parsed.patient_id ?? this.store.defaultPatient()
      return {
        ...this.store.profile(patient),
        defaultPatientId: this.store.defaultPatient(),
        sessionMap: this.store.sessionMap(),
        roster: this.store.listPatients(),
        canChangePatient: true,
      }
    } catch (error) {
      throw new RemoteError('gateway/bad-request', error instanceof z.ZodError ? error.issues[0]?.message || '请核对填写内容。' : (error as Error).message, {})
    }
  }
  async bindCareSession(request: unknown) {
    const r = this.owner(request)
    try {
      const parsed = requests.bindCareSession.parse(r)
      if (this.busy(parsed.session_id)) throw new Error('会话正在处理消息，请新建会话选择老人。')
      this.store.bindSession(parsed.session_id, parsed.patient_id)
      this.store.setDefaultPatient(parsed.patient_id)
      return this.view(parsed.session_id, parsed.patient_id)
    } catch (error) {
      throw new RemoteError('gateway/bad-request', error instanceof z.ZodError ? error.issues[0]?.message || '请核对填写内容。' : (error as Error).message, {})
    }
  }
  async review(request: unknown) {
    return this.run(request, (r, patient) => { this.store.review(patient, r.id, r.version, r.action, r.edit); return this.view(r.session_id, patient) })
  }
  async history(request: unknown) {
    return this.run(request, (r, patient) => this.store.history(patient, r.id).map(f => ({ ...f, origin: this.store.readSource(patient, f.sourceId) })))
  }
  async search(request: unknown) {
    return this.run(request, (r, patient) => ({ ...this.store.view(patient, r.query), sources: this.store.rankSources(patient, r.query) }))
  }
  async createPatient(request: unknown) {
    return this.run(request, (r, patient) => {
      const created = this.store.createPatient(r.patient)
      if (!this.store.sessionLocked(r.session_id) && !this.busy(r.session_id)) patient = this.store.bindSession(r.session_id, created.id)
      return { ...this.view(r.session_id, patient), createdPatient: { id: created.id, displayName: created.displayName },
        notice: patient === created.id ? '档案已创建，可录入病史、药单和监测记录。' : `已创建 ${created.displayName} 的档案。当前对话仍属于原老人，新建照护会话即可使用新档案。` }
    })
  }
  async updatePatient(request: unknown) {
    return this.run(request, (r, patient) => { this.store.updatePatient(patient, r.version, r.patient); return this.view(r.session_id, patient) })
  }
  async selectPatient(request: unknown) {
    return this.run(request, (r) => {
      if (this.busy(r.session_id)) throw new Error('会话正在处理消息，请新建会话选择老人。')
      this.store.bindSession(r.session_id, r.patient_id)
      this.store.setDefaultPatient(r.patient_id)
      return this.view(r.session_id, r.patient_id)
    })
  }
  async addRecord(request: unknown) {
    return this.run(request, (r, patient) => { this.store.addRecord(patient, r.record); return this.view(r.session_id, patient) })
  }
  async careRead(request: unknown) { return this.run(request, (r, patient) => this.care.read(patient, r.date)) }
  async careSave(request: unknown) {
    return this.run(request, (r, patient) => { this.care.save(patient, r.item); return this.care.read(patient, r.date) })
  }
  async careDose(request: unknown) {
    return this.run(request, (r, patient) => { this.care.recordDose(patient, r.dose); return this.care.read(patient, r.dose.date) })
  }
  async careComplete(request: unknown) {
    return this.run(request, (r, patient) => { this.care.complete(patient, r.completion); return this.care.read(patient, r.completion.date) })
  }
  async careRetract(request: unknown) {
    return this.run(request, (r, patient) => { this.care.retract(patient, r.id, r.version, r.actor); return this.care.read(patient, r.date) })
  }
  async careHistory(request: unknown) { return this.run(request, (r, patient) => this.care.history(patient, r.id)) }
}
