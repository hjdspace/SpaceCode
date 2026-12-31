import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

/**
 * 会话 JSONL 懒加载（hydrate）竞态回归测试。
 *
 * 背景 bug：selectSession 触发 fire-and-forget 的 hydrateSingleSession，
 * hydrateSessionsFromJsonl 完成后用 JSONL 快照**整体覆盖** session.messages。
 * 若用户在 hydrate 窗口内发送消息，刚追加的气泡会被覆盖丢失——遗留旧会话上
 * 表现为"我发送的消息变成了历史旧消息（你好）"。
 *
 * 修复：
 * 1. selectSession / hydrate 回写前检测 turn 进行中（processStatus starting/active）则跳过覆盖；
 * 2. hydrate 启动后新追加的消息按 role+content 去重后合并回重建结果；
 * 3. 重建消息保留 JSONL 原始时间戳（不再统一改成 Date.now()）。
 */

const mocks = vi.hoisted(() => ({
  getFullSession: vi.fn(),
  getSessionStatus: vi.fn().mockResolvedValue(undefined),
  listAllSessions: vi.fn().mockResolvedValue([]),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    claudeCode: mocks,
    image: null,
    trace: { event: vi.fn() },
    getCwd: vi.fn().mockResolvedValue(''),
    loadGuiSettings: vi.fn().mockResolvedValue({ success: true, data: null }),
    saveGuiSettings: vi.fn().mockResolvedValue({ success: true }),
    getEnv: vi.fn().mockResolvedValue(undefined),
    notifyEngineSourceChanged: vi.fn().mockResolvedValue(undefined),
  },
}))

function seedSession(id: string, extra: Record<string, unknown> = {}): void {
  localStorage.setItem('chat_sessions_v2', JSON.stringify([{
    id,
    title: 'legacy session',
    messages: [],
    createdAt: 1,
    updatedAt: 2,
    workingDirectory: 'D:/repo',
    processStatus: 'none',
    isTabOpen: true,
    lastActivityAt: 2,
    mode: 'code',
    ...extra,
  }]))
}

// 手动控制的异步闸门：替代原来 mock 内的 setTimeout 延迟，精确控制 hydrate 窗口，
// 不依赖真实定时器（并行全量跑时事件循环饥饿会让 30ms/60ms 的假设失效）。
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => { resolve = res })
  return { promise, resolve }
}

// 纯微任务冲刷：hydrate 续体在 getFullSession 兑现后全是微任务，
// 固定轮次即可排干，与机器负载无关。
async function flushMicrotasks(rounds = 50): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve()
}

describe('chatSession hydrate race protection', () => {
  // chatSession 模块级执行 useTaskManager()，要求 import 时已有 active Pinia，
  // 且模块图冷加载在并行全量跑时可能超过单测试 5s 超时——整个文件只导入一次。
  let useChatSessionStore: typeof import('../chatSession').useChatSessionStore

  beforeAll(async () => {
    setActivePinia(createPinia())
    ;({ useChatSessionStore } = await import('../chatSession'))
  })

  beforeEach(() => {
    localStorage.clear()
    // 每个用例换一个新 Pinia：store 实例状态（sessions、hydratedSessionIds 等）
    // 随 setup 重跑而完全重置，等效于原来的 resetModules，但无需重复加载模块图。
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('requests history from the session engine', async () => {
    seedSession('pi-session-1', { engineType: 'pi' })
    mocks.getFullSession.mockResolvedValue({
      engineType: 'pi',
      messages: [
        {
          type: 'user',
          uuid: 'u1',
          timestamp: '2026-10-20T03:21:00.000Z',
          message: { role: 'user', content: [{ type: 'text', text: 'pi history' }] },
        },
      ],
    })

    const store = useChatSessionStore()
    await store.selectSession('pi-session-1')
    await flushMicrotasks()

    expect(mocks.getFullSession).toHaveBeenCalledWith('D:\\repo', 'pi-session-1', 'pi')
    expect(store.sessions.find(s => s.id === 'pi-session-1')!.messages[0].content).toBe('pi history')
  })

  it('preserves messages appended while JSONL hydration is in flight', async () => {
    // JSONL 快照：历史"你好"（重复 + API 错误会被重试去重折叠成一条）
    const gate = deferred<{
      messages: unknown[]
    }>()
    mocks.getFullSession.mockImplementation(() => gate.promise)

    // seed 与建 store 之间不能有任何 await：store 创建时同步读 localStorage，
    // 若中间让出事件循环，上一次重试残留的 saveToStorage 节流转件可能写入脏数据。
    seedSession('race-1')
    const store = useChatSessionStore()

    // selectSession 内部 void hydrateSingleSession —— 挂起在 gate 上，竞态窗口完全受控
    await store.selectSession('race-1')
    // hydrate 窗口内用户发送消息（sendMessage 的 appendMessage 先于引擎启动）
    store.addMessage({ role: 'user', content: '写个贪吃蛇小游戏' }, 'race-1')

    // hydrate 完成：JSONL 快照到达
    gate.resolve({
      messages: [
        { type: 'user', uuid: 'u1', timestamp: '2026-08-20T11:33:53.117Z', message: { role: 'user', content: '你好' } },
        { type: 'assistant', uuid: 'a1', isApiErrorMessage: true, timestamp: '2026-08-20T11:36:22.870Z', message: { role: 'assistant', content: 'API Error: 401 Invalid token' } },
        { type: 'user', uuid: 'u2', timestamp: '2026-08-20T11:36:25.727Z', message: { role: 'user', content: '你好' } },
      ],
    })
    await flushMicrotasks()

    const msgs = store.sessions.find(s => s.id === 'race-1')!.messages
    const contents = msgs.map(m => m.content)
    expect(contents).toContain('写个贪吃蛇小游戏')
    expect(contents).toContain('你好')
    // 历史折叠为一条"你好" + 追加的一条新消息；401 错误与重复"你好"不重复出现
    expect(msgs).toHaveLength(2)
    expect(contents.filter(c => c === '你好')).toHaveLength(1)
  })

  it('skips JSONL overwrite while a turn is in flight (processStatus active)', async () => {
    mocks.getFullSession.mockResolvedValue({
      messages: [
        { type: 'user', uuid: 'u1', message: { role: 'user', content: 'history-only message' } },
      ],
    })

    seedSession('race-2', {
      messages: [{ id: 'm-live', role: 'user', content: '刚发送的消息', timestamp: 123 }],
    })
    const store = useChatSessionStore()

    // 模拟 turn 进行中：sendMessage 会同步把 processStatus 置为 'active'
    // （应用启动时持久化会话会被重置为 'none'，此处手动恢复运行时真实状态）
    store.sessions.find(s => s.id === 'race-2')!.processStatus = 'active'

    await store.selectSession('race-2')
    await flushMicrotasks()

    const msgs = store.sessions.find(s => s.id === 'race-2')!.messages
    // turn 进行中：本地消息是最新事实，JSONL 快照（滞后）不得覆盖
    expect(msgs).toHaveLength(1)
    expect(msgs[0].content).toBe('刚发送的消息')
  })

  it('restores historical messages with their original JSONL timestamps', async () => {
    mocks.getFullSession.mockResolvedValue({
      messages: [
        { type: 'user', uuid: 'u9', timestamp: '2026-08-20T11:33:53.117Z', message: { role: 'user', content: '你好' } },
      ],
    })

    seedSession('race-3')
    const store = useChatSessionStore()

    await store.selectSession('race-3')
    await flushMicrotasks()

    const msgs = store.sessions.find(s => s.id === 'race-3')!.messages
    expect(msgs).toHaveLength(1)
    expect(msgs[0].content).toBe('你好')
    // 不再伪装成"刚刚发送"——保留引擎写入的原始时间戳
    expect(msgs[0].timestamp).toBe(Date.parse('2026-08-20T11:33:53.117Z'))
  })

  it('keeps user images after JSONL hydration replaces the message list', async () => {
    mocks.getFullSession.mockResolvedValue({
      messages: [
        {
          type: 'user',
          uuid: 'u-img',
          timestamp: '2026-08-20T11:33:53.117Z',
          message: {
            role: 'user',
            content: [
              { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'zzz' } },
              { type: 'text', text: '@image:"cc799865-eb33-43d5-95f7-29a52e16f629" 如截图' },
            ],
          },
        },
      ],
    })

    seedSession('img-session')
    const store = useChatSessionStore()

    await store.selectSession('img-session')
    await flushMicrotasks()

    const msg = store.sessions.find(s => s.id === 'img-session')!.messages[0]
    expect(msg.imageAttachments).toHaveLength(1)
    expect(msg.imageAttachments![0]).toMatchObject({
      id: 'cc799865-eb33-43d5-95f7-29a52e16f629',
      previewUrl: 'data:image/png;base64,zzz',
    })
  })

  it('does not drop restored history when appending new messages past the 500 cap', async () => {
    const history = Array.from({ length: 502 }, (_, i) => ({
      type: 'user',
      uuid: `u-${i}`,
      timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
      message: { role: 'user', content: `u-${i}` },
    }))
    mocks.getFullSession.mockResolvedValue({ messages: history })

    seedSession('long-history')
    const store = useChatSessionStore()
    await store.selectSession('long-history')
    await flushMicrotasks()

    const session = store.sessions.find(s => s.id === 'long-history')!
    expect(session.messages).toHaveLength(502)

    store.addMessage({ role: 'user', content: 'new question' }, 'long-history')
    store.addMessage({ role: 'assistant', content: '' }, 'long-history')

    expect(session.messages).toHaveLength(504)
    expect(session.messages[0].content).toBe('u-0')
    expect(session.messages[502].content).toBe('new question')
  })

  it('retries hydration after a transient in-flight turn skip instead of staying marked hydrated', async () => {
    const gate = deferred<{ messages: unknown[] }>()
    const history = [
      { type: 'user', uuid: 'u-hist', timestamp: '2026-08-20T11:33:53.117Z', message: { role: 'user', content: '完整历史首条' } },
    ]
    mocks.getFullSession
      .mockImplementationOnce(() => gate.promise)
      .mockResolvedValue({ messages: history })

    seedSession('skip-retry', {
      messages: [{ id: 'stale', role: 'user', content: '截断旧消息', timestamp: 123 }],
    })
    const store = useChatSessionStore()
    await store.selectSession('skip-retry')
    const session = store.sessions.find(s => s.id === 'skip-retry')!

    // 预热把 processStatus 置为 starting，本次 hydration 只能跳过覆盖
    session.processStatus = 'starting'
    gate.resolve({ messages: history })
    await flushMicrotasks()
    expect(session.messages.map(m => m.content)).toEqual(['截断旧消息'])

    // 预热完成回到 idle：应自动重试并恢复完整历史
    session.processStatus = 'idle'
    await flushMicrotasks()
    expect(session.messages.map(m => m.content)).toEqual(['完整历史首条'])
    expect(mocks.getFullSession).toHaveBeenCalledTimes(2)
  })

  /**
   * 转录瘦身的回归：localStorage 里落盘的 slim 记录（content=''，只留
   * role+timestamp+metadata）仍要驱动 hydrate 的前端 metadata 位置合并 ——
   * duration 用时/卡片状态是 JSONL 重建不了的，位置序列是唯一对齐依据。
   */
  it('merges frontend metadata from slim persisted records onto JSONL-restored messages by assistant position', async () => {
    mocks.getFullSession.mockResolvedValue({
      messages: [
        { type: 'user', uuid: 'u1', timestamp: '2026-12-09T01:00:00.000Z', message: { role: 'user', content: '你好' } },
        { type: 'assistant', uuid: 'a1', timestamp: '2026-12-09T01:00:05.000Z', message: { role: 'assistant', content: '第一轮回复' } },
        { type: 'user', uuid: 'u2', timestamp: '2026-12-09T01:01:00.000Z', message: { role: 'user', content: '再写个测试' } },
        { type: 'assistant', uuid: 'a2', timestamp: '2026-12-09T01:01:05.000Z', message: { role: 'assistant', content: '第二轮回复' } },
      ],
    })

    // seed 成 prepareSessionsForStorage 瘦身后回读的形状：正文为空、骨架保留
    seedSession('slim-1', {
      messages: [
        { id: 'm1', role: 'user', content: '', timestamp: 1 },
        { id: 'm2', role: 'assistant', content: '', timestamp: 2 },
        { id: 'm3', role: 'user', content: '', timestamp: 3 },
        {
          id: 'm4', role: 'assistant', content: '', timestamp: 4,
          metadata: { duration: 424242, genUiCards: [{ id: 'card-1', schema: {}, protocolVersion: 1 }] },
        },
      ],
    })
    const store = useChatSessionStore()

    await store.selectSession('slim-1')
    await flushMicrotasks()

    const msgs = store.sessions.find(s => s.id === 'slim-1')!.messages
    expect(msgs).toHaveLength(4)
    expect(msgs.map(m => m.content)).toEqual(['你好', '第一轮回复', '再写个测试', '第二轮回复'])
    // 末位 assistant（位置 1）按位置合并回 duration 与卡片记录
    expect(msgs[3].metadata?.duration).toBe(424242)
    expect(msgs[3].metadata?.genUiCards).toEqual([{ id: 'card-1', schema: {}, protocolVersion: 1 }])
  })
})



describe('hydrate 就地合并（对象身份保留）', () => {
  // 整体替换 session.messages 会让组件树全量重挂（391 条消息实测 1.7s 长任务），
  // 就地合并按 role+content 复用未变消息的对象身份。这里断言：hydrate 后
  // 数组里的旧对象引用仍在（组件可保持挂载），新增消息是新对象。
  it('复用未变消息的旧对象身份，新消息为新对象', async () => {
    seedSession('merge-1')
    mocks.getFullSession.mockResolvedValue({ messages: [] })

    const pinia = createPinia()
    setActivePinia(pinia)
    const { useChatSessionStore } = await import('@/stores/chatSession')
    const store = useChatSessionStore()
    await store.selectSession('merge-1')

    // 先塞两条旧消息（模拟 localStorage 恢复后的既有内容）
    const s = store.sessions.find((x: { id: string }) => x.id === 'merge-1')
    if (!s) throw new Error('session not found')
    s.messages = [
      { id: 'old-1', role: 'user', content: 'hello', timestamp: 100 },
      { id: 'old-2', role: 'assistant', content: 'world', timestamp: 200 },
    ]
    const oldUser = s.messages[0]!
    const oldAssistant = s.messages[1]!

    // hydrate 重建出：2 条与旧一致（内容级）、1 条新增
    const historyMessages = [
      { type: 'user', message: { role: 'user', content: 'hello' }, timestamp: '1970-01-01T00:00:00.100Z' },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'world' }] }, timestamp: '1970-01-01T00:00:00.200Z' },
      { type: 'user', message: { role: 'user', content: 'second question' }, timestamp: '1970-01-01T00:00:00.300Z' },
    ]
    mocks.getFullSession.mockResolvedValue({ messages: historyMessages })

    // refreshSessionHistory 撤销水合标记后重新水合（selectSession 会跳过已水合）
    await store.refreshSessionHistory('merge-1')

    expect(s.messages).toHaveLength(3)
    // 未变消息：旧对象身份保留（组件不重挂）
    expect(s.messages[0]).toBe(oldUser)
    expect(s.messages[1]).toBe(oldAssistant)
    // 新消息：新对象，内容正确
    expect(s.messages[2]!.content).toBe('second question')
    expect(s.messages[2]).not.toBe(oldUser)
  })
})
