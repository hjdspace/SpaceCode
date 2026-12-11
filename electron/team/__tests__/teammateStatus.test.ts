// @vitest-environment node
/**
 * 队友状态转换守卫（#161）。
 *
 * 只钉纯函数的决策表：waiting 只能由 attention（审批/提问）进入，
 * failed 只能由 error 进入；非法转换返回 illegal（调用方只记日志不写库）。
 */
import { describe, expect, it } from 'vitest'
import type { TeammateStatus } from '@/shared/channels/team'
import {
  decideTeammateStatus,
  type TeammateStatusCause,
} from '../teammateStatus'

function decide(current: TeammateStatus, cause: TeammateStatusCause) {
  return decideTeammateStatus(current, { teammateId: 'tm-1', cause })
}

describe('decideTeammateStatus', () => {
  it('turn-start 从空闲/失败/休眠进入 working', () => {
    expect(decide('idle', 'turn-start')).toEqual({ kind: 'change', status: 'working' })
    expect(decide('failed', 'turn-start')).toEqual({ kind: 'change', status: 'working' })
    expect(decide('asleep', 'turn-start')).toEqual({ kind: 'change', status: 'working' })
    expect(decide('waiting', 'turn-start')).toEqual({ kind: 'change', status: 'working' })
  })

  it('turn-start 在已 working 时是 no-op', () => {
    expect(decide('working', 'turn-start')).toEqual({ kind: 'same' })
  })

  it('attention（审批/提问）进入 waiting，重复 attention 是 no-op', () => {
    expect(decide('working', 'attention')).toEqual({ kind: 'change', status: 'waiting' })
    expect(decide('idle', 'attention')).toEqual({ kind: 'change', status: 'waiting' })
    expect(decide('waiting', 'attention')).toEqual({ kind: 'same' })
  })

  it('turn-settled 只在未失败时回到 idle', () => {
    expect(decide('working', 'turn-settled')).toEqual({ kind: 'change', status: 'idle' })
    expect(decide('waiting', 'turn-settled')).toEqual({ kind: 'change', status: 'idle' })
    expect(decide('responded', 'turn-settled')).toEqual({ kind: 'change', status: 'idle' })
    expect(decide('failed', 'turn-settled')).toEqual({ kind: 'same' })
    expect(decide('idle', 'turn-settled')).toEqual({ kind: 'same' })
  })

  it('error 进入 failed（重复 error 是 no-op）', () => {
    expect(decide('working', 'error')).toEqual({ kind: 'change', status: 'failed' })
    expect(decide('idle', 'error')).toEqual({ kind: 'change', status: 'failed' })
    expect(decide('failed', 'error')).toEqual({ kind: 'same' })
  })

  it('suspended 进入 asleep；工作/等待残留态允许收敛，失败保留', () => {
    expect(decide('idle', 'suspended')).toEqual({ kind: 'change', status: 'asleep' })
    expect(decide('responded', 'suspended')).toEqual({ kind: 'change', status: 'asleep' })
    expect(decide('working', 'suspended')).toEqual({ kind: 'change', status: 'asleep' })
    expect(decide('waiting', 'suspended')).toEqual({ kind: 'change', status: 'asleep' })
    expect(decide('asleep', 'suspended')).toEqual({ kind: 'same' })
    expect(decide('failed', 'suspended')).toEqual({ kind: 'same' })
  })

  it('waiting/failed 只能由各自允许的 cause 进入', () => {
    const causes: TeammateStatusCause[] = [
      'turn-start',
      'turn-settled',
      'suspended',
    ]
    for (const cause of causes) {
      expect(decide('idle', cause)).not.toEqual({ kind: 'change', status: 'waiting' })
      expect(decide('working', cause)).not.toEqual({ kind: 'change', status: 'failed' })
    }
  })
})
