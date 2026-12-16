// @vitest-environment node
/**
 * 主进程用量追踪：真实 usage 落账、回合结束判定、压缩生命周期（成功/失败/超时）、
 * 预测式触发与手动压缩的拒绝原因。
 */
import { describe, expect, it, vi } from 'vitest'
import type { ContextUsageRuntimeState } from '@/shared/contextUsage'
import { ContextUsageTracker } from '../contextUsageTracker'

const SID = 'session-1'
const WINDOW = 200_000

function usage(input: number, output = 0, cacheRead = 0, cacheWrite = 0) {
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheWrite,
  }
}

function createHarness(overrides: Partial<{
  isSessionRunning: (sessionId: string) => boolean
  hasSession: (sessionId: string) => boolean
  sendCompact: (sessionId: string) => Promise<void>
  contextWindow: number
}> = {}) {
  const states: ContextUsageRuntimeState[] = []
  const warnings: string[] = []
  const sendCompact = vi.fn(overrides.sendCompact ?? (async () => {}))
  const timers: Array<{ fn: () => void; handle: unknown }> = []
  const tracker = new ContextUsageTracker({
    sendCompact,
    isSessionRunning: overrides.isSessionRunning ?? (() => false),
    hasSession: overrides.hasSession ?? (() => true),
    onState: (state) => states.push(state),
    now: () => 1_000,
    setTimer: (fn) => {
      const handle = {}
      timers.push({ fn, handle })
      return handle
    },
    clearTimer: (handle) => {
      const at = timers.findIndex(timer => timer.handle === handle)
      if (at >= 0) timers.splice(at, 1)
    },
    warn: (message) => warnings.push(message),
  })
  tracker.noteSessionStart(SID, {
    model: 'claude-sonnet-4-6',
    contextWindow: overrides.contextWindow ?? WINDOW,
  })
  return {
    tracker,
    sendCompact,
    states,
    timers,
    warnings,
    fireTimers: () => {
      const pending = [...timers]
      timers.length = 0
      for (const timer of pending) timer.fn()
    },
  }
}

/** 一次 API 调用的真实 usage：message_start 给输入侧，message_delta 给最终输出。 */
function emitUsage(tracker: ContextUsageTracker, input: number, output = 0, cacheRead = 0) {
  tracker.handleEvent(SID, 'stream_event', {
    type: 'message_start',
    message: { usage: usage(input, 0, cacheRead) },
  })
  tracker.handleEvent(SID, 'stream_event', {
    event: { type: 'message_delta', usage: usage(0, output) },
  })
}

describe('ContextUsageTracker — 用量落账', () => {
  it('message_start + message_delta 合并成一次真实占用', () => {
    const { tracker } = createHarness()
    emitUsage(tracker, 60_000, 5_000, 0)

    const state = tracker.getState(SID)
    expect(state?.totalTokens).toBe(65_000)
    expect(state?.contextWindow).toBe(WINDOW)
    expect(state?.percentage).toBe(33)
    expect(state?.isEstimated).toBe(false)
  })

  it('嵌套网关口径（input 已含 cache_read）不重复计入', () => {
    const { tracker } = createHarness()
    emitUsage(tracker, 90_000, 5_000, 88_000)

    expect(tracker.getState(SID)?.totalTokens).toBe(95_000)
  })

  it('message_start 的估算输入不覆盖 message_delta 的真实值（代理按 chars/4 塞占位）', () => {
    const { tracker } = createHarness({ contextWindow: 1_000_000 })
    // 实测样本（会话 b7023953）：代理把估算的 1,013,484 塞进 message_start，
    // 同一次调用的 message_delta 才报真实值 input 20,898 + cache_read 642,560。
    tracker.handleEvent(SID, 'stream_event', {
      type: 'message_start',
      message: { usage: usage(1_013_484, 0) },
    })
    tracker.handleEvent(SID, 'stream_event', {
      event: { type: 'message_delta', usage: usage(20_898, 5_846, 642_560) },
    })

    const state = tracker.getState(SID)
    // 原生口径 = 20,898 + 642,560 + 5,846；估算值若胜出会被当成嵌套口径算出 100%
    expect(state?.totalTokens).toBe(669_304)
    expect(state?.percentage).toBe(67)
  })

  it('超过窗口 + 输出上限的坏样本被丢弃，保留上一次读数', () => {
    const { tracker, warnings } = createHarness()
    emitUsage(tracker, 60_000, 5_000)
    expect(tracker.getState(SID)?.totalTokens).toBe(65_000)

    // 兼容网关的累计 prompt 数：远超 200k 窗口
    tracker.handleEvent(SID, 'stream_event', {
      type: 'message_start',
      message: { usage: usage(1_082_277, 0) },
    })
    tracker.handleEvent(SID, 'stream_event', {
      event: { type: 'message_delta', usage: usage(0, 400) },
    })

    expect(tracker.getState(SID)?.totalTokens).toBe(65_000)
    expect(warnings.some(message => message.includes('implausible usage sample'))).toBe(true)
  })

  it('没有流式帧时 assistant 帧兜底（pi 的 message_end）', () => {
    const { tracker } = createHarness()
    tracker.handleEvent(SID, 'assistant', {
      message: { model: 'claude-opus-4-6', usage: usage(80_000, 6_000) },
    })

    expect(tracker.getState(SID)?.totalTokens).toBe(86_000)
    expect(tracker.getState(SID)?.model).toBe('claude-opus-4-6')
  })

  it('会话启动时按引擎配置记录窗口覆盖', () => {
    const { tracker } = createHarness()
    tracker.noteSessionStart('other', { model: 'glm-4', contextWindow: 32_000 })
    expect(tracker.getState('other')?.contextWindow).toBe(32_000)
  })
})

describe('ContextUsageTracker — 自动压缩', () => {
  it('回合结束达到 80% 触发压缩并标记为运行中', () => {
    const { tracker, sendCompact } = createHarness()
    emitUsage(tracker, 155_000, 5_000)

    tracker.handleEvent(SID, 'result', {})

    expect(sendCompact).toHaveBeenCalledWith(SID)
    const state = tracker.getState(SID)
    expect(state?.compaction.status).toBe('running')
    expect(state?.compaction.trigger).toBe('threshold')
  })

  it('未达阈值时不触发', () => {
    const { tracker, sendCompact } = createHarness()
    emitUsage(tracker, 150_000, 5_000)

    tracker.handleEvent(SID, 'result', {})

    expect(sendCompact).not.toHaveBeenCalled()
  })

  it('compact_boundary 先收口，user 回显补上压缩后的占用', () => {
    const { tracker, timers } = createHarness()
    emitUsage(tracker, 155_000, 5_000)
    tracker.handleEvent(SID, 'result', {})
    expect(timers.length).toBe(1)

    // 引擎的 compact_boundary 只带 pre_tokens
    tracker.handleEvent(SID, 'system', {
      subtype: 'compact_boundary',
      compact_metadata: { trigger: 'auto', pre_tokens: 160_000 },
    })
    expect(tracker.getState(SID)?.compaction.status).toBe('completed')
    expect(timers.length).toBe(0)

    // 压缩后的值只在 /compact 回显里
    tracker.handleEvent(SID, 'user', {
      message: {
        content: '<local-command-stdout>Compacted\nContext: ~160k → ~32k tokens</local-command-stdout>',
      },
    })

    const state = tracker.getState(SID)
    expect(state?.totalTokens).toBe(32_000)
    expect(state?.compaction.status).toBe('completed')
  })

  it('/compact 失败回显把压缩记成失败，而不是等超时', () => {
    const { tracker, sendCompact } = createHarness()
    emitUsage(tracker, 155_000, 5_000)
    tracker.handleEvent(SID, 'result', {})
    expect(sendCompact).toHaveBeenCalledTimes(1)

    tracker.handleEvent(SID, 'user', {
      message: {
        content: '<local-command-stderr>Error: conversation too long</local-command-stderr>',
      },
    })

    const state = tracker.getState(SID)
    expect(state?.compaction.status).toBe('idle')
    expect(state?.compaction.consecutiveFailures).toBe(1)
    expect(state?.compaction.lastError).toContain('conversation too long')
  })

  it('连续两次失败后停止自动压缩，不再反复打断对话', () => {
    const { tracker, sendCompact } = createHarness()
    emitUsage(tracker, 155_000, 5_000)
    tracker.handleEvent(SID, 'result', {})
    tracker.handleEvent(SID, 'system', {
      subtype: 'compaction_end',
      errorMessage: 'provider down',
    })
    expect(tracker.getState(SID)?.compaction.status).toBe('idle')

    // 防抖要求占用继续增长，模拟下一轮又涨上来
    emitUsage(tracker, 170_000, 5_000)
    tracker.handleEvent(SID, 'result', {})
    tracker.handleEvent(SID, 'system', {
      subtype: 'compaction_end',
      errorMessage: 'provider down',
    })
    expect(tracker.getState(SID)?.compaction.status).toBe('stopped')
    expect(sendCompact).toHaveBeenCalledTimes(2)

    emitUsage(tracker, 190_000, 5_000)
    tracker.handleEvent(SID, 'result', {})
    expect(sendCompact).toHaveBeenCalledTimes(2)
  })

  it('120s 超时算一次失败', () => {
    const { tracker, fireTimers } = createHarness()
    emitUsage(tracker, 155_000, 5_000)
    tracker.handleEvent(SID, 'result', {})

    fireTimers()

    const state = tracker.getState(SID)
    expect(state?.compaction.status).toBe('idle')
    expect(state?.compaction.consecutiveFailures).toBe(1)
    expect(state?.compaction.lastError).toBe('timeout')
  })

  it('连续两次压完仍 ≥70% 标记无效并停止', () => {
    const { tracker, sendCompact } = createHarness()
    emitUsage(tracker, 155_000, 5_000)
    tracker.handleEvent(SID, 'result', {})
    tracker.handleEvent(SID, 'system', {
      subtype: 'compact_boundary',
      compact_metadata: { post_tokens: 150_000 },
    })
    expect(tracker.getState(SID)?.compaction.consecutiveIneffective).toBe(1)

    // 压缩后继续增长，再次越过阈值
    emitUsage(tracker, 165_000, 1)
    tracker.handleEvent(SID, 'result', {})
    tracker.handleEvent(SID, 'system', {
      subtype: 'compact_boundary',
      compact_metadata: { post_tokens: 150_000 },
    })

    expect(tracker.getState(SID)?.compaction.status).toBe('ineffective')
    expect(sendCompact).toHaveBeenCalledTimes(2)

    emitUsage(tracker, 190_000, 1)
    tracker.handleEvent(SID, 'result', {})
    expect(sendCompact).toHaveBeenCalledTimes(2)
  })
})

describe('ContextUsageTracker — 预测式触发', () => {
  it('发出消息前按 4 字符/token 估算，超过 80% 先压缩', async () => {
    const { tracker, sendCompact } = createHarness()
    emitUsage(tracker, 140_000, 1)

    await tracker.noteUserMessage(SID, 'x'.repeat(120_000))

    expect(sendCompact).toHaveBeenCalledWith(SID)
    expect(tracker.getState(SID)?.compaction.trigger).toBe('predictive')
  })

  it('用户自己发起的斜杠命令不触发预测式压缩', async () => {
    const { tracker, sendCompact } = createHarness()
    emitUsage(tracker, 155_000, 5_000)

    await tracker.noteUserMessage(SID, '/compact')

    expect(sendCompact).not.toHaveBeenCalled()
  })
})

describe('ContextUsageTracker — 手动压缩', () => {
  it('空闲且会话存在时可用', async () => {
    const { tracker, sendCompact } = createHarness()
    const result = await tracker.compactManually(SID)

    expect(result).toEqual({ ok: true })
    expect(sendCompact).toHaveBeenCalledWith(SID)
  })

  it('回合进行中拒绝并说明原因', async () => {
    const { tracker } = createHarness({ isSessionRunning: () => true })
    expect(await tracker.compactManually(SID)).toEqual({ ok: false, reason: 'busy' })
  })

  it('会话不存在时拒绝', async () => {
    const { tracker } = createHarness({ hasSession: () => false })
    expect(await tracker.compactManually(SID)).toEqual({ ok: false, reason: 'not-started' })
  })

  it('已经在压缩时拒绝重复请求', async () => {
    const { tracker } = createHarness()
    const first = tracker.compactManually(SID)
    const second = await tracker.compactManually(SID)
    await first

    expect(second).toEqual({ ok: false, reason: 'already-running' })
  })

  it('压缩命令发不出去时把失败原因交回界面', async () => {
    const { tracker } = createHarness({
      sendCompact: async () => {
        throw new Error('engine gone')
      },
    })

    expect(await tracker.compactManually(SID)).toEqual({ ok: false, reason: 'failed' })
    expect(tracker.getState(SID)?.compaction.consecutiveFailures).toBe(1)
  })
})
