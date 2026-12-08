import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

// 使用实际客户端模块和对话节点渲染答案，验证用户看到的内容。
function answerView(args: object, isError = false) {
  let client: any
  const slots = new Map<string, any>()
  const React = {
    createElement: (type: any, props: any, ...children: any[]) => ({ type, props: { ...props, children } }),
    useState: (initial: any) => [initial, () => {}], useMemo: (fn: any) => fn(),
  }
  const window = {
    __ModuleLoader__: { load: (definition: any) => { client = definition.factory((name: string) => name === 'react' ? React : {}) } },
    localStorage: { removeItem() {} },
  }
  runInNewContext(readFileSync(new URL('../ui/client.js', import.meta.url), 'utf8'), { window })
  client.apply({
    effect: () => () => {}, locale: { preference: 'zh' },
    slots: { inject: (_name: string, install: any) => install(), register: (config: any, component: any) => slots.set(config.name, component) },
  })
  const component = slots.get('conversation.chat.turnTail')
  const node = component({ sessionId: 's1', turn: { turn: 1 },
    useSessions: (select: any) => select({ byId: { s1: { projectionValues: { agentPreset: 'care-lead' } } } }),
    useChat: (select: any) => select({ nodes: { byKey: { call: { kind: 'tool-call', anchorSeq: 2, location: { turn: { turn: 1 } },
      data: { root: { kind: 'tool-result', isError, call: { name: 'present_care_answer', argsRaw: JSON.stringify(args) } } } } } } }),
    ask() {},
  })
  const expand = (element: any): any => {
    if (element == null || typeof element !== 'object') return element
    if (Array.isArray(element)) return element.map(expand)
    if (typeof element.type === 'function') return expand(element.type(element.props))
    return { type: element.type, props: { ...element.props, children: expand(element.props.children) } }
  }
  return JSON.stringify(expand(node))
}

test('档案查询直接呈现正文和事实条目，不展示无关建议栏目', () => {
  const view = answerView({ mode: 'direct', level: 'info', headline: '档案概览', summary: '档案中老人 A 为 78 岁男性。',
    details: ['疾病记录：心房颤动、高血压。', '用药记录：华法林、氨氯地平。'],
    reasons: [{ text: '不应出现在查询中的医学解释', evidence: [1] }], actions: ['不应出现的照护动作'],
    warnings: ['不应出现的药物警告'], needs_doctor: ['不应出现的停改药事项'], no_evidence: ['未被问到的问题'],
    evidence: [{ title: '与查询无关的医学资料', source: '测试' }],
  })
  assert.match(view, /78 岁男性/)
  assert.match(view, /心房颤动、高血压/)
  assert.match(view, /care-direct/)
  assert.doesNotMatch(view, /为什么|可以这样做|需要医生或药师决定|不应出现|未被问到|与查询无关/)
})
test('风险核查卡片简洁直答正文与必要提醒，不展示为什么、可以这样做、需要医生决定等冗杂栏目', () => {
  const view = answerView({ mode: 'guidance', level: 'caution', headline: '奶制品怎么选', summary: '温舒化奶和原味酸奶可以喝，普通纯牛奶先别喝。',
    details: ['能喝：温舒化奶、原味酸奶。', '别喝：普通纯牛奶（容易腹泻）。'],
    warnings: ['正在服华法林，新增药物前先问医生。'],
    reasons: [{ text: '不应再在主卡片渲染的为什么板块', evidence: [1] }],
    actions: ['不应在非急症渲染的可以这样做板块'],
    needs_doctor: ['不应渲染的给医生决定板块'],
    no_evidence: ['不应渲染的未找到依据板块'],
    evidence: [{ title: '过往饮食记录', source: '历史会话', quote: '喝普通纯牛奶会拉肚子，但喝温舒化奶和酸奶没事。' }] })
  assert.match(view, /奶制品怎么选/)
  assert.match(view, /温舒化奶和原味酸奶可以喝/)
  assert.match(view, /能喝：温舒化奶/)
  assert.match(view, /正在服华法林/)
  assert.doesNotMatch(view, /为什么|可以这样做|需要医生或药师决定|目前没有找到依据|不应再在主卡片|不应渲染/)
})
test('急症优先于直接回答模式，执行失败的答复不展示', () => {
  const args = { mode: 'direct', level: 'emergency', headline: '立即就医', summary: '测试急症呈现。', warnings: ['必要的警示'] }
  const view = answerView(args)
  assert.match(view, /care-level-emergency/)
  assert.match(view, /tel:120/)
  assert.match(view, /必要的警示/)
  assert.equal(answerView(args, true), 'null')
})
