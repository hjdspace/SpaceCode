// @vitest-environment jsdom
/**
 * 定时任务发起的会话回合：
 * - 引擎出错时回合要收口成错误卡片，不能把渲染层留在「思考中」；
 * - 定时任务的回合由调度器管生命周期，渲染层不得自动重试重发提示词
 *   （否则会绕过调度器的超时与执行记录，重复执行任务）。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useChatSessionStore } from '@/stores/chatSession'
import { errorHandler } from '@/services/errorHandler'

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
      onToolProgress: noopSubscribe('onToolProgress'),
      onUser: noopSubscribe('onUser'),
      onSystem: noopSubscribe('onSystem'),
      onResult: noopSubscribe('onResult'),
      onExit: noopSubscribe('onExit'),
      onError: noopSubscribe('onError'),
      onPermissionRequest: noopSubscribe('onPermissionRequest'),
      onPermissionRequestCancelled: noopSubscribe('onPermissionRequestCancelled'),
      sendMessage: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
      getSessionStatus: vi.fn().mockResolvedValue(null),
    },
    artifacts: { list: vi.fn().mockResolvedValue({ artifacts: [] }) },
    image: { save: vi.fn() },
    trace: { event: vi.fn() },
    _handlers: handlers,
  }
}

async function setupCronTurn(sessionId: string) {
  const fake = makeFakeApi()
  const { useTurnStore } = await import('@/stores/turn')
  const turnStore = useTurnStore(fake as any)
  fake._handlers.onUser({
    sessionId,
    data: {
      __h5RemoteUserMessage: true,
      messageId: null,
      content: 'run scheduled task',
      projectPath: '/w',
      title: 'nightly',
      timestamp: Date.now(),
      activate: false,
      origin: 'cron',
    },
  })
  return { fake, turnStore }
}

beforeEach(() => {
  setActivePinia(createPinia())
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('定时任务回合的收口与重试策略', () => {
  it('引擎报错时回合立即收口成错误卡片，不自动重试重发', async () => {
    vi.useFakeTimers()
    const handleErrorSpy = vi.spyOn(errorHandler, 'handleError')
    const { fake, turnStore } = await setupCronTurn('sess-cron-error')

    expect(turnStore.getIsLoading('sess-cron-error')).toBe(true)

    fake._handlers.onResult({
      sessionId: 'sess-cron-error',
      data: { is_error: true, result: 'API Error: 429 rate limit exceeded' },
    })

    expect(turnStore.getIsLoading('sess-cron-error')).toBe(false)
    expect(handleErrorSpy).toHaveBeenCalledTimes(1)

    // 自动重试若存在会在退避后重发提示词；定时任务回合不应走到这一步
    await vi.advanceTimersByTimeAsync(120_000)
    expect(fake.claudeCode.sendMessage).not.toHaveBeenCalled()
  })

  it('调度器补发的终态超时 result 能关闭回合并展示错误', async () => {
    vi.useFakeTimers()
    const handleErrorSpy = vi.spyOn(errorHandler, 'handleError')
    const { fake, turnStore } = await setupCronTurn('sess-cron-timeout')

    fake._handlers.onResult({
      sessionId: 'sess-cron-timeout',
      data: {
        is_error: true,
        result: 'CRON_EXECUTION_TIMEOUT: scheduled task timed out after 10 minutes without engine activity',
        noAutoRetry: true,
      },
    })

    expect(turnStore.getIsLoading('sess-cron-timeout')).toBe(false)
    expect(handleErrorSpy).toHaveBeenCalledTimes(1)
    const sessionStore = useChatSessionStore()
    const session = sessionStore.sessions.find(s => s.id === 'sess-cron-timeout')!
    expect(session.processStatus).toBe('idle')
  })
})
