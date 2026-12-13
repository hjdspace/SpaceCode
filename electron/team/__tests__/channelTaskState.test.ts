// @vitest-environment node
/**
 * 频道任务状态机（#164）。
 *
 * 状态只由主进程权威推进：非法转换必须在落库前被拦下，
 * 否则渲染层拿着一个「completed → running」的投影也无从纠正。
 */
import { describe, expect, it } from 'vitest'
import {
  assertChannelTaskTransition,
  canTransitionChannelTask,
  CHANNEL_TASK_TERMINAL_STATES,
} from '../channelTaskState'
import { TeamDomainError } from '../errors'

describe('canTransitionChannelTask', () => {
  it('allows the normal dispatch path', () => {
    expect(canTransitionChannelTask('queued', 'running')).toBe(true)
    expect(canTransitionChannelTask('running', 'waiting')).toBe(true)
    expect(canTransitionChannelTask('waiting', 'running')).toBe(true)
    expect(canTransitionChannelTask('running', 'completed')).toBe(true)
    expect(canTransitionChannelTask('running', 'failed')).toBe(true)
  })

  it('allows pause and resume', () => {
    expect(canTransitionChannelTask('running', 'paused')).toBe(true)
    expect(canTransitionChannelTask('waiting', 'paused')).toBe(true)
    expect(canTransitionChannelTask('paused', 'queued')).toBe(true)
    expect(canTransitionChannelTask('failed', 'queued')).toBe(true)
  })

  it('rejects resurrecting terminal states', () => {
    for (const terminal of CHANNEL_TASK_TERMINAL_STATES) {
      expect(canTransitionChannelTask(terminal, 'running')).toBe(false)
      expect(canTransitionChannelTask(terminal, 'queued')).toBe(false)
    }
  })

  it('rejects skipping the queue', () => {
    expect(canTransitionChannelTask('queued', 'completed')).toBe(false)
    expect(canTransitionChannelTask('queued', 'waiting')).toBe(false)
  })
})

describe('assertChannelTaskTransition', () => {
  it('throws a stable domain error for illegal transitions', () => {
    expect(() => assertChannelTaskTransition('completed', 'running')).toThrow(TeamDomainError)
  })
})
