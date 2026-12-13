import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { Message } from '@/types'
import type { ContextUsageRuntimeState } from '@/shared/contextUsage'

const mocks = vi.hoisted(() => ({
  onContextUsage: vi.fn(),
  getContextUsageStates: vi.fn(),
  compactContext: vi.fn(),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    claudeCode: {
      onContextUsage: mocks.onContextUsage,
      getContextUsageStates: mocks.getContextUsageStates,
      compactContext: mocks.compactContext,
      listAllSessions: vi.fn().mockResolvedValue([]),
      getSessionStatus: vi.fn().mockResolvedValue({ isRunning: false }),
      startSession: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
    },
    image: null,
    trace: { event: vi.fn() },
    getCwd: vi.fn().mockResolvedValue(''),
    loadGuiSettings: vi.fn().mockResolvedValue({ success: true, data: null }),
    saveGuiSettings: vi.fn().mockResolvedValue({ success: true }),
    getEnv: vi.fn().mockResolvedValue(undefined),
    notifyEngineSourceChanged: vi.fn().mockResolvedValue(undefined),
  },
}))

function runtimeState(overrides: Partial<ContextUsageRuntimeState> = {}): ContextUsageRuntimeState {
  return {
    sessionId: 's1',
    model: 'claude-sonnet-4-6',
    totalTokens: 84_000,
    contextWindow: 200_000,
    percentage: 42,
    isEstimated: false,
    updatedAt: 1,
    compaction: {
      status: 'idle',
      consecutiveFailures: 0,
      consecutiveIneffective: 0,
      updatedAt: 1,
    },
    ...overrides,
  }
}

async function setupSession(models: { model?: string; usage?: boolean } = {}) {
  const { useChatSessionStore } = await import('../chatSession')
  const sessions = useChatSessionStore()
  const session = sessions.createSession('Test', 'D:/repo')
  sessions.currentSessionId = session.id
  session.model = models.model ?? 'claude-sonnet-4-6'
  if (models.usage !== false) {
    session.messages.push({
      id: 'm-1',
      role: 'assistant',
      content: 'hi',
      metadata: {
        apiCallUsage: {
          input_tokens: 40_000,
          output_tokens: 10_000,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    } as unknown as Message)
  }
  return { sessions, sessionId: session.id }
}

describe('contextUsage store — 主进程用量投影', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.resetModules()
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mocks.onContextUsage.mockImplementation(() => () => {})
    mocks.getContextUsageStates.mockResolvedValue([])
  })

  it('主进程上报的用量优先于渲染层估算', async () => {
    const { sessionId } = await setupSession()
    const { useContextUsageStore } = await import('../contextUsage')
    const store = useContextUsageStore()

    store.applyRuntimeState(runtimeState({ sessionId }))

    const snapshot = store.getSnapshot(sessionId)
    expect(snapshot?.data?.totalTokens).toBe(84_000)
    expect(snapshot?.data?.rawMaxTokens).toBe(200_000)
    expect(snapshot?.usedPercentage).toBe(42)
    expect(snapshot?.isEstimated).toBe(false)
  })

  it('同一会话在主聊天与队友 DM 拿到同一份数值（重载不跳变）', async () => {
    const { sessionId } = await setupSession()
    const { useContextUsageStore } = await import('../contextUsage')
    const store = useContextUsageStore()
    store.applyRuntimeState(runtimeState({ sessionId }))

    const main = store.getSnapshot(sessionId)
    const dm = store.getSnapshot(sessionId)
    expect(dm?.data).toEqual(main?.data)
    expect(dm?.usedPercentage).toBe(main?.usedPercentage)
  })

  it('挂载时从主进程拉取已有用量，避免重载后先显示估算值', async () => {
    const { sessionId } = await setupSession()
    mocks.getContextUsageStates.mockResolvedValue([runtimeState({ sessionId })])

    const { useContextUsageStore } = await import('../contextUsage')
    const store = useContextUsageStore()
    store.ensureRuntimeSubscription()
    await vi.waitFor(() => {
      expect(store.getSnapshot(sessionId)?.data?.totalTokens).toBe(84_000)
    })
  })

  it('没有主进程记录时回退到按消息估算', async () => {
    const { sessionId } = await setupSession()
    const { useContextUsageStore } = await import('../contextUsage')
    const store = useContextUsageStore()

    const snapshot = store.getSnapshot(sessionId)
    expect(snapshot?.data?.totalTokens).toBe(50_000)
  })

  it('主进程只有占位记录（未测到真实 usage）时仍回退估算，不把芯片打回 0%', async () => {
    const { sessionId } = await setupSession()
    const { useContextUsageStore } = await import('../contextUsage')
    const store = useContextUsageStore()

    store.applyRuntimeState(runtimeState({ sessionId, totalTokens: 0, isEstimated: true }))

    expect(store.getSnapshot(sessionId)?.data?.totalTokens).toBe(50_000)
  })

  it('渲染层拿到的压缩后总量仍能覆盖主进程旧读数', async () => {
    const { sessionId } = await setupSession()
    const { useContextUsageStore } = await import('../contextUsage')
    const store = useContextUsageStore()
    store.applyRuntimeState(runtimeState({ sessionId }))

    store.applyCompactionResult(sessionId, 12_000)

    expect(store.getSnapshot(sessionId)?.data?.totalTokens).toBe(12_000)
  })

  it('事件推送到当前会话时同步全局快照', async () => {
    const { sessionId } = await setupSession()
    const { useContextUsageStore } = await import('../contextUsage')
    const store = useContextUsageStore()

    store.applyRuntimeState(runtimeState({ sessionId }))
    store.refresh(sessionId)

    expect(store.snapshot?.data?.totalTokens).toBe(84_000)
  })

  it('压缩中状态投影为 isCompacting', async () => {
    const { sessionId } = await setupSession()
    const { useContextUsageStore } = await import('../contextUsage')
    const store = useContextUsageStore()

    store.applyRuntimeState(runtimeState({
      sessionId,
      compaction: { status: 'running', consecutiveFailures: 0, consecutiveIneffective: 0, updatedAt: 2 },
    }))

    expect(store.isCompacting).toBe(true)
  })
})

describe('contextUsage store — 手动压缩', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.resetModules()
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mocks.onContextUsage.mockImplementation(() => () => {})
    mocks.getContextUsageStates.mockResolvedValue([])
  })

  it('空闲时走主进程受控命令', async () => {
    const { sessionId } = await setupSession()
    mocks.compactContext.mockResolvedValue({ ok: true })
    const { useContextUsageStore } = await import('../contextUsage')
    const store = useContextUsageStore()

    const result = await store.startCompact()

    expect(mocks.compactContext).toHaveBeenCalledWith(sessionId)
    expect(result).toEqual({ ok: true })
  })

  it('忙碌时把原因交回界面，而不是静默失败', async () => {
    await setupSession()
    mocks.compactContext.mockResolvedValue({ ok: false, reason: 'busy' })
    const { useContextUsageStore } = await import('../contextUsage')
    const store = useContextUsageStore()

    const result = await store.startCompact()

    expect(result).toEqual({ ok: false, reason: 'busy' })
    expect(store.isCompacting).toBe(false)
  })
})
