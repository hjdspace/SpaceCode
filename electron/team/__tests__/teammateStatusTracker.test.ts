// @vitest-environment node
/**
 * 主进程 turn 事件 → 队友状态信号（#161）。
 *
 * tracker 只消费引擎统一事件（EngineFactory.onRouteEvent 的形状），
 * 聚合同一队友的多个会话后交给门面写状态；不直连数据库。
 */
import { describe, expect, it } from 'vitest'
import {
  createTeammateStatusTracker,
  type TeammateStatusTrackerDeps,
} from '../teammateStatusTracker'
import type { TeammateStatusSignal } from '../teammateStatus'

type RouteListener = (sessionId: string, eventType: string, data: unknown) => void

function setup(knownSessions: Record<string, string> = {}) {
  const listeners = new Set<RouteListener>()
  const applied: TeammateStatusSignal[] = []
  const resolved: string[] = []
  const deps: TeammateStatusTrackerDeps = {
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    resolveTeammateId: (sessionId) => {
      resolved.push(sessionId)
      return knownSessions[sessionId] ?? null
    },
    applyStatus: (signal) => applied.push(signal),
  }
  const tracker = createTeammateStatusTracker(deps)
  const emit = (sessionId: string, eventType: string, data: unknown = {}): void => {
    for (const listener of listeners) listener(sessionId, eventType, data)
  }
  const last = () => applied[applied.length - 1]
  return { tracker, emit, applied, last, resolved, listeners }
}

describe('createTeammateStatusTracker', () => {
  it('忽略非队友会话与未知会话', () => {
    const { emit, applied, resolved } = setup()
    emit('plain-session', 'stream_event', { event: { type: 'message_start' } })
    expect(applied).toEqual([])
    expect(resolved).toEqual(['plain-session'])
  })

  it('registerSession 直连映射；message_start 触发 turn-start', () => {
    const { tracker, emit, last } = setup()
    tracker.registerSession('dm-1', 'tm-1')

    emit('dm-1', 'stream_event', { event: { type: 'message_start' } })

    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'turn-start' })
  })

  it('权限请求进入 attention，tool_result 后回到 working', () => {
    const { tracker, emit, last } = setup()
    tracker.registerSession('dm-1', 'tm-1')
    emit('dm-1', 'assistant', {})

    emit('dm-1', 'permission_request', { requestId: 'req-1', toolName: 'Bash' })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'attention' })

    emit('dm-1', 'tool_result', { tool_use_id: 'tool-1' })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'turn-start' })
  })

  it('并行审批按 toolUseId 精确清除，未决的那个仍保持等待', () => {
    const { tracker, emit, last } = setup()
    tracker.registerSession('dm-1', 'tm-1')
    emit('dm-1', 'assistant', {})
    emit('dm-1', 'permission_request', { requestId: 'req-1', toolUseId: 'tool-1', toolName: 'Bash' })
    emit('dm-1', 'permission_request', { requestId: 'req-2', toolUseId: 'tool-2', toolName: 'Write' })

    emit('dm-1', 'tool_result', { tool_use_id: 'tool-1' })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'attention' })

    emit('dm-1', 'tool_result', { tool_use_id: 'tool-2' })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'turn-start' })
  })

  it('新的 assistant 帧不会提前清掉等待（并行工具可能仍有未决审批）', () => {
    const { tracker, emit, last } = setup()
    tracker.registerSession('dm-1', 'tm-1')
    emit('dm-1', 'assistant', {})
    emit('dm-1', 'permission_request', { requestId: 'req-1', toolName: 'Bash' })

    emit('dm-1', 'assistant', {})

    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'attention' })
  })

  it('permission_request_cancelled 也会清掉等待', () => {
    const { tracker, emit, last } = setup()
    tracker.registerSession('dm-1', 'tm-1')
    emit('dm-1', 'stream_event', { event: { type: 'message_start' } })
    emit('dm-1', 'permission_request', { requestId: 'req-1', toolName: 'Bash' })

    emit('dm-1', 'permission_request_cancelled', { requestId: 'req-1' })

    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'turn-start' })
  })

  it('扩展对话框同样进入 attention，关闭后清掉', () => {
    const { tracker, emit, last } = setup()
    tracker.registerSession('dm-1', 'tm-1')
    emit('dm-1', 'assistant', {})

    emit('dm-1', 'extension_dialog_request', { dialogId: 'dlg-1', method: 'select', title: 'Pick' })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'attention' })

    emit('dm-1', 'extension_dialog_closed', { dialogId: 'dlg-1', reason: 'answered' })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'turn-start' })
  })

  it('result 成功收口为 turn-settled，is_error 收口为 error', () => {
    const { tracker, emit, last } = setup()
    tracker.registerSession('dm-1', 'tm-1')
    emit('dm-1', 'stream_event', { event: { type: 'message_start' } })

    emit('dm-1', 'result', { is_error: false })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'turn-settled' })

    emit('dm-1', 'stream_event', { event: { type: 'message_start' } })
    emit('dm-1', 'result', { is_error: true })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'error' })
  })

  it('同队友多会话聚合：一个等待时另一个收口不会把状态拉回 idle', () => {
    const { tracker, emit, last } = setup()
    tracker.registerSession('dm-1', 'tm-1')
    tracker.registerSession('dm-2', 'tm-1')

    emit('dm-1', 'stream_event', { event: { type: 'message_start' } })
    emit('dm-2', 'stream_event', { event: { type: 'message_start' } })
    emit('dm-2', 'permission_request', { requestId: 'req-1', toolName: 'Bash' })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'attention' })

    emit('dm-1', 'result', { is_error: false })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'attention' })

    emit('dm-2', 'tool_result', { tool_use_id: 'tool-1' })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'turn-start' })

    emit('dm-2', 'result', { is_error: false })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'turn-settled' })
  })

  it('用户主动中止后的 is_error 收口不记失败，下一轮错误恢复正常', () => {
    const { tracker, emit, last } = setup()
    tracker.registerSession('dm-1', 'tm-1')
    emit('dm-1', 'assistant', {})

    tracker.noteAbort('dm-1')
    emit('dm-1', 'result', { is_error: true })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'turn-settled' })

    emit('dm-1', 'assistant', {})
    emit('dm-1', 'error', { message: 'boom' })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'error' })
  })

  it('中止后补发的 tool_result 不会冲掉中止标记', () => {
    const { tracker, emit, last } = setup()
    tracker.registerSession('dm-1', 'tm-1')
    emit('dm-1', 'assistant', {})
    emit('dm-1', 'tool_result', { tool_use_id: 'tool-1' })

    tracker.noteAbort('dm-1')
    emit('dm-1', 'user', {
      message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1' }] },
    })
    emit('dm-1', 'result', { is_error: true })

    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'turn-settled' })
  })

  it('活跃中进程非零退出按失败处理，正常退出/信号退出按中性收口', () => {
    const failed = setup()
    failed.tracker.registerSession('dm-1', 'tm-1')
    failed.emit('dm-1', 'stream_event', { event: { type: 'message_start' } })
    failed.emit('dm-1', 'exit', { code: 1 })
    expect(failed.last()).toEqual({ teammateId: 'tm-1', cause: 'error' })

    const clean = setup()
    clean.tracker.registerSession('dm-2', 'tm-2')
    clean.emit('dm-2', 'stream_event', { event: { type: 'message_start' } })
    clean.emit('dm-2', 'exit', { code: 0 })
    expect(clean.last()).toEqual({ teammateId: 'tm-2', cause: 'turn-settled' })

    const killed = setup()
    killed.tracker.registerSession('dm-3', 'tm-3')
    killed.emit('dm-3', 'stream_event', { event: { type: 'message_start' } })
    killed.emit('dm-3', 'exit', { code: null, signal: 'SIGTERM' })
    expect(killed.last()).toEqual({ teammateId: 'tm-3', cause: 'turn-settled' })

    const suspended = setup()
    suspended.tracker.registerSession('dm-4', 'tm-4')
    suspended.emit('dm-4', 'suspended', {})
    expect(suspended.last()).toEqual({ teammateId: 'tm-4', cause: 'suspended' })
  })

  it('同队友一个会话挂起时，另一个会话收口仍回到 idle（不卡在 working）', () => {
    const { tracker, emit, last } = setup()
    tracker.registerSession('dm-1', 'tm-1')
    tracker.registerSession('dm-2', 'tm-1')

    emit('dm-1', 'suspended', {})
    emit('dm-2', 'stream_event', { event: { type: 'message_start' } })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'turn-start' })

    emit('dm-2', 'result', { is_error: false })
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'turn-settled' })
  })

  it('陈旧 failed 只广播一次：其他会话收口不会重复产生 error', () => {
    const { tracker, emit, applied } = setup()
    tracker.registerSession('dm-1', 'tm-1')
    tracker.registerSession('dm-2', 'tm-1')

    emit('dm-1', 'assistant', {})
    emit('dm-1', 'error', { message: 'boom' })
    const errorSignals = applied.filter(signal => signal.cause === 'error').length
    expect(errorSignals).toBe(1)

    emit('dm-2', 'assistant', {})
    emit('dm-2', 'result', { is_error: false })
    expect(applied.filter(signal => signal.cause === 'error').length).toBe(1)
  })

  it('dispose 后不再消费事件', () => {
    const { tracker, emit, applied, listeners } = setup()
    tracker.registerSession('dm-1', 'tm-1')
    tracker.dispose()
    emit('dm-1', 'stream_event', { event: { type: 'message_start' } })
    expect(listeners.size).toBe(0)
    expect(applied).toEqual([])
  })

  it('未显式注册时通过 resolveTeammateId 懒解析并缓存会话归属', () => {
    const { emit, applied, resolved, last } = setup({ 'dm-1': 'tm-1' })

    emit('dm-1', 'assistant', {})
    emit('dm-1', 'assistant', {})

    expect(resolved).toEqual(['dm-1'])
    expect(applied.length).toBeGreaterThan(0)
    expect(last()).toEqual({ teammateId: 'tm-1', cause: 'turn-start' })
  })
})
