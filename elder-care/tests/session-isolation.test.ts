import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { MemoryStore } from '../src/memory-store.ts'
import { CareStore } from '../src/care-store.ts'
import { CareMemory, REMOTE_METHODS } from '../src/memory-service.ts'

function createBackend() {
  const store = new MemoryStore(':memory:')
  const care = new CareStore(store)
  const elderA = store.createPatient({ displayName: '张爷爷', sex: '男', age: 79 }).id
  const elderB = store.createPatient({ displayName: '李奶奶', sex: '女', age: 76 }).id
  store.setDefaultPatient(elderA)
  const service = Object.create(CareMemory.prototype) as CareMemory
  Object.defineProperty(service, 'ctx', {
    value: {
      invocation: { peer: { principal: { kind: 'owner' } } },
      sessionQuery: { readSession: async () => ({ events: [], session: {}, inheritedEventCount: 0 }) },
      get: () => undefined,
    },
  })
  service.store = store
  service.care = care
  return { store, care, service, elderA, elderB }
}

function loadClientHarness(service: CareMemory) {
  let client: any
  const storage = new Map<string, string>()
  const styles: Array<{ dataset: Record<string, string>; textContent: string; remove: () => void }> = []
  const document = {
    body: {
      dataset: {} as Record<string, string>,
      style: { setProperty() {}, removeProperty() {} },
    },
    head: { appendChild: (el: any) => styles.push(el) },
    createElement: () => {
      const el: any = { dataset: {}, textContent: '', remove: () => { const i = styles.indexOf(el); if (i >= 0) styles.splice(i, 1) } }
      return el
    },
    querySelectorAll: () => [],
  }
  const React = {
    createElement: (type: any, props: any, ...children: any[]) => ({ type, props: { ...props, children } }),
    useState: (initial: any) => [typeof initial === 'function' ? initial() : initial, () => {}],
    useMemo: (fn: any) => fn(),
    useRef: (initial: any) => ({ current: initial }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useSyncExternalStore: (_sub: any, get: any) => get(),
    Fragment: 'fragment',
  }
  const window = {
    __ModuleLoader__: {
      load: (def: any) => {
        client = def.factory((name: string) => (name === 'react' ? React : {}))
      },
    },
    CSS: { escape: (s: string) => s },
    localStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => { storage.set(k, String(v)) },
      removeItem: (k: string) => { storage.delete(k) },
    },
  }
  runInNewContext(readFileSync(new URL('../ui/client.js', import.meta.url), 'utf8'), { window, document, setTimeout, clearTimeout })

  const sessionListeners = new Set<() => void>()
  const workspaceListeners = new Set<() => void>()
  const sessionsState: { ids: string[]; byId: Record<string, any>; phase: string } = {
    phase: 'ready',
    ids: ['norm-1'],
    byId: {
      'norm-1': {
        id: 'norm-1',
        title: '日常技术问答',
        blank: false,
        updatedAt: 100,
        retainedBy: { mainView: 1 },
        projectionValues: { agentPreset: 'standard' },
      },
    },
  }
  const workspacesState = {
    items: [{ workspaceId: 'ws-1', path: '/workspace', sessionIds: ['norm-1'] }],
    archivedSessionIds: [] as string[],
  }
  let createdSeq = 0
  let clock = 200
  const setMainView = (targetId: string) => {
    for (const row of Object.values(sessionsState.byId)) {
      row.retainedBy = row.id === targetId ? { mainView: 1 } : {}
    }
    for (const fn of sessionListeners) fn()
  }
  const sessions = {
    list: {
      getSnapshot: () => sessionsState,
      subscribe: (fn: () => void) => { sessionListeners.add(fn); return () => sessionListeners.delete(fn) },
    },
    create: async (opts: { workspaceId?: string; agentPreset?: string } = {}) => {
      const id = `session-gen-${++createdSeq}`
      const preset = opts.agentPreset ?? 'standard'
      sessionsState.ids.unshift(id)
      sessionsState.byId[id] = {
        id,
        title: '',
        blank: true,
        updatedAt: ++clock,
        retainedBy: {},
        projectionValues: { agentPreset: preset },
      }
      workspacesState.items[0].sessionIds.push(id)
      for (const fn of sessionListeners) fn()
      return id
    },
    scope: () => undefined,
  }
  const workspaces = {
    list: {
      getSnapshot: () => workspacesState,
      subscribe: (fn: () => void) => { workspaceListeners.add(fn); return () => workspaceListeners.delete(fn) },
    },
  }
  const uiWorkspace: any = {
    openSession: (id: string) => setMainView(id),
    startSession: (workspaceId?: string, options?: { agentPreset?: string }) => {
      void sessions.create({ workspaceId, agentPreset: options?.agentPreset ?? 'standard' }).then(id => setMainView(id))
    },
    archiveSession: async (id: string) => {
      if (!workspacesState.archivedSessionIds.includes(id)) workspacesState.archivedSessionIds.push(id)
      for (const fn of workspaceListeners) fn()
    },
  }

  let mountedDescriptors: any[] = []
  const remoteCareMemory: Record<string, (req: any) => Promise<any>> = {}
  for (const method of REMOTE_METHODS) {
    remoteCareMemory[method] = async (req: any) => {
      try {
        const value = await (service as any)[method](JSON.parse(JSON.stringify(req)))
        return { ok: true, value: JSON.parse(JSON.stringify(value)) }
      } catch (error: any) {
        return { ok: false, error: { message: error.message } }
      }
    }
  }
  const effects: Array<() => any> = []
  const presetSelectCalls: Array<{ sessionId: string; preset: string }> = []
  const slots = new Map<string, any>()
  const ctx: any = {
    sessions,
    workspaces,
    uiWorkspace,
    locale: { preference: 'zh', setLocale() {} },
    remote: {
      $mount: async ({ descriptors }: any) => { mountedDescriptors = descriptors; return () => {} },
      agentPresets: { select: async (sessionId: string, preset: string) => { presetSelectCalls.push({ sessionId, preset }) } },
    },
    get: (name: string) => {
      if (name === 'remote.careMemory') return remoteCareMemory
      if (name === 'sessions') return sessions
      if (name === 'workspaces') return workspaces
      if (name === 'uiWorkspace') return uiWorkspace
      return undefined
    },
    effect: (fn: () => any) => {
      const res = fn()
      effects.push(res)
      return res
    },
    slots: {
      inject: (_name: string, install: any) => install(),
      register: (config: any, component: any) => slots.set(config.name, { config, component }),
    },
  }

  const ready = async () => {
    client.apply(ctx)
    await Promise.all(effects.filter(e => typeof e?.then === 'function'))
  }
  const dispose = async () => {
    for (const eff of effects) {
      const fn = await eff
      if (typeof fn === 'function') await fn()
    }
  }

  const currentMain = () => Object.values(sessionsState.byId).find((r: any) => r.retainedBy?.mainView)?.id
  return { client, storage, document, styles, sessionsState, workspacesState, uiWorkspace, mountedDescriptors: () => mountedDescriptors, presetSelectCalls, currentMain, ready, dispose }
}

test('前端与后端 careMemory RPC 方法清单严格一致，且按老人过滤彻底隔离普通会话与其他老人会话', async () => {
  const b = createBackend()
  const h = loadClientHarness(b.service)
  try {
    await h.ready()
    assert.deepEqual(Array.from(h.mountedDescriptors()).map((d: any) => d.method).sort(), [...REMOTE_METHODS].sort())

    const listState = {
      ids: ['norm-1', 'care-a-1', 'care-a-blank', 'care-b-1', 'sub-a-1', 'arch-a-1'],
      byId: {
        'norm-1': { id: 'norm-1', blank: false, updatedAt: 500, projectionValues: { agentPreset: 'standard' } },
        'care-a-1': { id: 'care-a-1', title: '张爷爷血压咨询', blank: false, updatedAt: 300, projectionValues: { agentPreset: 'care-lead' } },
        'care-a-blank': { id: 'care-a-blank', title: '', blank: true, updatedAt: 400, projectionValues: { agentPreset: 'care-lead' } },
        'care-b-1': { id: 'care-b-1', title: '李奶奶饮食咨询', blank: false, updatedAt: 450, projectionValues: { agentPreset: 'care-lead' } },
        'sub-a-1': { id: 'sub-a-1', origin: 'subagent', parentId: 'care-a-1', blank: false, updatedAt: 480, projectionValues: { agentPreset: 'care-lead' } },
        'arch-a-1': { id: 'arch-a-1', title: '已归档对话', blank: false, updatedAt: 490, projectionValues: { agentPreset: 'care-lead' } },
      },
    }
    const sessionMap = {
      'norm-1': b.elderA, // 即使异常出现在映射中，因不是 care-lead 也绝不混入照护助手
      'care-a-1': b.elderA,
      'care-a-blank': b.elderA,
      'care-b-1': b.elderB,
      'sub-a-1': b.elderA,
      'arch-a-1': b.elderA,
    }
    const forA = Array.from(h.client.sessionsForElder(listState, sessionMap, ['arch-a-1'], b.elderA, 'care-a-1'))
    assert.deepEqual(forA.map((r: any) => r.id), ['care-a-1'])

    const forAWithBlankOpen = Array.from(h.client.sessionsForElder(listState, sessionMap, ['arch-a-1'], b.elderA, 'care-a-blank'))
    assert.deepEqual(forAWithBlankOpen.map((r: any) => r.id), ['care-a-blank', 'care-a-1'])

    const forB = Array.from(h.client.sessionsForElder(listState, sessionMap, ['arch-a-1'], b.elderB, 'care-b-1'))
    assert.deepEqual(forB.map((r: any) => r.id), ['care-b-1'])
  } finally {
    await h.dispose()
    b.store.close()
  }
})

test('进入照护助手后新建会话不退出照护模式，切换老人自动切换各自独立会话，仅点退出才返回普通 dsh', async () => {
  const b = createBackend()
  const h = loadClientHarness(b.service)
  try {
    await h.ready()
    const runtime = h.client.__careRuntime()

    // 1. 从普通 dsh 会话 norm-1 进入养老照护助手：norm-1 不被改写、不被绑定到老人数据库
    assert.equal(h.currentMain(), 'norm-1')
    await runtime.enter('norm-1')
    const firstCareA = h.currentMain()!
    assert.notEqual(firstCareA, 'norm-1')
    assert.equal(h.sessionsState.byId['norm-1'].projectionValues.agentPreset, 'standard')
    assert.equal(b.store.boundPatient('norm-1'), undefined)
    assert.equal(b.store.boundPatient(firstCareA), b.elderA)
    assert.equal(h.storage.get('care-ui.active'), '1')
    assert.ok(h.document.body.dataset.care)

    // 模拟在张爷爷的首个会话里发送过消息并锁定该会话
    h.sessionsState.byId[firstCareA].blank = false
    h.sessionsState.byId[firstCareA].title = '张爷爷用药核查'
    b.store.bindSession(firstCareA, b.elderA, true)

    // 2. 在照护助手内触发 dsh 全局“新建会话”（例如点击左上角新会话或按 Ctrl+N）：
    //    绝不退出照护助手，而是为张爷爷新建独立 care-lead 会话！
    h.uiWorkspace.startSession()
    await new Promise(r => setTimeout(r, 20))
    const secondCareA = h.currentMain()!
    assert.notEqual(secondCareA, firstCareA)
    assert.equal(h.sessionsState.byId[secondCareA].projectionValues.agentPreset, 'care-lead')
    assert.equal(b.store.boundPatient(secondCareA), b.elderA)
    assert.equal(h.storage.get('care-ui.active'), '1')
    assert.ok(h.document.body.dataset.care)

    // 模拟第二个会话也发送了消息并锁定
    h.sessionsState.byId[secondCareA].blank = false
    h.sessionsState.byId[secondCareA].title = '张爷爷血压咨询'
    b.store.bindSession(secondCareA, b.elderA, true)

    // 3. 在已锁定会话上直接切换到李奶奶：不报错，自动为李奶奶开启她自己的独立照护会话
    await runtime.switchElder(b.elderB)
    const firstCareB = h.currentMain()!
    assert.notEqual(firstCareB, firstCareA)
    assert.notEqual(firstCareB, secondCareA)
    assert.equal(b.store.boundPatient(firstCareB), b.elderB)
    assert.equal(b.store.boundPatient(firstCareA), b.elderA)
    assert.equal(b.store.boundPatient(secondCareA), b.elderA)

    // 李奶奶侧边栏只看到李奶奶的会话，看不到张爷爷或普通 dsh 的会话
    const mapAfterSwitch = b.store.sessionMap()
    const listB = Array.from(h.client.sessionsForElder(h.sessionsState, mapAfterSwitch, [], b.elderB, firstCareB))
    assert.deepEqual(listB.map((r: any) => r.id), [firstCareB])

    // 切回张爷爷：自动回到张爷爷最近的照护会话，侧边栏只保留张爷爷的 2 条历史记录
    await runtime.switchElder(b.elderA)
    assert.equal(h.currentMain(), secondCareA)
    const listA = Array.from(h.client.sessionsForElder(h.sessionsState, b.store.sessionMap(), [], b.elderA, secondCareA))
    assert.deepEqual(listA.map((r: any) => r.id), [secondCareA, firstCareA])

    // 4. 只有显式点击退出时，才退出照护助手回到普通 dsh 会话 norm-1，且不破坏任何照护会话的 preset
    runtime.leave(secondCareA)
    assert.equal(h.storage.get('care-ui.active'), '0')
    assert.equal(h.document.body.dataset.care, undefined)
    assert.equal(h.currentMain(), 'norm-1')
    assert.equal(h.presetSelectCalls.length, 0)
    assert.equal(h.sessionsState.byId[firstCareA].projectionValues.agentPreset, 'care-lead')
    assert.equal(h.sessionsState.byId[secondCareA].projectionValues.agentPreset, 'care-lead')
    assert.equal(h.sessionsState.byId[firstCareB].projectionValues.agentPreset, 'care-lead')

    // 普通 dsh 模式下，动态过滤样式隐藏所有照护会话，互不串场
    const filterTag = h.styles.find(s => s.dataset.plugin === 'dsh-elder-care-session-filter')
    assert.ok(filterTag)
    assert.match(filterTag!.textContent, new RegExp(`session:${firstCareA}`))
    assert.match(filterTag!.textContent, new RegExp(`session:${firstCareB}`))
    assert.doesNotMatch(filterTag!.textContent, /session:norm-1/)
  } finally {
    await h.dispose()
    b.store.close()
  }
})
