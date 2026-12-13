import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useChatSessionStore } from '../chatSession'
import { permissionService } from '@/services/permissionService'
import { errorHandler } from '@/services/errorHandler'
import { ErrorCategory } from '@/types'

// fake api + fake sink，验证 Turn 能在 seam 处被替换
function makeFakeApi() {
  const handlers: Record<string, (...args: any[]) => void> = {}
  return {
    claudeCode: {
      onStreamEvent: (cb: any) => { handlers.onStreamEvent = cb; return () => {} },
      onAssistant: (cb: any) => { handlers.onAssistant = cb; return () => {} },
      onToolUse: (cb: any) => { handlers.onToolUse = cb; return () => {} },
      onToolResult: (cb: any) => { handlers.onToolResult = cb; return () => {} },
      onUser: (cb: any) => { handlers.onUser = cb; return () => {} },
      onSystem: (cb: any) => { handlers.onSystem = cb; return () => {} },
      onResult: (cb: any) => { handlers.onResult = cb; return () => {} },
      onExit: (cb: any) => { handlers.onExit = cb; return () => {} },
      onError: (cb: any) => { handlers.onError = cb; return () => {} },
      onPermissionRequest: (cb: any) => { handlers.onPermissionRequest = cb; return () => {} },
      onPermissionRequestCancelled: (cb: any) => { handlers.onPermissionRequestCancelled = cb; return () => {} },
      // 返回 resolved Promise 避免 turn.ts 中 `.catch` 在 undefined 上抛 TypeError；
      // 同时在微任务中触发 onResult 事件 settle turn，使 sendMessage 的
      // `await new Promise` 能正常 resolve（模拟引擎收到完整响应）。
      sendMessage: vi.fn().mockImplementation((sid: string, ..._args: any[]) => {
        queueMicrotask(() => handlers.onResult?.({ sessionId: sid, data: {} }))
        return Promise.resolve(undefined)
      }),
      abort: vi.fn().mockResolvedValue(undefined),
      allowPermission: vi.fn().mockResolvedValue(undefined),
      denyPermission: vi.fn().mockResolvedValue(undefined),
      submitToolAnswer: vi.fn().mockResolvedValue(undefined),
      skipToolAnswer: vi.fn().mockResolvedValue(undefined),
    },
    image: { save: vi.fn() },
    trace: { event: vi.fn() },
    _handlers: handlers,
  }
}

describe('useTurnStore skeleton', () => {
  beforeEach(() => { setActivePinia(createPinia()) })

  it('can be constructed with a fake api', async () => {
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(makeFakeApi() as any)
    expect(turn).toBeTruthy()
    expect(typeof turn.sendMessage).toBe('function')
    expect(typeof turn.abort).toBe('function')
    expect(typeof turn.allowPermission).toBe('function')
  })
})

describe('Turn engine retry lifecycle', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('engine auto_retry_end success clears the retry indicator state', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    const sessionId = 'sess-engine-retry'
    sessionStore.createSession('Test', undefined, sessionId)

    vi.spyOn(errorHandler, 'classifyError').mockReturnValue({
      category: ErrorCategory.TIMEOUT,
      title: '请求超时',
      message: '请求超时',
      technicalDetail: 'request timed out',
      retryable: true,
      originalError: new Error('request timed out'),
      timestamp: Date.now(),
    })

    ;(turn as any).beginTurn(sessionId, { isAutonomous: false })
    fake._handlers.onError?.({ sessionId, data: { message: 'request timed out' } })
    await Promise.resolve()

    const retryStates = () => turn.retryStates as unknown as Map<string, unknown>
    expect(retryStates().has(sessionId)).toBe(true)

    fake._handlers.onSystem?.({
      sessionId,
      data: { subtype: 'auto_retry_end', success: true, attempt: 1 },
    })

    expect(retryStates().has(sessionId)).toBe(false)

    await vi.runAllTimersAsync()
  })

  // 引擎（Pi）自己也在为 429 退避重试。应用侧自动重试不等它确认停止就重发，
  // 那条 prompt 会撞上仍在 streaming 的 run 被引擎整条丢掉 —— 用户看到「发了没反应」。
  it('上游超时（无 HTTP 状态、error=unknown）归一为 TIMEOUT，真实输出到达后清除', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    const sessionId = 'sess-engine-retry-timeout'
    sessionStore.createSession('Test', undefined, sessionId)

    ;(turn as any).beginTurn(sessionId, { isAutonomous: false })
    fake._handlers.onSystem?.({
      sessionId,
      data: {
        subtype: 'api_retry',
        attempt: 2,
        max_retries: 9,
        retry_delay_ms: 563,
        error_status: null,
        error: 'unknown',
      },
    })

    const session = sessionStore.sessions.find(s => s.id === sessionId)!
    const assistant = session.messages[session.messages.length - 1]
    expect(assistant.metadata?.retryState).toMatchObject({
      attempt: 2,
      maxRetries: 9,
      delayMs: 563,
      errorCategory: ErrorCategory.TIMEOUT,
      errorMessage: '',
    })

    // 重试成功 → 真实 assistant 输出到达 → 提示清除
    fake._handlers.onAssistant?.({
      sessionId,
      data: { message: { content: [{ type: 'text', text: 'recovered' }] } },
    })

    expect(assistant.metadata?.retryState).toBeUndefined()
    await vi.runAllTimersAsync()
  })

  it('auto-retry 重发前先等引擎确认停止', async () => {
    const fake = makeFakeApi()
    const order: string[] = []
    fake.claudeCode.abort = vi.fn(async () => { order.push('abort') })
    fake.claudeCode.sendMessage = vi.fn((sid: string) => {
      order.push('send')
      queueMicrotask(() => fake._handlers.onResult?.({ sessionId: sid, data: {} }))
      return Promise.resolve(undefined)
    })

    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    const sessionId = 'sess-retry-abort-order'
    sessionStore.createSession('Test', undefined, sessionId)
    sessionStore.addMessage({ role: 'user', content: 'go' }, sessionId)

    vi.spyOn(errorHandler, 'classifyError').mockReturnValue({
      category: ErrorCategory.RATE_LIMIT,
      title: '请求过于频繁',
      message: '请求过于频繁',
      technicalDetail: '429 too many requests',
      retryable: true,
      originalError: new Error('429 too many requests'),
      timestamp: Date.now(),
    })

    ;(turn as any).beginTurn(sessionId, { isAutonomous: false })
    fake._handlers.onError?.({ sessionId, data: { message: '429 too many requests' } })
    await vi.runAllTimersAsync()

    // 最后一次 send 之前必须有一次被 await 的 abort
    expect(order.slice(-2)).toEqual(['abort', 'send'])
  })

  // pi 的上游拒绝由引擎内部退避重试（预算投影见 electron/engine/engines/piRetrySettings.ts）。
  // 以 stop_reason:'error' 收场 = 引擎已重试 10 次全失败，前端再 abort+重发整段历史
  // 只会再次撞限速 —— 必须跳过重发循环，直接落错误卡片（metadata.error）。
  it('pi 引擎重试耗尽的最终失败直接落错误卡片，不再前端重发', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    const sessionId = 'sess-pi-engine-exhausted'
    sessionStore.createSession('Test', undefined, sessionId)
    const session = sessionStore.sessions.find(s => s.id === sessionId)!
    session.engineType = 'pi'
    sessionStore.addMessage({ role: 'user', content: 'go' }, sessionId)

    vi.spyOn(errorHandler, 'classifyError').mockReturnValue({
      category: ErrorCategory.RATE_LIMIT,
      title: '请求过于频繁',
      message: 'API 返回 429 速率限制错误，请稍后重试。',
      technicalDetail: '429 Rate Limit · inference exceeds tpm/rpm limit',
      retryable: true,
      originalError: new Error('429 ... inference exceeds tpm/rpm limit'),
      timestamp: Date.now(),
    })

    ;(turn as any).beginTurn(sessionId, { isAutonomous: false })
    fake._handlers.onResult?.({
      sessionId,
      data: { is_error: true, result: '429 ... inference exceeds tpm/rpm limit', stop_reason: 'error' },
    })
    await Promise.resolve()

    expect((turn.retryStates as unknown as Map<string, unknown>).has(sessionId)).toBe(false)
    expect(fake.claudeCode.sendMessage).not.toHaveBeenCalled()

    const assistant = session.messages[session.messages.length - 1]
    expect(assistant.metadata?.error).toMatchObject({ category: ErrorCategory.RATE_LIMIT })

    await vi.runAllTimersAsync()
  })

  // 打标只对 pi 生效：claude-code 的 result 不该被 stop_reason:'error' 误伤，
  // 引擎报错后仍要走前端自动重发兜底（行为回归保护）。
  it('非 pi 会话的失败 result 仍走前端自动重发', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    const sessionId = 'sess-claude-still-retries'
    sessionStore.createSession('Test', undefined, sessionId)
    sessionStore.addMessage({ role: 'user', content: 'go' }, sessionId)

    vi.spyOn(errorHandler, 'classifyError').mockReturnValue({
      category: ErrorCategory.RATE_LIMIT,
      title: '请求过于频繁',
      message: '请求过于频繁',
      technicalDetail: '429 too many requests',
      retryable: true,
      originalError: new Error('429 too many requests'),
      timestamp: Date.now(),
    })

    ;(turn as any).beginTurn(sessionId, { isAutonomous: false })
    fake._handlers.onResult?.({
      sessionId,
      data: { is_error: true, result: '429 too many requests', stop_reason: 'error' },
    })
    await Promise.resolve()

    // 打标不生效 → 立即进入前端重发队列
    expect((turn.retryStates as unknown as Map<string, unknown>).has(sessionId)).toBe(true)

    await vi.runAllTimersAsync()
    expect(fake.claudeCode.sendMessage).toHaveBeenCalled()
  })

  it('normalizes engine api_retry events and ignores synthetic API error content', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    const sessionId = 'sess-api-retry-event'
    sessionStore.createSession('Test', undefined, sessionId)

    ;(turn as any).beginTurn(sessionId, { isAutonomous: false })
    fake._handlers.onSystem?.({
      sessionId,
      data: {
        subtype: 'api_retry',
        attempt: 2,
        max_retries: 5,
        retry_delay_ms: 4000,
        error_status: 429,
        error: 'rate_limit',
      },
    })

    const session = sessionStore.sessions.find(s => s.id === sessionId)!
    const assistant = session.messages[session.messages.length - 1]
    expect(assistant.metadata?.retryState).toMatchObject({
      attempt: 2,
      maxRetries: 5,
      delayMs: 4000,
      errorCode: '429',
    })

    fake._handlers.onAssistant?.({
      sessionId,
      data: {
        message: {
          content: [{ type: 'text', text: 'API Error: 429 {"error":{"message":"rate limited"}}' }],
        },
      },
    })

    expect(assistant.content).toBe('')
    expect(assistant.metadata?.retryState).toMatchObject({ attempt: 2 })
    await vi.runAllTimersAsync()
  })

  it('late successful result clears retry state even when the old turn is settled', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    const sessionId = 'sess-late-result'
    sessionStore.createSession('Test', undefined, sessionId)

    vi.spyOn(errorHandler, 'classifyError').mockReturnValue({
      category: ErrorCategory.TIMEOUT,
      title: '请求超时',
      message: '请求超时',
      technicalDetail: 'request timed out',
      retryable: true,
      originalError: new Error('request timed out'),
      timestamp: Date.now(),
    })

    ;(turn as any).beginTurn(sessionId, { isAutonomous: false })
    fake._handlers.onError?.({ sessionId, data: { message: 'request timed out' } })
    await Promise.resolve()
    expect((turn.retryStates as unknown as Map<string, unknown>).has(sessionId)).toBe(true)

    fake._handlers.onResult?.({ sessionId, data: { result: 'reconnected response' } })

    expect((turn.retryStates as unknown as Map<string, unknown>).has(sessionId)).toBe(false)
    await vi.runAllTimersAsync()
  })
})

describe('TurnState machine', () => {
  beforeEach(() => { setActivePinia(createPinia()) })

  // 用例 1：beginTurn 创建 turn 并 appendMessage 一条空 assistant 消息
  it('beginTurn 创建 turn 并 appendMessage 一条空 assistant 消息，并标记 loading', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-1')

    // beginTurn 当前作为内部函数在 return 块导出（测试用，迁移完成后移除）
    const ts = (turn as any).beginTurn('sess-1', { isAutonomous: false })
    try {
      const session = sessionStore.sessions.find(s => s.id === 'sess-1')!
      expect(session.messages.length).toBe(1)
      expect(session.messages[0].role).toBe('assistant')
      expect(session.messages[0].content).toBe('')
      expect(turn.getIsLoading('sess-1')).toBe(true)
      // 自主标志按入参
      expect(ts.isAutonomous).toBe(false)
      expect(ts.settled).toBe(false)
      expect(ts.assistantMessageId).toBe(session.messages[0].id)
    } finally {
      // 清理测试创建的 turn
      ;(turn as any).endTurn('sess-1', ts)
    }
  })

  // 用例 1a：beginTurn 清除历史助手消息上残留的 retryState。
  // 前端 auto-retry 会保留带内容的失败助手消息，其 metadata.retryState 若
  // 不随新 turn 清除，会被 AgentTimeline 误读为仍在重试，让已完成的会话
  // 永久显示"正在回复"幽灵指示（2026-10 kimi-k3 会话实测）。
  it('beginTurn 清除历史助手消息上残留的 retryState', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-stale-retry')

    // 模拟上一轮失败后保留的助手消息（带内容 + 残留 retryState）
    sessionStore.addMessage(
      {
        role: 'assistant',
        content: '部分输出被中断',
        metadata: {
          model: 'kimi-k3',
          retryState: {
            attempt: 3,
            maxRetries: 5,
            errorCategory: ErrorCategory.RATE_LIMIT,
            errorTitle: '请求过于频繁',
            errorMessage: '429 rate limited',
            delayMs: 8000,
            startedAt: Date.now(),
            aborted: false,
          },
        },
      },
      'sess-stale-retry',
    )
    sessionStore.addMessage({ role: 'user', content: '继续' }, 'sess-stale-retry')

    const ts = (turn as any).beginTurn('sess-stale-retry', { isAutonomous: false })
    try {
      const session = sessionStore.sessions.find(s => s.id === 'sess-stale-retry')!
      const preserved = session.messages.find(m => m.content === '部分输出被中断')!
      // 消息本体保留，但 turn 级 retryState 已随新 turn 失效
      expect(preserved.content).toBe('部分输出被中断')
      expect(preserved.metadata?.retryState).toBeUndefined()
      expect(preserved.metadata?.model).toBe('kimi-k3')
      // 新 turn 自己的助手占位消息不受影响
      const placeholder = session.messages[session.messages.length - 1]
      expect(placeholder.role).toBe('assistant')
      expect(placeholder.metadata?.retryState).toBeUndefined()
    } finally {
      ;(turn as any).endTurn('sess-stale-retry', ts)
    }
  })

  // 用例 2：ensureTurn 对无消息的空会话返回 settled（不创建 turn）
  it('ensureTurn 对无消息的空会话返回 settled，不创建 turn', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-2')

    const ts = (turn as any).ensureTurn('sess-2')
    expect(ts.settled).toBe(true)
    expect(turn.getIsLoading('sess-2')).toBe(false)
    // 会话本身不应被追加 assistant 消息
    const session = sessionStore.sessions.find(s => s.id === 'sess-2')!
    expect(session.messages.length).toBe(0)
  })

  // 用例 2a：ensureTurn 对不存在的会话返回 settled 占位 turn
  // 验证占位对象真正满足 TurnState 接口——所有必填字段非 undefined，
  // 防止未来调用方忘记 ts.settled 早返回时访问到 undefined 字段。
  it('ensureTurn 对不存在的会话返回完整 settled turn（所有必填字段已填充）', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)

    const ts = (turn as any).ensureTurn('non-existent-sess')
    expect(ts.settled).toBe(true)
    // 所有必填字段必须存在（非 undefined），使对象真正满足 TurnState 接口
    expect(ts.assistantMessageId).not.toBeUndefined()
    expect(ts.accumulatedContent).not.toBeUndefined()
    expect(ts.currentTextEventId).toBeNull()
    expect(ts.currentReasoningEventId).toBeNull()
    expect(ts.streamingHandledThinking).toBe(false)
    expect(ts.sendStartTime).not.toBeUndefined()
    expect(ts.isAutonomous).toBe(false)
  })

  // 用例 3：ensureTurn 对有 user 消息的会话创建 autonomous turn
  it('ensureTurn 对有 user 消息的会话创建 autonomous turn', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-3')
    // 先塞一条 user 消息，使 ensureTurn 走 beginTurn 路径
    sessionStore.addMessage({ role: 'user', content: 'hi' }, 'sess-3')

    const ts = (turn as any).ensureTurn('sess-3')
    try {
      expect(ts.settled).toBe(false)
      expect(ts.isAutonomous).toBe(true)
      expect(turn.getIsLoading('sess-3')).toBe(true)
      // beginTurn 应追加一条 assistant 消息（已有 1 条 user + 1 条 assistant = 2）
      const session = sessionStore.sessions.find(s => s.id === 'sess-3')!
      expect(session.messages.length).toBe(2)
      expect(session.messages[1].role).toBe('assistant')
    } finally {
      ;(turn as any).endTurn('sess-3', ts)
    }
  })
})

describe('Turn 事件订阅', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    // 控制流式内容批量更新的定时器
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  // 用例 1：onStreamEvent 到达空会话被丢弃（不创建 autonomous turn）
  it('onStreamEvent 到达空会话被丢弃（不创建 autonomous turn）', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    // 会话不存在 → ensureTurn 返回 settled → 事件丢弃
    fake._handlers.onStreamEvent({ sessionId: 'unknown', data: { type: 'content_block_start' } })
    expect(turn.getIsLoading('unknown')).toBe(false)
  })

  // 用例 2：onAssistant 到达有 user 消息的会话 → 创建 autonomous turn + appendMessage
  it('onAssistant 到达有 user 消息的会话 → 创建 autonomous turn + appendMessage', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-evt')
    sessionStore.addMessage({ role: 'user', content: 'hi' }, 'sess-evt')

    // 模拟引擎发 assistant 事件（message.content 为 Claude API 格式数组）
    fake._handlers.onAssistant({
      sessionId: 'sess-evt',
      data: { message: { id: 'msg-a', content: [{ type: 'text', text: 'hello' }] } },
    })

    expect(turn.getIsLoading('sess-evt')).toBe(true)
    const session = sessionStore.sessions.find(s => s.id === 'sess-evt')!
    // 应有 user + assistant 两条消息
    expect(session.messages.length).toBeGreaterThanOrEqual(2)
    expect(session.messages.some(m => m.role === 'assistant')).toBe(true)
  })

  it('合并后台积压的 text_delta 写回，避免恢复窗口时逐条刷新消息', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-stream-burst')
    sessionStore.addMessage({ role: 'user', content: 'hello' }, 'sess-stream-burst')
    const updateMessageSpy = vi.spyOn(sessionStore, 'updateMessage')

    fake._handlers.onStreamEvent({
      sessionId: 'sess-stream-burst',
      data: { event: { type: 'content_block_start', content_block: { type: 'text' } } },
    })
    for (let i = 0; i < 100; i++) {
      fake._handlers.onStreamEvent({
        sessionId: 'sess-stream-burst',
        data: { event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'x' } } },
      })
    }

    vi.advanceTimersByTime(50)
    await Promise.resolve()

    const session = sessionStore.sessions.find(s => s.id === 'sess-stream-burst')!
    const assistant = session.messages.find(message => message.role === 'assistant')!
    expect(assistant.content).toBe('x'.repeat(100))
    expect(updateMessageSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps the session active when the process exits before the turn result', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-exit-before-result')
    sessionStore.addMessage({ role: 'user', content: 'hello world' }, 'sess-exit-before-result')

    const ts = (turn as any).beginTurn('sess-exit-before-result', { isAutonomous: false })

    const session = sessionStore.sessions.find(s => s.id === 'sess-exit-before-result')!
    expect(session.processStatus).toBe('active')
    expect(turn.getIsLoading('sess-exit-before-result')).toBe(true)

    fake._handlers.onExit({ sessionId: 'sess-exit-before-result', data: 0 })

    expect(session.processStatus).toBe('active')
    expect(turn.getIsLoading('sess-exit-before-result')).toBe(true)

    fake._handlers.onResult({ sessionId: 'sess-exit-before-result', data: { result: 'done' } })

    expect(session.processStatus).toBe('idle')
    expect(turn.getIsLoading('sess-exit-before-result')).toBe(false)
    ;(turn as any).endTurn('sess-exit-before-result', ts)
  })

  // 回归：工具调用前后的 text 块各自只渲染自己的内容。
  // flushContentPatch 曾把整轮累积的 accumulatedContent 写入当前 text 事件，
  // 导致工具后的 text 事件包含工具前的完整段落 —— 同一段话渲染两遍。
  it('工具调用前后的 text 时间线事件不重复包含对方内容', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-text-dup')
    sessionStore.addMessage({ role: 'user', content: '检查环境' }, 'sess-text-dup')

    const ts = (turn as any).beginTurn('sess-text-dup', { isAutonomous: false })
    try {
      const fire = (ev: any) => fake._handlers.onStreamEvent({ sessionId: 'sess-text-dup', data: { event: ev } })

      // 第一段 text（工具调用前的说明）
      fire({ type: 'content_block_start', content_block: { type: 'text' } })
      fire({ type: 'content_block_delta', delta: { type: 'text_delta', text: '我先确认环境' } })
      // 工具调用
      fire({ type: 'content_block_start', content_block: { type: 'tool_use', id: 'tool-dup-1', name: 'Bash' } })
      fire({ type: 'content_block_stop' })
      // 工具结束、LLM 第二轮回复的新 text 块
      fire({ type: 'content_block_start', content_block: { type: 'text' } })
      fire({ type: 'content_block_delta', delta: { type: 'text_delta', text: '环境确认完毕' } })

      await vi.advanceTimersByTimeAsync(60)

      const session = sessionStore.sessions.find(s => s.id === 'sess-text-dup')!
      const assistant = session.messages.find(m => m.id === ts.assistantMessageId)!
      const textEvents = (assistant.timelineEvents || []).filter(e => e.type === 'text')
      expect(textEvents).toHaveLength(2)
      expect(textEvents[0].content).toBe('我先确认环境')
      // 修复前：第二个事件内容是「我先确认环境\n\n环境确认完毕」，工具前文本重复渲染
      expect(textEvents[1].content).toBe('环境确认完毕')
      // message.content 仍承载整轮全文（历史持久化 / 非 timeline 渲染依赖它）
      expect(assistant.content).toBe('我先确认环境\n\n环境确认完毕')
    } finally {
      ;(turn as any).endTurn('sess-text-dup', ts)
    }
  })
})

describe('Turn 工具输入流式提取 (Write 卡片逐行渲染数据源)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  /** 模拟一次工具调用的 stream_event（partial_json 为原始 JSON 文本，代码以 \n 转义传输） */
  function fireToolStreamEvent(
    fake: ReturnType<typeof makeFakeApi>,
    sessionId: string,
    ev: { type: string; content_block?: any; delta?: any },
  ) {
    fake._handlers.onStreamEvent({ sessionId, data: { event: ev } })
  }

  it('input_json_delta 节流提取 content 字段并完整反转义换行，流式期间逐行可见', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-write-stream')
    sessionStore.addMessage({ role: 'user', content: 'write a file' }, 'sess-write-stream')

    fireToolStreamEvent(fake, 'sess-write-stream', {
      type: 'content_block_start',
      content_block: { type: 'tool_use', id: 'tu-w1', name: 'Write' },
    })
    fireToolStreamEvent(fake, 'sess-write-stream', {
      type: 'content_block_delta',
      delta: { type: 'input_json_delta', partial_json: '{"file_path":"/tmp/a.ts","content":"const a = 1\\nconst b = 2' },
    })

    const getTool = () => sessionStore.sessions
      .find(s => s.id === 'sess-write-stream')!
      .messages.find(m => m.role === 'assistant')!
      .toolCalls?.find(tc => tc.id === 'tu-w1')

    // 工具卡片在 content_block_start 时即创建
    expect(getTool()).toBeTruthy()
    // 节流窗口（100ms）内尚未写入
    expect(getTool()?.input.content).toBeUndefined()

    vi.advanceTimersByTime(100)

    // content 提取 + \n 反转义（否则整段代码会挤成一行，无法逐行流式渲染）
    expect(getTool()?.input.file_path).toBe('/tmp/a.ts')
    expect(getTool()?.input.content).toBe('const a = 1\nconst b = 2')
  })

  it('content_block_stop 用完整 JSON 覆盖部分提取，迟到的节流刷新不回退完整 input', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-write-stream-2')
    sessionStore.addMessage({ role: 'user', content: 'write a file' }, 'sess-write-stream-2')

    fireToolStreamEvent(fake, 'sess-write-stream-2', {
      type: 'content_block_start',
      content_block: { type: 'tool_use', id: 'tu-w2', name: 'Write' },
    })
    fireToolStreamEvent(fake, 'sess-write-stream-2', {
      type: 'content_block_delta',
      delta: { type: 'input_json_delta', partial_json: '{"file_path":"/tmp/b.ts","content":"par' },
    })
    fireToolStreamEvent(fake, 'sess-write-stream-2', {
      type: 'content_block_delta',
      delta: { type: 'input_json_delta', partial_json: 'tial code"}' },
    })
    fireToolStreamEvent(fake, 'sess-write-stream-2', { type: 'content_block_stop' })

    const getTool = () => sessionStore.sessions
      .find(s => s.id === 'sess-write-stream-2')!
      .messages.find(m => m.role === 'assistant')!
      .toolCalls?.find(tc => tc.id === 'tu-w2')

    // stop 时整体解析完整 JSON，立即生效
    expect(getTool()?.input).toEqual({ file_path: '/tmp/b.ts', content: 'partial code' })

    // 已排程的节流 flush 到期后不得用陈旧分片覆盖完整 input
    vi.advanceTimersByTime(300)
    expect(getTool()?.input).toEqual({ file_path: '/tmp/b.ts', content: 'partial code' })
  })

  it('部分值末尾挂着不完整的转义序列时安全解码', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-write-stream-3')
    sessionStore.addMessage({ role: 'user', content: 'write a file' }, 'sess-write-stream-3')

    fireToolStreamEvent(fake, 'sess-write-stream-3', {
      type: 'content_block_start',
      content_block: { type: 'tool_use', id: 'tu-w3', name: 'Write' },
    })
    // 值以落单的反斜杠结尾（转义序列尚未传完）
    fireToolStreamEvent(fake, 'sess-write-stream-3', {
      type: 'content_block_delta',
      delta: { type: 'input_json_delta', partial_json: '{"content":"abc\\' },
    })

    vi.advanceTimersByTime(100)

    const tool = sessionStore.sessions
      .find(s => s.id === 'sess-write-stream-3')!
      .messages.find(m => m.role === 'assistant')!
      .toolCalls?.find(tc => tc.id === 'tu-w3')
    expect(tool?.input.content).toBe('abc')
  })
})

describe('Turn sendMessage', () => {
  beforeEach(() => { setActivePinia(createPinia()) })

  it('sendMessage 创建 user message 并调用 api.claudeCode.sendMessage', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-send')
    sessionStore.selectSession('sess-send')

    await turn.sendMessage('hello world', undefined, undefined)

    const session = sessionStore.sessions.find(s => s.id === 'sess-send')!
    expect(session.messages[0].role).toBe('user')
    expect(session.messages[0].content).toBe('hello world')
    expect(fake.claudeCode.sendMessage).toHaveBeenCalledWith(
      'sess-send', 'hello world', undefined, expect.objectContaining({ clientMessageId: session.messages[0].id })
    )
  })

  it('abort 标记 userAbortedSessions 并调用 api.claudeCode.abort', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-abort')
    sessionStore.selectSession('sess-abort')

    await turn.abort()

    expect(fake.claudeCode.abort).toHaveBeenCalledWith('sess-abort')
    expect(turn.getIsLoading('sess-abort')).toBe(false)
  })

  it('sendMessage 检测到同会话已有 turn 在飞行时拒绝派发，且不留下孤儿气泡', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-concurrent')
    sessionStore.selectSession('sess-concurrent')

    // 模拟已有一个 turn 在飞行
    const existingTs = (turn as any).beginTurn('sess-concurrent', { isAutonomous: false })
    try {
      const beforeMessages = sessionStore.sessions.find(s => s.id === 'sess-concurrent')!.messages.length

      await expect(turn.sendMessage('second message', undefined, undefined))
        .rejects.toMatchObject({ code: 'turn-in-flight' })

      // 气泡不再被贴上：这条正文到不了引擎，留着只会等不到回复
      const session = sessionStore.sessions.find(s => s.id === 'sess-concurrent')!
      expect(session.messages.length).toBe(beforeMessages)
      expect(fake.claudeCode.sendMessage).not.toHaveBeenCalled()
    } finally {
      ;(turn as any).endTurn('sess-concurrent', existingTs)
    }
  })
})

describe('Turn 立即发送（安全点插话）', () => {
  beforeEach(() => { setActivePinia(createPinia()) })

  /** 造一条待发送消息的字面量（与 ChatInput 入队形状一致） */
  function pendingMsg(id: string, content: string): any {
    return {
      id,
      content,
      attachments: [],
      images: [],
      displayLabel: content,
      priority: 'later',
      createdAt: Date.now(),
    }
  }

  function setupSession() {
    const fake = makeFakeApi()
    const sessionStore = useChatSessionStore()
    const sid = 'sess-steer'
    sessionStore.createSession('Test', undefined, sid)
    sessionStore.selectSession(sid)
    return { fake, sessionStore, sid }
  }

  it('没有在飞回合时返回 false，队列保持原样', async () => {
    const { fake, sid } = setupSession()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const msg = pendingMsg('m1', '补充')
    turn.addPendingMessage(sid, msg)

    expect(turn.steerPendingMessage(sid, msg.id)).toBe(false)
    expect(turn.getPendingMessages(sid)).toHaveLength(1)
    expect(turn.getPendingMessages(sid)[0].priority).toBe('later')
    expect(fake.claudeCode.abort).not.toHaveBeenCalled()
  })

  it('在飞且无工具在跑时：消息提到队首并立即中止本轮', async () => {
    const { fake, sid } = setupSession()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    ;(turn as any).beginTurn(sid, { isAutonomous: false })
    const later = pendingMsg('m-later', '先排着的')
    const target = pendingMsg('m-target', '补充')
    turn.addPendingMessage(sid, later)
    turn.addPendingMessage(sid, target)

    expect(turn.steerPendingMessage(sid, target.id)).toBe(true)
    const pending = turn.getPendingMessages(sid)
    expect(pending[0]).toMatchObject({ id: target.id, priority: 'now' })
    expect(pending[1].id).toBe(later.id)

    await new Promise(resolve => setTimeout(resolve, 0))
    expect(fake.claudeCode.abort).toHaveBeenCalledWith(sid)
    expect(turn.getIsLoading(sid)).toBe(false)
  })

  it('工具有回包前不中止；工具收尾后自动在安全点中止', async () => {
    const { fake, sessionStore, sid } = setupSession()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const ts = (turn as any).beginTurn(sid, { isAutonomous: false })
    const assistant = sessionStore.sessions
      .find(s => s.id === sid)!
      .messages.find(m => m.id === ts.assistantMessageId)!
    assistant.toolCalls = [{ id: 'tool-1', name: 'Bash', input: {}, status: 'running', startTime: Date.now() }]

    const target = pendingMsg('m-tool', '补充')
    turn.addPendingMessage(sid, target)

    expect(turn.steerPendingMessage(sid, target.id)).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 0))
    // 工具还在跑：先等，别把命令砍在半路
    expect(fake.claudeCode.abort).not.toHaveBeenCalled()
    expect(turn.getIsLoading(sid)).toBe(true)

    fake._handlers.onToolResult?.({ sessionId: sid, data: { tool_use_id: 'tool-1', content: 'done' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(fake.claudeCode.abort).toHaveBeenCalledWith(sid)
    expect(turn.getIsLoading(sid)).toBe(false)
  })

  it('工具迟迟不收尾时按超时兜底中止（async Agent 场景）', async () => {
    vi.useFakeTimers()
    try {
      const { fake, sessionStore, sid } = setupSession()
      const { useTurnStore } = await import('../turn')
      const turn = useTurnStore(fake as any)
      const ts = (turn as any).beginTurn(sid, { isAutonomous: false })
      const assistant = sessionStore.sessions
        .find(s => s.id === sid)!
        .messages.find(m => m.id === ts.assistantMessageId)!
      assistant.toolCalls = [{ id: 'tool-async', name: 'Agent', input: {}, status: 'running', startTime: Date.now() }]

      const target = pendingMsg('m-timeout', '补充')
      turn.addPendingMessage(sid, target)
      expect(turn.steerPendingMessage(sid, target.id)).toBe(true)

      await vi.advanceTimersByTimeAsync(15_000)
      await vi.advanceTimersByTimeAsync(0)
      expect(fake.claudeCode.abort).toHaveBeenCalledWith(sid)
    } finally {
      vi.useRealTimers()
    }
  })

  it('插话触发的收口会被宿主消费一次，用于延迟 flush', async () => {
    const { fake, sid } = setupSession()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    ;(turn as any).beginTurn(sid, { isAutonomous: false })
    const target = pendingMsg('m-flush', '补充')
    turn.addPendingMessage(sid, target)

    expect(turn.steerPendingMessage(sid, target.id)).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(turn.consumeSteerAbortFlush(sid)).toBe(true)
    expect(turn.consumeSteerAbortFlush(sid)).toBe(false)
  })
})

/**
 * 自动重试期间，handleError 只把 turn 标成 settled 而不 endTurn（重试还要复用同一个
 * ts）。这条「停在 turnStates 里的 settled turn」必须有人收口 —— 否则 sendMessage 的
 * 在飞检查会永久吞掉该会话之后的每条消息：用户气泡已经贴上屏幕，引擎却永远收不到，
 * 表现就是「点了停止之后再发什么都没反应」。
 */
describe('Turn 退避中的 auto-retry 不留僵尸 turn', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers()
    vi.spyOn(errorHandler, 'classifyError').mockReturnValue({
      category: ErrorCategory.RATE_LIMIT,
      title: '请求过于频繁',
      message: 'API 返回 429 速率限制错误，请稍后重试。',
      technicalDetail: '429 rpm exhausted',
      retryable: true,
      originalError: new Error('429 rpm exhausted'),
      timestamp: Date.now(),
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('退避期间点停止会收口 parked turn，之后的消息真的送到引擎', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-parked')
    sessionStore.selectSession('sess-parked')

    // 一轮在飞的 turn 被 429 打断 → handleError 排起自动重试，ts 停在 map 里等退避
    ;(turn as any).beginTurn('sess-parked', { isAutonomous: false })
    fake._handlers.onError?.({ sessionId: 'sess-parked', data: { message: '429 rpm exhausted' } })
    await vi.advanceTimersByTimeAsync(0)
    expect(turn.getIsLoading('sess-parked')).toBe(true)

    await turn.abort()
    expect(turn.getIsLoading('sess-parked')).toBe(false)

    // 退避到点：重试已被取消，此时若没人收口，这条 turn 会永远挡路
    await vi.advanceTimersByTimeAsync(10_000)

    fake.claudeCode.sendMessage.mockClear()
    await turn.sendMessage('继续', undefined, undefined)

    expect(fake.claudeCode.sendMessage).toHaveBeenCalledWith(
      'sess-parked', '继续', undefined, expect.objectContaining({ clientMessageId: expect.any(String) }),
    )
  })

  it('sendMessage 遇到停在 map 里的 settled 僵尸时自行收口，不吞消息', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-zombie')
    sessionStore.selectSession('sess-zombie')

    // 直接摆出 handleError 自动重试分支留下的形状：已 settled，但没被 endTurn
    const zombie = (turn as any).beginTurn('sess-zombie', { isAutonomous: false })
    zombie.settled = true
    let parkedResolved = false
    zombie.resolve = () => { parkedResolved = true }

    await turn.sendMessage('继续', undefined, undefined)

    expect(fake.claudeCode.sendMessage).toHaveBeenCalledWith(
      'sess-zombie', '继续', undefined, expect.objectContaining({ clientMessageId: expect.any(String) }),
    )
    // 僵尸身上挂着上一次 sendMessage 的 resolve：不叫它就等于让那条 Promise 永远悬着
    expect(parkedResolved).toBe(true)
  })
})

describe('Turn 工具答复', () => {
  beforeEach(() => { setActivePinia(createPinia()) })

  it('submitToolAnswer 调用 api 并 patchToolCall 为 completed', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-tool')
    sessionStore.selectSession('sess-tool')
    const msg = sessionStore.addMessage({ role: 'assistant', content: '', toolCalls: [{ id: 'tc1', name: 'Read', input: {}, status: 'running', startTime: 0, endTime: 0 }] }, 'sess-tool')

    await turn.submitToolAnswer('sess-tool', msg.id, 'tc1', { path: '/a' })

    expect(fake.claudeCode.submitToolAnswer).toHaveBeenCalledWith('sess-tool', 'tc1', { path: '/a' })
    const updated = sessionStore.sessions.find(s => s.id === 'sess-tool')!.messages.find(m => m.id === msg.id)!
    expect(updated.toolCalls!.find(t => t.id === 'tc1')!.status).toBe('completed')
  })
})

describe('Turn 权限裁决', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    permissionService.clear()
  })

  it('onPermissionRequest 事件填充 pendingPermissions', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)

    fake._handlers.onPermissionRequest({
      sessionId: 'sess-perm',
      data: { toolUseId: 'tu1', toolName: 'Bash', requestId: 'req1', toolName2: 'Bash' },
    })

    expect(turn.hasPendingPermissionForToolUse('tu1', 'sess-perm')).toBe(true)
  })

  it('allowPermission 调用 api.allowPermission 并 patchToolCall', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-perm')
    sessionStore.selectSession('sess-perm')
    const msg = sessionStore.addMessage({ role: 'assistant', content: '', toolCalls: [{ id: 'tu1', name: 'Bash', input: {}, status: 'running', startTime: 0, endTime: 0 }] }, 'sess-perm')

    fake._handlers.onPermissionRequest({ sessionId: 'sess-perm', data: { toolUseId: 'tu1', toolName: 'Bash', requestId: 'req1' } })
    await turn.allowPermission(msg.id, 'tu1', { command: 'ls' })

    expect(fake.claudeCode.allowPermission).toHaveBeenCalledWith('sess-perm', 'req1', { command: 'ls' }, undefined, undefined)
    const updated = sessionStore.sessions.find(s => s.id === 'sess-perm')!.messages.find(m => m.id === msg.id)!
    expect(updated.toolCalls!.find(t => t.id === 'tu1')!.status).toBe('completed')
    expect(turn.hasPendingPermissionForToolUse('tu1', 'sess-perm')).toBe(false)
  })

  it('denyPermission 调用 api.denyPermission', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-perm')
    sessionStore.selectSession('sess-perm')
    const msg = sessionStore.addMessage({ role: 'assistant', content: '', toolCalls: [{ id: 'tu1', name: 'Bash', input: {}, status: 'running', startTime: 0, endTime: 0 }] }, 'sess-perm')

    fake._handlers.onPermissionRequest({ sessionId: 'sess-perm', data: { toolUseId: 'tu1', toolName: 'Bash', requestId: 'req1' } })
    await turn.denyPermission(msg.id, 'tu1', 'nope')

    expect(fake.claudeCode.denyPermission).toHaveBeenCalledWith('sess-perm', 'req1', 'nope', {})
  })

  it('allowPermission 可传入 sessionId，不依赖 currentSessionId', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-active')
    sessionStore.createSession('Test', undefined, 'sess-pane')
    sessionStore.selectSession('sess-active')
    const msg = sessionStore.addMessage({ role: 'assistant', content: '', toolCalls: [{ id: 'tu1', name: 'Bash', input: {}, status: 'running', startTime: 0, endTime: 0 }] }, 'sess-pane')

    fake._handlers.onPermissionRequest({ sessionId: 'sess-pane', data: { toolUseId: 'tu1', toolName: 'Bash', requestId: 'req1' } })
    await turn.allowPermission(msg.id, 'tu1', { command: 'ls' }, undefined, undefined, 'sess-pane')

    expect(fake.claudeCode.allowPermission).toHaveBeenCalledWith('sess-pane', 'req1', { command: 'ls' }, undefined, undefined)
    const updated = sessionStore.sessions.find(s => s.id === 'sess-pane')!.messages.find(m => m.id === msg.id)!
    expect(updated.toolCalls!.find(t => t.id === 'tu1')!.status).toBe('completed')
  })

  it('denyPermission 可传入 sessionId，不依赖 currentSessionId', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-active')
    sessionStore.createSession('Test', undefined, 'sess-pane')
    sessionStore.selectSession('sess-active')
    const msg = sessionStore.addMessage({ role: 'assistant', content: '', toolCalls: [{ id: 'tu1', name: 'Bash', input: {}, status: 'running', startTime: 0, endTime: 0 }] }, 'sess-pane')

    fake._handlers.onPermissionRequest({ sessionId: 'sess-pane', data: { toolUseId: 'tu1', toolName: 'Bash', requestId: 'req1' } })
    await turn.denyPermission(msg.id, 'tu1', 'nope', {}, 'sess-pane')

    expect(fake.claudeCode.denyPermission).toHaveBeenCalledWith('sess-pane', 'req1', 'nope', {})
  })

  describe('answerToolPrompt', () => {
    it('DM 会话不是 currentSessionId 时，提交答案走 allowPermission 而不是 submitToolAnswer', async () => {
      const fake = makeFakeApi()
      const { useTurnStore } = await import('../turn')
      const turn = useTurnStore(fake as any)
      const sessionStore = useChatSessionStore()
      sessionStore.createSession('Chat', undefined, 'sess-chat')
      sessionStore.createSession('Scout', undefined, 'sess-dm', { sessionType: 'teammateDm', activate: false })
      sessionStore.selectSession('sess-chat')
      const msg = sessionStore.addMessage({ role: 'assistant', content: '', toolCalls: [{ id: 'tu-dm', name: 'AskUserQuestion', input: {}, status: 'running', startTime: 0, endTime: 0 }] }, 'sess-dm')

      fake._handlers.onPermissionRequest({ sessionId: 'sess-dm', data: { toolUseId: 'tu-dm', toolName: 'AskUserQuestion', requestId: 'req-dm' } })
      const updatedInput = { questions: [{ question: 'q', options: [] }], answers: { q: 'a' } }
      await turn.answerToolPrompt('sess-dm', msg.id, 'tu-dm', { kind: 'submit', updatedInput })

      expect(fake.claudeCode.allowPermission).toHaveBeenCalledWith('sess-dm', 'req-dm', updatedInput, undefined, undefined)
      expect(fake.claudeCode.submitToolAnswer).not.toHaveBeenCalled()
      expect(turn.hasPendingPermissionForToolUse('tu-dm', 'sess-dm')).toBe(false)
      const updated = sessionStore.sessions.find(s => s.id === 'sess-dm')!.messages.find(m => m.id === msg.id)!
      expect(updated.toolCalls!.find(t => t.id === 'tu-dm')!.status).toBe('completed')
    })

    it('跳过走 denyPermission，不往 stdin 写 tool_result', async () => {
      const fake = makeFakeApi()
      const { useTurnStore } = await import('../turn')
      const turn = useTurnStore(fake as any)
      const sessionStore = useChatSessionStore()
      sessionStore.createSession('Scout', undefined, 'sess-dm', { sessionType: 'teammateDm', activate: false })
      const msg = sessionStore.addMessage({ role: 'assistant', content: '', toolCalls: [{ id: 'tu-dm', name: 'AskUserQuestion', input: {}, status: 'running', startTime: 0, endTime: 0 }] }, 'sess-dm')

      fake._handlers.onPermissionRequest({ sessionId: 'sess-dm', data: { toolUseId: 'tu-dm', toolName: 'AskUserQuestion', requestId: 'req-dm' } })
      await turn.answerToolPrompt('sess-dm', msg.id, 'tu-dm', { kind: 'skip' })

      expect(fake.claudeCode.denyPermission).toHaveBeenCalledWith('sess-dm', 'req-dm', expect.any(String), {})
      expect(fake.claudeCode.skipToolAnswer).not.toHaveBeenCalled()
    })

    it('会话内查不到 pending 时按 toolUseId 跨会话找回，并把 control_response 送回它真正所属的会话', async () => {
      const fake = makeFakeApi()
      const { useTurnStore } = await import('../turn')
      const turn = useTurnStore(fake as any)
      const sessionStore = useChatSessionStore()
      sessionStore.createSession('Scout', undefined, 'sess-dm', { sessionType: 'teammateDm', activate: false })
      const msg = sessionStore.addMessage({ role: 'assistant', content: '', toolCalls: [{ id: 'tu-dm', name: 'AskUserQuestion', input: {}, status: 'running', startTime: 0, endTime: 0 }] }, 'sess-dm')

      fake._handlers.onPermissionRequest({ sessionId: 'sess-dm', data: { toolUseId: 'tu-dm', toolName: 'AskUserQuestion', requestId: 'req-dm' } })
      // 面板传了个不对的会话 id：不能因此掉进 tool_result 通道
      await turn.answerToolPrompt('sess-other', msg.id, 'tu-dm', { kind: 'submit', updatedInput: { answers: { q: 'a' } } })

      expect(fake.claudeCode.allowPermission).toHaveBeenCalledWith('sess-dm', 'req-dm', { answers: { q: 'a' } }, undefined, undefined)
      expect(fake.claudeCode.submitToolAnswer).not.toHaveBeenCalled()
    })

    it('没有任何 pending 询问（引擎自动批准）时回落到 submitToolAnswer', async () => {
      const fake = makeFakeApi()
      const { useTurnStore } = await import('../turn')
      const turn = useTurnStore(fake as any)
      const sessionStore = useChatSessionStore()
      sessionStore.createSession('Scout', undefined, 'sess-dm', { sessionType: 'teammateDm', activate: false })
      const msg = sessionStore.addMessage({ role: 'assistant', content: '', toolCalls: [{ id: 'tu-dm', name: 'Read', input: {}, status: 'running', startTime: 0, endTime: 0 }] }, 'sess-dm')

      await turn.answerToolPrompt('sess-dm', msg.id, 'tu-dm', { kind: 'submit', updatedInput: { answers: { q: 'a' } } })

      expect(fake.claudeCode.allowPermission).not.toHaveBeenCalled()
      expect(fake.claudeCode.submitToolAnswer).toHaveBeenCalledWith('sess-dm', 'tu-dm', { q: 'a' })
    })
  })
})

describe('Turn pending messages', () => {
  beforeEach(() => { setActivePinia(createPinia()) })

  it('addPendingMessage 入队后 getPendingMessages 返回该消息，recallPendingMessage 取出并从队列移除', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)

    const msg = {
      id: 'pm1',
      content: 'test pending',
      attachments: [],
      images: [],
      priority: 'later' as const,
      createdAt: Date.now(),
    }
    turn.addPendingMessage('sess-pm', msg)
    expect(turn.getPendingMessages('sess-pm')).toHaveLength(1)
    expect(turn.getPendingMessages('sess-pm')[0].id).toBe('pm1')

    const recalled = turn.recallPendingMessage('sess-pm', 'pm1')
    expect(recalled?.id).toBe('pm1')
    expect(turn.getPendingMessages('sess-pm')).toHaveLength(0)
  })

  it('removePendingMessage 按消息 id 删除条目，clearPendingMessages 清空整个会话队列', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)

    turn.addPendingMessage('sess-pm2', { id: 'm1', content: 'a', attachments: [], images: [], priority: 'later' as const, createdAt: 1 })
    turn.addPendingMessage('sess-pm2', { id: 'm2', content: 'b', attachments: [], images: [], priority: 'later' as const, createdAt: 2 })

    turn.removePendingMessage('sess-pm2', 'm1')
    expect(turn.getPendingMessages('sess-pm2')).toHaveLength(1)
    expect(turn.getPendingMessages('sess-pm2')[0].id).toBe('m2')

    // recall 不存在的消息返回 undefined，队列不变
    expect(turn.recallPendingMessage('sess-pm2', 'nope')).toBeUndefined()
    expect(turn.getPendingMessages('sess-pm2')).toHaveLength(1)

    turn.clearPendingMessages('sess-pm2')
    expect(turn.getPendingMessages('sess-pm2')).toHaveLength(0)
    // 不存在的会话也安全
    expect(turn.getPendingMessages('never')).toHaveLength(0)
  })
})

describe('Turn 生命周期边界场景', () => {
  beforeEach(() => { setActivePinia(createPinia()) })

  // 用例 4：abort 后残留事件不创建 autonomous turn
  // 验证 userAbortedSessions 守卫：abort 后到达的 onToolUse 事件应被 ensureTurn 丢弃，
  // 不创建 autonomous turn，也不追加 assistant 消息（防止会话「自动恢复运行」）。
  it('abort 后残留 onToolUse 事件不创建 autonomous turn', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-a')
    sessionStore.selectSession('sess-a')
    sessionStore.addMessage({ role: 'user', content: 'hi' }, 'sess-a')

    await turn.abort()  // 标记 userAbortedSessions

    // 模拟 abort 后引擎残留事件
    fake._handlers.onToolUse({ sessionId: 'sess-a', data: { id: 'tu1', name: 'Bash', input: {} } })
    // 不应创建 turn，不应 appendMessage
    expect(turn.getIsLoading('sess-a')).toBe(false)
    const session = sessionStore.sessions.find(s => s.id === 'sess-a')!
    // 不应有新的 assistant 消息（只有原本的 user 消息）
    expect(session.messages.filter(m => m.role === 'assistant')).toHaveLength(0)
  })

  // 用例 5：并发多 turn 互不污染
  // 验证多 sessionId 场景下 sendMessage 各自写入对应会话，不串扰。
  it('两个 sessionId 同时 sendMessage 互不污染', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('A', undefined, 'sess-a')
    sessionStore.createSession('B', undefined, 'sess-b')

    // sendMessage 使用 currentSessionId，需在发送前切换
    sessionStore.selectSession('sess-a')
    await turn.sendMessage('msg-a', undefined, undefined)
    sessionStore.selectSession('sess-b')
    await turn.sendMessage('msg-b', undefined, undefined)

    const sessionA = sessionStore.sessions.find(s => s.id === 'sess-a')!
    const sessionB = sessionStore.sessions.find(s => s.id === 'sess-b')!
    expect(sessionA.messages[0].content).toBe('msg-a')
    expect(sessionB.messages[0].content).toBe('msg-b')
    // 互不污染：A 中不含 msg-b，B 中不含 msg-a
    expect(sessionA.messages.some(m => m.content === 'msg-b')).toBe(false)
    expect(sessionB.messages.some(m => m.content === 'msg-a')).toBe(false)
  })

  // 用例 6（简化版）：auto-retry API 存在性
  // 完整 429 自动重试状态机涉及 fake timers + 退避 + 引擎重启，过于复杂；
  // 此处验证 retryStates 初始为空 Map 且 cancelRetry 为可调用函数，
  // 至少覆盖 auto-retry 公共 API 的存在性与初始状态。
  it('retryStates 初始为空 Map，cancelRetry 是可调用函数', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    // retryStates 在 Pinia setup store 中可能被 unwrap 为 Map，也可能保留为 Ref<Map>
    const rs: any = turn.retryStates
    const map = rs instanceof Map ? rs : rs?.value
    expect(map).toBeInstanceOf(Map)
    expect(map.size).toBe(0)
    expect(typeof turn.cancelRetry).toBe('function')
  })

  it('完成汇总使用本轮流式响应的实际模型，而不是设置中的当前模型', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-model-meta')
    sessionStore.addMessage({ role: 'user', content: 'which model?' }, 'sess-model-meta')

    // message_start 是引擎报告本轮实际模型的权威事件；随后 result 触发完成汇总。
    fake._handlers.onStreamEvent({
      sessionId: 'sess-model-meta',
      data: { type: 'message_start', message: { model: 'deepseek-v4-flash' } },
    })
    fake._handlers.onResult({
      sessionId: 'sess-model-meta',
      data: { result: 'I am DeepSeek', usage: { input_tokens: 10, output_tokens: 4 } },
    })

    const session = sessionStore.sessions.find(s => s.id === 'sess-model-meta')!
    const assistant = session.messages.find(message => message.role === 'assistant')
    expect(assistant?.metadata?.model).toBe('deepseek-v4-flash')
  })
})

describe('Turn 长时间等待', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it.each([false, true])('无事件不会自动结束 turn（isAutonomous=%s）', async (isAutonomous) => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-to')

    const resolve = vi.fn()
    const ts = turn.beginTurn('sess-to', { isAutonomous, resolve })
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    expect(ts.settled).toBe(false)
    expect(turn.getIsLoading('sess-to')).toBe(true)
    expect(resolve).not.toHaveBeenCalled()
    expect(fake.claudeCode.abort).not.toHaveBeenCalled()
    const session = sessionStore.sessions.find(s => s.id === 'sess-to')!
    expect(session.processStatus).toBe('active')

    fake._handlers.onResult({ sessionId: 'sess-to', data: { result: 'done' } })
    expect(turn.getIsLoading('sess-to')).toBe(false)
    expect(resolve).toHaveBeenCalledOnce()
    expect(session.processStatus).toBe('idle')
  })

  it.each([false, true])('提问在后续流事件到达后仍无限等待，回答后继续原轮次（permission=%s）', async (withPermission) => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessions = useChatSessionStore()
    const sid = 'sess-question-wait'
    sessions.createSession('Test', undefined, sid)
    const resolve = vi.fn()
    const ts = turn.beginTurn(sid, { isAutonomous: false, resolve })
    const input = { questions: [{ question: 'Which path?', header: 'Path', options: [{ label: 'A', description: 'Path A' }], multiSelect: false }] }
    fake._handlers.onToolUse({ sessionId: sid, data: { id: 'question-1', name: 'AskUserQuestion', input } })
    if (withPermission) {
      fake._handlers.onPermissionRequest({ sessionId: sid, data: { requestId: 'req-wait', toolUseId: 'question-1', toolName: 'AskUserQuestion', input } })
    }
    // CLI 可在权限请求后发送剩余流事件，不能因此重新启用自动结算。
    fake._handlers.onStreamEvent({ sessionId: sid, data: { type: 'message_stop' } })
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    expect(ts.settled).toBe(false)
    expect(turn.getIsLoading(sid)).toBe(true)
    expect(resolve).not.toHaveBeenCalled()
    const session = sessions.sessions.find(s => s.id === sid)!
    const message = session.messages.find(m => m.id === ts.assistantMessageId)!
    expect(message.toolCalls?.find(tc => tc.id === 'question-1')?.status).not.toBe('completed')
    expect(fake.claudeCode.abort).not.toHaveBeenCalled()
    expect(fake.claudeCode.skipToolAnswer).not.toHaveBeenCalled()

    const answers = { 'Which path?': 'A' }
    if (withPermission) {
      const updatedInput = { ...input, answers }
      await turn.allowPermission(ts.assistantMessageId, 'question-1', updatedInput, undefined, undefined, sid)
      expect(fake.claudeCode.allowPermission).toHaveBeenCalledWith(sid, 'req-wait', updatedInput, undefined, undefined)
      expect(turn.hasPendingPermissionForToolUse('question-1', sid)).toBe(false)
    } else {
      await turn.submitToolAnswer(sid, ts.assistantMessageId, 'question-1', answers)
      expect(fake.claudeCode.submitToolAnswer).toHaveBeenCalledWith(sid, 'question-1', answers)
    }
    expect(ts.settled).toBe(false)
    fake._handlers.onResult({ sessionId: sid, data: { result: 'continued' } })
    expect(turn.getIsLoading(sid)).toBe(false)
    expect(resolve).toHaveBeenCalledOnce()
    permissionService.consumePermissionFor('question-1', sid)
  })

  it('长时间等待后仍可主动停止，残留流事件不会重启会话', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessions = useChatSessionStore()
    const sid = 'sess-wait-abort'
    sessions.createSession('Test', undefined, sid)
    sessions.currentSessionId = sid
    const resolve = vi.fn()
    const ts = turn.beginTurn(sid, { isAutonomous: false, resolve })
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000)
    expect(turn.getIsLoading(sid)).toBe(true)

    await turn.abort()
    expect(fake.claudeCode.abort).toHaveBeenCalledWith(sid)
    expect(ts.settled).toBe(true)
    expect(resolve).toHaveBeenCalledOnce()
    fake._handlers.onStreamEvent({ sessionId: sid, data: { type: 'message_stop' } })
    expect(turn.getIsLoading(sid)).toBe(false)
    expect(sessions.sessions.find(s => s.id === sid)?.messages).toHaveLength(1)
  })
})

// ── 时间线占位事件边界收口（"正在回复"等待指示的前提）──
// AgentTimeline.isWaitingForLlm 依据「turn 内无 running/pending 时间线事件」
// 判定工具结束后的"等待 LLM 下一轮响应"间隙。thinking / text 占位事件若跨块、
// 跨轮残留 running 状态，等待指示将永不显示（回归：thinkingEnabled 默认开启时，
// 工具调用结束等待 LLM 回复期间界面无任何进行中提示）。
describe('Turn 时间线占位事件边界收口', () => {
  beforeEach(() => { setActivePinia(createPinia()) })

  function getAssistantMessage(sessionStore: ReturnType<typeof useChatSessionStore>, sid: string, assistantMessageId: string) {
    const session = sessionStore.sessions.find(s => s.id === sid)!
    return session.messages.find(m => m.id === assistantMessageId)!
  }

  it('thinking 块在 tool_use 块开始时收口，工具结果返回后无残留 running 事件', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    const sid = 'sess-gap-thinking'
    sessionStore.createSession('Test', undefined, sid)
    const ts = turn.beginTurn(sid, { isAutonomous: false })

    // 第一轮：thinking → tool_use（协议上 thinking 块结束只有 content_block_stop，
    // 无任何 thinking 类事件跟随）
    fake._handlers.onStreamEvent({ sessionId: sid, data: { type: 'message_start', message: { model: 'test-model' } } })
    fake._handlers.onStreamEvent({ sessionId: sid, data: { type: 'content_block_start', content_block: { type: 'thinking' } } })
    fake._handlers.onStreamEvent({ sessionId: sid, data: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '需要先查看文件' } } })
    fake._handlers.onStreamEvent({ sessionId: sid, data: { type: 'content_block_start', content_block: { type: 'tool_use', id: 'tool-1', name: 'Read' } } })

    // 工具执行完成，返回结果 —— 此后进入"等待 LLM 下一轮响应"间隙
    fake._handlers.onToolResult({ sessionId: sid, data: { tool_use_id: 'tool-1', output: 'file content' } })

    const message = getAssistantMessage(sessionStore, sid, ts.assistantMessageId)
    const runningEvents = (message.timelineEvents || []).filter(e => e.status === 'running' || e.status === 'pending')
    expect(runningEvents).toHaveLength(0)
    const reasoningEvent = (message.timelineEvents || []).find(e => e.type === 'reasoning')
    expect(reasoningEvent?.status).toBe('completed')
    expect(message.toolCalls?.find(tc => tc.id === 'tool-1')?.status).toBe('completed')
    // turn 仍未结算（等待下一轮），loading 保持
    expect(ts.settled).toBe(false)
    expect(turn.getIsLoading(sid)).toBe(true)

    turn.endTurn(sid, ts)
  })

  it('message_delta/message_stop 在轮次边界收口仍在 running 的 text 占位，且不结算 turn', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    const sid = 'sess-gap-text'
    sessionStore.createSession('Test', undefined, sid)
    const ts = turn.beginTurn(sid, { isAutonomous: false })

    fake._handlers.onStreamEvent({ sessionId: sid, data: { type: 'content_block_start', content_block: { type: 'text' } } })
    fake._handlers.onStreamEvent({ sessionId: sid, data: { type: 'content_block_delta', delta: { type: 'text_delta', text: '第一轮回答' } } })
    // 一轮流式消息结束（stop_reason=tool_use 场景），turn 保持活跃等待工具执行
    fake._handlers.onStreamEvent({ sessionId: sid, data: { type: 'message_delta', delta: { stop_reason: 'tool_use' } } })
    fake._handlers.onStreamEvent({ sessionId: sid, data: { type: 'message_stop' } })

    const message = getAssistantMessage(sessionStore, sid, ts.assistantMessageId)
    const runningEvents = (message.timelineEvents || []).filter(e => e.status === 'running' || e.status === 'pending')
    expect(runningEvents).toHaveLength(0)
    // 轮次边界收口不等于 turn 结算：loading 保持，等待引擎后续事件
    expect(ts.settled).toBe(false)
    expect(turn.getIsLoading(sid)).toBe(true)

    turn.endTurn(sid, ts)
  })
})

describe('Turn 流式增量节流', () => {
  beforeEach(() => { setActivePinia(createPinia()) })

  it('合并 thinking 增量并在时间窗口到期后一次写入消息', async () => {
    vi.useFakeTimers()
    try {
      const fake = makeFakeApi()
      const { useTurnStore } = await import('../turn')
      const turn = useTurnStore(fake as any)
      const sessionStore = useChatSessionStore()
      const sid = 'sess-think-throttle'
      sessionStore.createSession('Test', undefined, sid)
      const ts = turn.beginTurn(sid, { isAutonomous: false })

      fake._handlers.onStreamEvent({ sessionId: sid, data: { type: 'content_block_start', content_block: { type: 'thinking' } } })
      fake._handlers.onStreamEvent({ sessionId: sid, data: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '先读 ' } } })
      fake._handlers.onStreamEvent({ sessionId: sid, data: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: '文件再修改' } } })

      const message = sessionStore.sessions.find(s => s.id === sid)!.messages.find(m => m.id === ts.assistantMessageId)!
      expect(message.reasoning?.content).toBe('')

      await vi.advanceTimersByTimeAsync(50)
      expect(message.reasoning?.content).toBe('先读 文件再修改')

      turn.endTurn(sid, ts)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('Turn 模型失败切换（#170）', () => {
  beforeEach(() => { setActivePinia(createPinia()) })
  afterEach(() => { vi.restoreAllMocks() })

  async function setupSession() {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('../turn')
    const turn = useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    const sessionId = 'sess-model-failover'
    sessionStore.createSession('Test', undefined, sessionId)
    const session = sessionStore.sessions.find(s => s.id === sessionId)!
    session.provider = 'anthropic'
    session.model = 'claude-sonnet-4-6'
    return { fake, turn, session, sessionId }
  }

  it('未产生输出时切到第一个同 provider 的备用模型并写系统提示', async () => {
    const { fake, turn, session, sessionId } = await setupSession()
    session.backupModels = [
      { provider: 'openai', model: 'gpt-5', effort: 'high' },
      { provider: 'anthropic', model: 'claude-haiku-4-5', effort: 'medium' },
    ]

    ;(turn as any).beginTurn(sessionId, { isAutonomous: false })
    fake._handlers.onError({ sessionId, data: { message: 'API Error: 429 rate limit exceeded' } })

    // provider 由全局连接配置决定：跨 provider 的条目跳过，取第一个同 provider 的
    expect(session.model).toBe('claude-haiku-4-5')
    expect(session.modelFailover).toMatchObject({
      reason: 'rate_limit',
      active: { provider: 'anthropic', model: 'claude-haiku-4-5' },
      primary: { model: 'claude-sonnet-4-6' },
    })
    const notice = session.messages.find(m => m.metadata?.modelSwitch)
    expect(notice?.metadata?.modelSwitch).toMatchObject({ kind: 'switched', reason: 'rate_limit' })

    await Promise.resolve()
  })

  it('本回合已经输出文本时如实报错，不换模型（避免重复输出）', async () => {
    const { fake, turn, session, sessionId } = await setupSession()
    session.backupModels = [
      { provider: 'anthropic', model: 'claude-haiku-4-5', effort: 'medium' },
    ]
    vi.spyOn(errorHandler, 'classifyError').mockReturnValue({
      category: ErrorCategory.RATE_LIMIT,
      title: '限流',
      message: '请求过于频繁',
      technicalDetail: '429',
      retryable: false,
      originalError: new Error('429'),
      timestamp: Date.now(),
    })

    ;(turn as any).beginTurn(sessionId, { isAutonomous: false })
    fake._handlers.onAssistant({
      sessionId,
      data: { message: { content: [{ type: 'text', text: '已经写出的正文' }] } },
    })
    fake._handlers.onError({ sessionId, data: { message: 'API Error: 429 rate limit exceeded' } })

    expect(session.model).toBe('claude-sonnet-4-6')
    expect(session.modelFailover).toBeUndefined()
    expect(session.messages.some(m => m.metadata?.modelSwitch)).toBe(false)
  })
})
