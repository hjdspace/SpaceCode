// @vitest-environment jsdom
/**
 * 上下文用量只看「本次 API 调用的最终 usage」。
 *
 * claude-code 引擎在 content_block_stop 就 yield 了 assistant 消息，那一刻的 usage
 * 还是 message_start 的占位值（output_tokens=0、cache=0）；兼容网关甚至会把累计
 * prompt 数塞进 input_tokens（实测 1.58M vs 1M 窗口）。曾经每个 assistant 帧都直接
 * 把 usage 写成 metadata.apiCallUsage，芯片因此在 28% 与 100% 之间反复跳并反复弹
 * blocking 红条。这里钉住：
 *  - message_start 不落账；message_delta 的最终 usage 与 message_start 的输入侧合并
 *  - 已有流式 usage 时，assistant 帧（占位值）不能再覆盖
 *  - 没有 message_* 流式帧的引擎（pi）仍由带输出的 assistant 帧兜底落账
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useChatSessionStore } from '@/stores/chatSession'
import { useContextUsageStore } from '@/stores/contextUsage'
import type { Message } from '@/types'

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

type FakeApi = ReturnType<typeof makeFakeApi>

function assistantOf(sessionId: string): Message | undefined {
  return useChatSessionStore()
    .getSessionMessages(sessionId)
    .find(m => m.role === 'assistant')
}

function startTurn(fake: FakeApi, sessionId: string) {
  const sessionStore = useChatSessionStore()
  sessionStore.createSession('Test', undefined, sessionId)
  sessionStore.addMessage({ role: 'user', content: 'hi' }, sessionId)
  fake._handlers.onStreamEvent({
    sessionId,
    data: {
      type: 'message_start',
      message: {
        model: 'test-model',
        usage: {
          // in=500 < cr=2,000：原生口径样本（in 是未缓存片段），
          // 落账后按 in+cr+out 计算，不触发嵌套口径分支。
          input_tokens: 500,
          output_tokens: 0,
          cache_read_input_tokens: 2_000,
          cache_creation_input_tokens: 0,
        },
      },
    },
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
})

describe('上下文用量的 API usage 落账时机', () => {
  it('message_start 不落账；message_delta 合并输入侧与最终输出后落账', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('@/stores/turn')
    useTurnStore(fake as any)
    startTurn(fake, 'sess-delta')

    // message_start 的占位 usage（output=0）不能成为芯片读数
    expect(assistantOf('sess-delta')?.metadata?.apiCallUsage).toBeUndefined()

    fake._handlers.onStreamEvent({
      sessionId: 'sess-delta',
      data: { type: 'message_delta', usage: { output_tokens: 200, input_tokens: 0 } },
    })

    const usage = assistantOf('sess-delta')?.metadata?.apiCallUsage
    expect(usage).toEqual({
      input_tokens: 500,
      output_tokens: 200,
      cache_read_input_tokens: 2_000,
      cache_creation_input_tokens: 0,
    })
    // 芯片读数（原生口径）= 500 + 2_000 + 200
    expect(useContextUsageStore().snapshot?.data?.totalTokens).toBe(2_700)
  })

  it('已有流式 usage 后，assistant 帧的占位值不再覆盖（兼容网关的累计 prompt 数）', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('@/stores/turn')
    useTurnStore(fake as any)
    startTurn(fake, 'sess-placeholder')

    fake._handlers.onStreamEvent({
      sessionId: 'sess-placeholder',
      data: { type: 'message_delta', usage: { output_tokens: 200 } },
    })
    fake._handlers.onAssistant({
      sessionId: 'sess-placeholder',
      data: {
        message: {
          content: [{ type: 'text', text: 'hello' }],
          usage: { input_tokens: 1_578_277, output_tokens: 0 },
        },
      },
    })

    expect(assistantOf('sess-placeholder')?.metadata?.apiCallUsage).toEqual({
      input_tokens: 500,
      output_tokens: 200,
      cache_read_input_tokens: 2_000,
      cache_creation_input_tokens: 0,
    })
  })

  it('没有流式帧的引擎（pi）：带输出的 assistant 帧兜底落账，全零占位帧被忽略', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('@/stores/turn')
    useTurnStore(fake as any)
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('Test', undefined, 'sess-pi')
    sessionStore.addMessage({ role: 'user', content: 'hi' }, 'sess-pi')

    // pi 的 message_start 帧：全零 usage
    fake._handlers.onAssistant({
      sessionId: 'sess-pi',
      data: {
        message: {
          content: [],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        },
      },
    })
    expect(assistantOf('sess-pi')?.metadata?.apiCallUsage).toBeUndefined()

    // pi 的 message_end 帧：最终 usage（驼峰字段）
    fake._handlers.onAssistant({
      sessionId: 'sess-pi',
      data: {
        message: {
          content: [{ type: 'text', text: 'done' }],
          usage: { input: 3_000, output: 400, cacheRead: 6_000, cacheWrite: 0 },
        },
      },
    })
    expect(assistantOf('sess-pi')?.metadata?.apiCallUsage).toEqual({
      input_tokens: 3_000,
      output_tokens: 400,
      cache_read_input_tokens: 6_000,
      cache_creation_input_tokens: 0,
    })
  })
})
