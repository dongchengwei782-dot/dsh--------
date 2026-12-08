// 呈现答复工具：主智能体用它把最终答复交给界面，而不是写一大段文字。
// 答复被拆成结构化字段（结论级别、理由、依据、需医生决定的事项、待确认的新情况……），
// 界面插件（ui/client.js）读取这次调用的参数，渲染成答复卡片、右侧依据栏和急症横幅。
// 调用后本轮直接结束，主智能体不用再补一句话。
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { patientForAgent } from './memory-service.ts'

export const name = 'care-present-answer'
export const inject = ['tools', 'careMemory']

const textList = (description: string) => ({ type: 'array', items: { type: 'string' }, description }) as const

export function apply(ctx: Context) {
  ctx.tools.register(defineTool({
    name: 'present_care_answer',
    description:
      '把最终答复清晰、简短、正面展示给老人或家属。所有面向用户的答复都必须通过本工具给出，调用后本轮自动结束。'
      + '正面直接回答用户这一次问的问题，严禁罗列无关病史、无关药物或“资料库未覆盖”等套话。'
      + '支撑本次答复的医学资料原句或跨会话用户原话，统一填入 evidence（界面自动展示在右侧依据栏），正文中不写依据编号。'
      + '所有文字内容里不要出现英文双引号和换行；引用原话时用「」。',
    parameters: {
      mode: {
        type: 'string', enum: ['direct', 'guidance'],
        description: 'direct：直接文字回答（档案查询、历史医嘱/预约/疫苗/饮食偏好回忆、记忆登记等优先使用）；guidance：存在明确用药风险或安全警示需带醒目标题栏呈现时使用。',
      },
      level: {
        type: 'string',
        enum: ['info', 'caution', 'emergency'],
        required: true,
        description: '结论级别：info 一般回答；caution 当前问题存在明确用药/医疗风险需谨慎；emergency 出现急症警示，需立即就医或拨打 120。',
      },
      headline: { type: 'string', required: true, description: '简短标题，16 字以内，直接点明结论。' },
      summary: { type: 'string', required: true, description: '一至三句通俗中文正面回答用户当前问题。若还填写了 details，summary 只写一句总括结论，绝不与 details 重复。不要延伸无关建议。' },
      details: textList('按需填写的简短要点（最多 2 至 4 条），仅在需要分清“能喝/不能喝”或几项具体准备事项时使用；单段话能说清就不填。'),
      evidence: {
        type: 'array',
        description: '展示在界面右侧「本次答复依据」栏的原话或医学资料依据（可填跨会话历史原话或子智能体检索到的医学资料原句，绝不凭空编造）。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            title: { type: 'string', required: true, description: '简短依据标题，例如：过往就诊口述记录、华法林用药信息' },
            source: { type: 'string', required: true, description: '出处，例如：历史会话记录（2026-11-27）、NHS、DailyMed' },
            version: { type: 'string', description: '可选，版本或日期' },
            quote: { type: 'string', description: '原句摘录（只写句子本身，不加外层引号）' },
          },
        },
      },
      memory_revision: { type: 'integer', description: '最近读取的档案或记忆版本。非急症答复必填。' },
      profile_facts: textList('本次实际用到的当前适用已确认记录编号（如 f4@版本）；与当前问题无关的记录不要填，尚未生效的未来预约也无需填入此项。'),
      warnings: textList('仅在当前问题确实存在直接安全风险（如合用禁忌出血风险、急症警示）时填写 1 至 2 句简短提醒；普通咨询留空。'),
      actions: textList('仅在 level=emergency 急症时填写去医院前后的紧急处置步骤；非急症留空。'),
      new_facts: {
        type: 'array',
        description: '用户在本次对话里新说的情况（系统自动按风险分流：日常饮食/晒太阳等自动入今日照护记录；明确的饮食耐受/预约/疫苗自动入老人档案；仅过敏/用药调整/疾病/症状记为待确认）。若本轮已用 propose_patient_memory 登记过也可填入用于右侧栏回显，系统自动幂等去重。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            type: { type: 'string', required: true, description: '类别：饮食、活动、饮食耐受、检查预约、预防接种、生活方式、监测、用药、过敏、疾病、症状 等' },
            content: { type: 'string', required: true },
            source_quote: { type: 'string', description: '支持该记录的用户原话原样摘录；必须与用户原话字面一致。' },
            source_id: { type: 'string', description: '可选，search_patient_memory 返回的用户来源编号；不填时只匹配当前会话最近的用户原话。' },
          },
        },
      },
      follow_up: {
        type: 'object',
        additionalProperties: false,
        description: '只有缺少信息导致无法回答当前问题时才追问，一次一个问题。能够直接回答的档案查询和记忆登记不附加例行健康追问。options 给出 2 到 4 个可选回答。',
        properties: {
          question: { type: 'string', required: true },
          options: { type: 'array', items: { type: 'string' } },
        },
      },
      safety_rule: { type: 'string', description: 'level 为 emergency 时填写触发的警示，例如：服用抗凝药期间出现黑便' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, exec) {
      const store = ctx.careMemory.store
      let patient: string
      try { patient = patientForAgent(store, exec.agent) }
      catch (error) {
        if (args.level !== 'emergency') throw error
        exec.concludeTurn()
        return '急症提示已展示；照护对象身份暂无法确认，未写入记忆。'
      }
      // 急症先呈现，不能被持久化或核验流程阻断。
      let validRefs = args.profile_facts ?? []
      if (args.level !== 'emergency') {
        if (args.memory_revision === undefined) throw new Error('请先读取档案或记忆，并填写 memory_revision。')
        const allFacts = store.facts(patient)
        // 若模型误将未来预约（尚未生效）填入 profile_facts，自动剔除避免无意义报错重试；真正过期/待确认/冲突仍严格拦截
        validRefs = validRefs.filter((ref: string) => {
          const found = allFacts.find(f => f.id === ref || `${f.id}@${f.version}` === ref)
          return !(found && ['已确认', '用户确认'].includes(found.status) && found.temporal === '尚未生效' && !found.conflict)
        })
        store.validateReferences(patient, validRefs, args.memory_revision)
      }
      try {
        for (const fact of args.new_facts ?? []) {
          const quote = fact.source_quote || fact.content
          const sources = store.sources(patient, quote, 30)
          const source = sources.find(s => fact.source_id ? s.id === fact.source_id : s.session_id === exec.agent?.id)
          if (source && !store.facts(patient).some(f => f.sourceId === source.id && f.type === fact.type && f.content === fact.content)) {
            store.ingestConversationFact(patient, { type: fact.type, content: fact.content, sourceId: source.id as string, sourceQuote: quote }, ctx.careMemory?.care)
          }
        }
        store.answer(patient, exec.agent?.id ?? 'unknown', exec.callId, validRefs)
      } catch (error) { ctx.logger.warn('答复记忆未完整保存：%s', String(error)) }
      exec.concludeTurn()
      return '答复已展示给用户，本轮结束。'
    },
  }))
}
