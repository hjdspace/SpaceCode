// @vitest-environment jsdom
/**
 * 上下文压缩标记：两级引擎的压缩帧 → 时间线上的一条 compaction 事件，
 * 以及压缩机在上下文用量 store 上的落点。
 *
 * 钉住的事实：
 * - claude-code 的 status='compacting' 心跳只开一条标记（每 30s 重发一次）
 * - compact_boundary 收口同一条，并把 pre_tokens 写进去
 * - pi 的 compaction_start/end 带 tokensBefore/estimatedTokensAfter，结束后芯片显示压缩后的值
 * - /compact 回显文本补上 compact_boundary 缺的压缩后 token 数
 * - 权限模式广播（status=null + permissionMode）不关压缩标记
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useChatSessionStore } from '@/stores/chatSession'
import { useContextUsageStore } from '@/stores/contextUsage'
import type { Session } from '@/types'

function makeFakeApi() {
  const handlers: Record<string, (...args: any[]) => void> = {}
  const noopSubscribe = (key: string) => (cb: any) => {
    handlers[key] = cb
    return () => {}
  }
  return {
    claudeCode: {
      onStreamEvent: noopSubscribe('onStreamEvent'),
      onAssistant: noopSubscribe('onAssistant'),
      onToolUse: noopSubscribe('onToolUse'),
      onToolResult: noopSubscribe('onToolResult'),
      onUser: noopSubscribe('onUser'),
      onSystem: noopSubscribe('onSystem'),
      onResult: noopSubscribe('onResult'),
      onExit: noopSubscribe('onExit'),
      onError: noopSubscribe('onError'),
      onPermissionRequest: noopSubscribe('onPermissionRequest'),
      onPermissionRequestCancelled: noopSubscribe('onPermissionRequestCancelled'),
      sendMessage: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
      allowPermission: vi.fn().mockResolvedValue(undefined),
      denyPermission: vi.fn().mockResolvedValue(undefined),
      submitToolAnswer: vi.fn().mockResolvedValue(undefined),
      skipToolAnswer: vi.fn().mockResolvedValue(undefined),
    },
    artifacts: { list: vi.fn().mockResolvedValue({ artifacts: [] }) },
    image: { save: vi.fn() },
    trace: { event: vi.fn() },
    _handlers: handlers,
  }
}

/** 起一个活回合（onStreamEvent 的 message_start 经 ensureTurn 建立 turn 状态）。 */
async function setupTurn(sessionId: string) {
  const fake = makeFakeApi()
  const { useTurnStore } = await import('@/stores/turn')
  const turnStore = useTurnStore(fake as any)
  const sessionStore = useChatSessionStore()
  sessionStore.createSession('Test', undefined, sessionId)
  sessionStore.addMessage({ role: 'user', content: '继续' }, sessionId)
  fake._handlers.onStreamEvent({
    sessionId,
    data: { type: 'message_start', message: { model: 'test-model' } },
  })
  return { fake, turnStore }
}

function session(sessionId: string): Session {
  const s = useChatSessionStore().sessions.find(x => x.id === sessionId)
  if (!s) throw new Error('session missing')
  return s
}

function compactionEvents(sessionId: string) {
  return session(sessionId).messages.flatMap(m => m.timelineEvents ?? []).filter(e => e.type === 'compaction')
}

beforeEach(() => {
  setActivePinia(createPinia())
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('claude-code 压缩状态帧', () => {
  it('status=compacting 心跳只开一条 running 标记', async () => {
    const { fake } = await setupTurn('sess-cc-compact')
    const system = (data: Record<string, unknown>) =>
      fake._handlers.onSystem({ sessionId: 'sess-cc-compact', data: { subtype: 'status', ...data } })

    system({ status: 'compacting' })
    system({ status: 'compacting' }) // 30s 保活帧
    system({ status: 'compacting' })

    const events = compactionEvents('sess-cc-compact')
    expect(events).toHaveLength(1)
    expect(events[0].status).toBe('running')
  })

  it('compact_boundary 收口标记并写入 pre_tokens', async () => {
    const { fake } = await setupTurn('sess-cc-boundary')
    fake._handlers.onSystem({
      sessionId: 'sess-cc-boundary',
      data: { subtype: 'status', status: 'compacting' },
    })
    fake._handlers.onSystem({
      sessionId: 'sess-cc-boundary',
      data: { subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 150_000 } },
    })

    const events = compactionEvents('sess-cc-boundary')
    expect(events).toHaveLength(1)
    expect(events[0].status).toBe('completed')
    expect(events[0].compaction).toMatchObject({ trigger: 'auto', preTokens: 150_000 })
  })

  it('status=null 先于 boundary 到达：仍在原标记上回填 pre_tokens，不新增第二条', async () => {
    const { fake } = await setupTurn('sess-cc-order')
    fake._handlers.onSystem({
      sessionId: 'sess-cc-order',
      data: { subtype: 'status', status: 'compacting' },
    })
    fake._handlers.onSystem({
      sessionId: 'sess-cc-order',
      data: { subtype: 'status', status: null },
    })
    fake._handlers.onSystem({
      sessionId: 'sess-cc-order',
      data: { subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 90_000 } },
    })

    const events = compactionEvents('sess-cc-order')
    expect(events).toHaveLength(1)
    expect(events[0].compaction).toMatchObject({ trigger: 'manual', preTokens: 90_000 })
  })

  it('没有开始帧的压缩（会话记忆压缩）补一条已完成标记', async () => {
    const { fake } = await setupTurn('sess-cc-memory')
    fake._handlers.onSystem({
      sessionId: 'sess-cc-memory',
      data: { subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 120_000 } },
    })

    const events = compactionEvents('sess-cc-memory')
    expect(events).toHaveLength(1)
    expect(events[0].status).toBe('completed')
  })

  it('权限模式广播（status=null + permissionMode）不关闭运行中的压缩标记', async () => {
    const { fake } = await setupTurn('sess-cc-perm')
    fake._handlers.onSystem({
      sessionId: 'sess-cc-perm',
      data: { subtype: 'status', status: 'compacting' },
    })
    fake._handlers.onSystem({
      sessionId: 'sess-cc-perm',
      data: { subtype: 'status', status: null, permissionMode: 'default' },
    })

    expect(compactionEvents('sess-cc-perm')[0].status).toBe('running')
  })
})

describe('pi 压缩帧与上下文用量', () => {
  it('compaction_end 收口标记，并把压缩后的 token 数交给用量快照', async () => {
    const { fake } = await setupTurn('sess-pi-compact')
    const contextStore = useContextUsageStore()
    const applySpy = vi.spyOn(contextStore, 'applyCompactionResult')

    fake._handlers.onSystem({
      sessionId: 'sess-pi-compact',
      data: { subtype: 'compaction_start', reason: 'threshold' },
    })
    fake._handlers.onSystem({
      sessionId: 'sess-pi-compact',
      data: {
        subtype: 'compaction_end',
        reason: 'threshold',
        aborted: false,
        tokensBefore: 150_000,
        estimatedTokensAfter: 32_000,
      },
    })

    const events = compactionEvents('sess-pi-compact')
    expect(events).toHaveLength(1)
    expect(events[0].status).toBe('completed')
    expect(events[0].compaction).toMatchObject({
      trigger: 'threshold',
      preTokens: 150_000,
      postTokens: 32_000,
    })
    expect(applySpy).toHaveBeenCalledWith('sess-pi-compact', 32_000)
  })

  it('aborted 的压缩标记为中止，不修改上下文用量', async () => {
    const { fake } = await setupTurn('sess-pi-aborted')
    const contextStore = useContextUsageStore()
    const applySpy = vi.spyOn(contextStore, 'applyCompactionResult')

    fake._handlers.onSystem({
      sessionId: 'sess-pi-aborted',
      data: { subtype: 'compaction_start', reason: 'manual' },
    })
    fake._handlers.onSystem({
      sessionId: 'sess-pi-aborted',
      data: { subtype: 'compaction_end', reason: 'manual', aborted: true },
    })

    const events = compactionEvents('sess-pi-aborted')
    expect(events[0].status).toBe('completed')
    expect(events[0].compaction?.aborted).toBe(true)
    expect(applySpy).not.toHaveBeenCalled()
  })

  it('压缩结束后上下文芯片立刻显示压缩后的值（而不是等下一次 API usage）', async () => {
    const sessionId = 'sess-pi-usage'
    const { fake } = await setupTurn(sessionId)
    const sessionStore = useChatSessionStore()
    sessionStore.currentSessionId = sessionId
    // 压缩前最后一条 API usage：150k 上下文占用
    session(sessionId).messages.push({
      id: 'm-before',
      role: 'assistant',
      content: 'hi',
      timestamp: Date.now(),
      metadata: {
        apiCallUsage: {
          input_tokens: 150_000,
          output_tokens: 2_000,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    })
    const contextStore = useContextUsageStore()
    contextStore.refresh(sessionId)
    expect(contextStore.snapshot?.data?.totalTokens).toBe(152_000)

    fake._handlers.onSystem({
      sessionId,
      data: { subtype: 'compaction_end', reason: 'threshold', aborted: false, tokensBefore: 152_000, estimatedTokensAfter: 30_000 },
    })

    expect(contextStore.snapshot?.data?.totalTokens).toBe(30_000)
  })
})

describe('/compact 回显文本', () => {
  it('从回显里取到压缩后 token 数并补进标记', async () => {
    const { fake } = await setupTurn('sess-compact-echo')
    const contextStore = useContextUsageStore()
    const applySpy = vi.spyOn(contextStore, 'applyCompactionResult')

    fake._handlers.onSystem({
      sessionId: 'sess-compact-echo',
      data: { subtype: 'status', status: 'compacting' },
    })
    fake._handlers.onSystem({
      sessionId: 'sess-compact-echo',
      data: { subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 150_000 } },
    })
    fake._handlers.onUser({
      sessionId: 'sess-compact-echo',
      data: {
        message: {
          role: 'user',
          content: '<local-command-stdout>Compacted\nContext: ~150k → ~32k tokens</local-command-stdout>',
        },
      },
    })

    const events = compactionEvents('sess-compact-echo')
    expect(events).toHaveLength(1)
    expect(events[0].compaction).toMatchObject({ preTokens: 150_000, postTokens: 32_000 })
    expect(applySpy).toHaveBeenCalledWith('sess-compact-echo', 32_000)
  })

  it('压缩摘要 user 帧（不带 local-command-stdout）不会被当成回显', async () => {
    const { fake } = await setupTurn('sess-compact-summary')
    const contextStore = useContextUsageStore()
    const applySpy = vi.spyOn(contextStore, 'applyCompactionResult')

    fake._handlers.onUser({
      sessionId: 'sess-compact-summary',
      data: {
        message: {
          role: 'user',
          content: 'This session is being continued from a previous conversation. Context: ~150k → ~32k tokens was mentioned in the summary.',
        },
      },
    })

    expect(applySpy).not.toHaveBeenCalled()
  })

  it('压缩失败（stderr）把标记收口成失败，而不是留在运行中', async () => {
    const { fake } = await setupTurn('sess-compact-fail')
    fake._handlers.onSystem({
      sessionId: 'sess-compact-fail',
      data: { subtype: 'status', status: 'compacting' },
    })
    fake._handlers.onUser({
      sessionId: 'sess-compact-fail',
      data: {
        message: {
          role: 'user',
          content: '<local-command-stderr>Error during compaction: summary failed</local-command-stderr>',
        },
      },
    })

    const events = compactionEvents('sess-compact-fail')
    expect(events).toHaveLength(1)
    expect(events[0].status).toBe('completed')
    expect(events[0].compaction?.errorMessage).toContain('summary failed')
  })

  it('无关斜杠命令的 stderr 不会凭空生成压缩标记', async () => {
    const { fake } = await setupTurn('sess-other-stderr')
    fake._handlers.onUser({
      sessionId: 'sess-other-stderr',
      data: {
        message: { role: 'user', content: '<local-command-stderr>Unknown command</local-command-stderr>' },
      },
    })

    expect(compactionEvents('sess-other-stderr')).toHaveLength(0)
  })
})

describe('回合收口与压缩标记', () => {
  it('手动 /compact 的空 result 不报错，标记本身算产出', async () => {
    const { fake, turnStore } = await setupTurn('sess-compact-result')
    const { errorHandler } = await import('@/services/errorHandler')
    const handleErrorSpy = vi.spyOn(errorHandler, 'handleError')

    fake._handlers.onSystem({
      sessionId: 'sess-compact-result',
      data: { subtype: 'status', status: 'compacting' },
    })
    fake._handlers.onSystem({
      sessionId: 'sess-compact-result',
      data: { subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 150_000 } },
    })
    // shouldQuery=false 的 /compact result：无正文、num_turns 非 0
    fake._handlers.onResult({
      sessionId: 'sess-compact-result',
      data: { type: 'result', result: '', num_turns: 3, is_error: false },
    })

    expect(handleErrorSpy).not.toHaveBeenCalled()
    expect(turnStore.loadingSessions.get('sess-compact-result')).toBe(false)
  })
})
