import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { QGHY_REMOTE_METHODS } from '../src/qghy-service.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

function loadClientExports(hooks: { effect?: (fn: () => void) => void; interval?: (fn: () => Promise<void>) => void; observe?: (get: () => any) => void } = {}) {
  const code = readFileSync(join(ROOT, 'ui', 'client.js'), 'utf8')
  let loaded: any = null
  const sandbox: any = {
    window: {
      __ModuleLoader__: {
        load(def: any) {
          loaded = def
        },
      },
      localStorage: { getItem: () => null, setItem: () => {} },
    },
    document: {
      body: { dataset: {} }, head: { appendChild() {} },
      createElement: () => ({ dataset: {}, remove() {} }), querySelectorAll: () => [],
    },
    setTimeout,
    clearTimeout,
    setInterval: hooks.interval,
    clearInterval: () => {},
  }
  vm.runInNewContext(code, sandbox, { filename: 'qghy-care/ui/client.js' })
  assert.ok(loaded, 'client.js 必须调用 window.__ModuleLoader__.load')
  assert.equal(loaded.id, 'dsh-qghy-care')
  const fakeReact = {
    createElement: () => null,
    Fragment: Symbol('Fragment'),
    useEffect: hooks.effect ?? (() => {}),
    useLayoutEffect: () => {},
    useMemo: (fn: any) => fn(),
    useRef: () => ({ current: null }),
    useState: (v: any) => [v, () => {}],
    useSyncExternalStore: (_sub: any, get: any) => {
      hooks.observe?.(get)
      return get()
    },
  }
  const mod = loaded.factory((id: string) => (id === 'react' ? fakeReact : {}))
  return mod
}

test('前端 qghyCare RPC 方法清单与后端完全一致，且会话列表严格隔离老人与 preset', () => {
  const mod = loadClientExports()
  assert.deepEqual([...mod.QGHY_METHODS].sort(), [...QGHY_REMOTE_METHODS].sort())

  const listState = {
    ids: ['q1', 'q2', 'q3', 'care1', 'norm1', 'sub1', 'arch1'],
    byId: {
      q1: { id: 'q1', updatedAt: 100, blank: false, projectionValues: { agentPreset: 'qghy-companion' } },
      q2: { id: 'q2', updatedAt: 200, blank: true, projectionValues: { agentPreset: 'qghy-companion' } },
      q3: { id: 'q3', updatedAt: 300, blank: false, projectionValues: { agentPreset: 'qghy-companion' } },
      care1: { id: 'care1', updatedAt: 400, blank: false, projectionValues: { agentPreset: 'care-lead' } },
      norm1: { id: 'norm1', updatedAt: 500, blank: false, projectionValues: { agentPreset: 'standard' } },
      sub1: { id: 'sub1', parentId: 'q1', origin: 'subagent', updatedAt: 600, projectionValues: { agentPreset: 'qghy-health' } },
      arch1: { id: 'arch1', updatedAt: 700, blank: false, projectionValues: { agentPreset: 'qghy-companion' } },
    },
  }
  const sessionMap = { q1: 'e1', q2: 'e1', q3: 'e2', arch1: 'e1' }
  const rows = mod.sessionsForQghyElder(listState, sessionMap, ['arch1'], 'e1', 'q2')
  assert.deepEqual(Array.from(rows, (r: any) => r.id), ['q2', 'q1'])
})

test('直接打开指定会话、切换老人时的延迟提醒、建档后空会话复用', async () => {
  let dock: any
  let poll!: () => Promise<void>
  let read!: () => any
  const effects: Array<() => void> = []
  const mod = loadClientExports({
    effect: fn => effects.push(fn),
    observe: get => { read = get },
    interval: fn => { poll = fn },
  })
  const list = { ids: [] as string[], byId: {} as Record<string, any> }
  const add = (id: string, blank = false) => {
    list.ids.push(id)
    list.byId[id] = { id, blank, updatedAt: list.ids.length, projectionValues: { agentPreset: 'qghy-companion' } }
    return id
  }
  add('sa')
  add('sb')
  const elders = [{ id: 'a', name: '甲' }, { id: 'b', name: '乙' }]
  const sessionMap: Record<string, string> = { sa: 'a', sb: 'b' }
  const pending = { id: 'r1', elderId: 'a', time: '08:00', content: '甲的提醒' }
  const delayed = Promise.withResolvers<void>()
  let polls = 0
  const api = {
    async listElders() {
      return { ok: true, value: { elders: [...elders], defaultElderId: 'b', sessionMap: { ...sessionMap } } }
    },
    async selectElder(req: any) {
      sessionMap[req.session_id] = req.elder_id
      return { ok: true }
    },
    async pollReminders(req: any) {
      assert.equal(req.consume, false)
      assert.equal(req.elder_id, 'a')
      if (++polls === 2) await delayed.promise
      return { ok: true, value: { triggered: [pending] } }
    },
  }
  mod.apply({
    effect: (fn: () => any) => fn(),
    remote: { $mount: async () => () => {} },
    get: (key: string) => key === 'remote.qghyCare' ? api : undefined,
    slots: {
      inject: (_: string, fn: () => any) => fn(),
      register: (slot: any, fn: any) => { if (slot.id === 'qghy') dock = fn },
    },
    sessions: { list: { getSnapshot: () => list, subscribe() {} }, create: async () => add('new' + list.ids.length, true) },
    uiWorkspace: { openSession() {} },
    workspaces: { list: { getSnapshot: () => ({ archivedSessionIds: [] }), subscribe() {} } },
  })
  const runtime = mod.__qghyRuntime()
  await runtime.enter('sa')
  dock({ sessionId: 'sa', useSessions: (fn: any) => fn(list), useSession: (fn: any) => fn({ blank: false }) })
  for (const effect of effects) effect()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(read().activeElderId, 'a')
  assert.equal(read().dueBanner[0].id, pending.id)
  const inFlight = poll()
  await runtime.switchElder('b')
  assert.equal(read().sessionId, 'sb')
  assert.equal(read().dueBanner.length, 0)
  delayed.resolve()
  await inFlight
  assert.equal(polls, 2)
  assert.equal(read().dueBanner.length, 0)
  elders.push({ id: 'c', name: '丙' })
  await runtime.switchElder('c', { refreshList: true })
  assert.equal(read().sessionMap[read().sessionId], 'c')
  await runtime.newChat()
  assert.equal(read().sessionId, 'new2')
  assert.equal(list.ids.length, 3)
  assert.equal(read().error, '')
})
