import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { patientForAgent } from './memory-service.ts'
export const name = 'care-memory-tools'
export const inject = ['tools', 'careMemory']
const output = { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] }
export function apply(ctx: Context) {
  ctx.tools.register(defineTool({ name: 'search_patient_memory',
    description: '检索同一老人的跨会话记忆（含 DPM-Pack 实体图多跳、步进边际选证与 100% 原文可溯源片段打包），返回已确认和用户确认的报告、待确认报告、时间适用性、显式更正冲突、核验问题、dpmPack 跨会话原文片段以及用户原话来源 ID。报告不是医学确诊；风险识别应考虑当前待确认症状。',
    parameters: {
      query: { type: 'string', description: '当前问题、任务或中文关键词，支持自然语言跨会话多跳查询' },
      type: { type: 'string', description: '可选类别，如用药、过敏、症状' },
      budget_tokens: { type: 'number', description: '可选，dpmPack 跨会话原文片段的参考 token 预算上限（默认 500，范围 100–2000）' },
    }, output,
    async execute(args, exec) {
      const patient = patientForAgent(ctx.careMemory.store, exec.agent)
      const q = args.query ?? ''
      return JSON.stringify({
        ...ctx.careMemory.store.view(patient, q, args.type, 12, { budgetTokens: args.budget_tokens ?? 500 }),
        sources: ctx.careMemory.store.rankSources(patient, q),
      })
    },
  }))
  ctx.tools.register(defineTool({ name: 'propose_patient_memory',
    description: '登记用户原话中的新情况（自动三层分流：1. 日常饮食/喝水/晒太阳/散步等一次性起居自动记入今日照护记录，不进长期档案、无需确认；2. 明确的饮食耐受、疫苗接种、检查预约、长期习惯自动记入老人档案生效；3. 仅过敏、处方用药增减停换、疾病诊断、急性症状或覆盖旧记录冲突时记为待确认）。必须引用真实存在的 source_id 与原样字面子串 source_quote；更正旧记录时填 supersedes。返回结果中的 disposition 与 status 表明实际落点，请如实告知家属，不要把已自动保存的记录说成待确认。',
    parameters: {
      type: { type: 'string', required: true, description: '类别，如：饮食、活动、饮水、睡眠、饮食耐受、检查预约、预防接种、生活方式、照护需求、监测、用药、过敏、疾病、症状' },
      content: { type: 'string', required: true },
      source_id: { type: 'string', required: true }, source_quote: { type: 'string', required: true },
      valid_from: { type: 'string', description: '开始或预约日期 YYYY-MM-DD，不知道则不填' }, valid_to: { type: 'string', description: '结束日期 YYYY-MM-DD，不知道则不填' },
      supersedes: { type: 'string', description: '明确更正的原记录编号，不能仅根据语义相似猜测' },
    }, output,
    async execute(args, exec) {
      const patient = patientForAgent(ctx.careMemory.store, exec.agent)
      const res = ctx.careMemory.store.ingestConversationFact(patient, {
        type: args.type, content: args.content, sourceId: args.source_id,
        sourceQuote: args.source_quote, validFrom: args.valid_from, validTo: args.valid_to, supersedes: args.supersedes,
      }, ctx.careMemory.care)
      return JSON.stringify({ ...(res.fact ?? res.entry ?? {}), disposition: res.disposition, status: res.status, memory_revision: res.memoryRevision })
    },
  }))
  ctx.tools.register(defineTool({ name: 'read_memory_source', description: '读取记忆的原始来源、原话、会话编号、事件序号和内容哈希。',
    parameters: { source_id: { type: 'string', required: true } }, output,
    async execute(args, exec) { const patient = patientForAgent(ctx.careMemory.store, exec.agent); return JSON.stringify(ctx.careMemory.store.readSource(patient, args.source_id)) },
  }))
}
