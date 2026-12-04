/**
 * 频道任务分配路径决策测试（PA-20 #149）。
 *
 * 验收标准：
 * - 人在场的指派不创建 Ticket（轻运行路径）
 * - 需要后台推进时升级 Router 并创建 Ticket（升级路径）
 * - 测试覆盖两种授权路径
 */
import { describe, expect, it } from 'vitest'
import {
  resolveTaskAssignmentPath,
  type ChannelTaskAssignmentInput,
} from '../channelTaskAssign'

const baseInput: ChannelTaskAssignmentInput = {
  channelId: 'ch-1',
  teammateId: 'tm-1',
  assignerId: 'local-user',
  body: 'Please review the auth module',
  teammateStatus: 'idle',
  dmSessionActive: false,
  escalateToRouter: false,
}

describe('resolveTaskAssignmentPath', () => {
  it('returns "lightweight" when teammate is present and no escalation requested', () => {
    const result = resolveTaskAssignmentPath({
      ...baseInput,
      teammateStatus: 'idle',
      dmSessionActive: true,
      escalateToRouter: false,
    })
    expect(result.path).toBe('lightweight')
    expect(result.createsTicket).toBe(false)
  })

  it('returns "lightweight" when teammate is working but DM session is active', () => {
    const result = resolveTaskAssignmentPath({
      ...baseInput,
      teammateStatus: 'working',
      dmSessionActive: true,
      escalateToRouter: false,
    })
    expect(result.path).toBe('lightweight')
    expect(result.createsTicket).toBe(false)
  })

  it('returns "escalate" when escalateToRouter is true', () => {
    const result = resolveTaskAssignmentPath({
      ...baseInput,
      teammateStatus: 'idle',
      dmSessionActive: true,
      escalateToRouter: true,
    })
    expect(result.path).toBe('escalate')
    expect(result.createsTicket).toBe(true)
  })

  it('returns "escalate" when teammate is asleep and no DM session', () => {
    const result = resolveTaskAssignmentPath({
      ...baseInput,
      teammateStatus: 'asleep',
      dmSessionActive: false,
      escalateToRouter: false,
    })
    expect(result.path).toBe('escalate')
    expect(result.createsTicket).toBe(true)
  })

  it('returns "escalate" when teammate is failed and no DM session', () => {
    const result = resolveTaskAssignmentPath({
      ...baseInput,
      teammateStatus: 'failed',
      dmSessionActive: false,
      escalateToRouter: false,
    })
    expect(result.path).toBe('escalate')
    expect(result.createsTicket).toBe(true)
  })

  it('returns "escalate" when teammate is archived', () => {
    const result = resolveTaskAssignmentPath({
      ...baseInput,
      teammateStatus: 'archived',
      dmSessionActive: false,
      escalateToRouter: false,
    })
    expect(result.path).toBe('escalate')
    expect(result.createsTicket).toBe(true)
  })

  it('returns "lightweight" when teammate is idle even without active DM session', () => {
    // Teammate is idle (present) but no active DM session — still lightweight,
    // because the teammate is available and the DM will be spawned on demand.
    const result = resolveTaskAssignmentPath({
      ...baseInput,
      teammateStatus: 'idle',
      dmSessionActive: false,
      escalateToRouter: false,
    })
    expect(result.path).toBe('lightweight')
    expect(result.createsTicket).toBe(false)
  })

  it('returns "escalate" when escalateToRouter is true even if teammate is idle', () => {
    // Explicit escalation always wins, regardless of teammate status
    const result = resolveTaskAssignmentPath({
      ...baseInput,
      teammateStatus: 'idle',
      dmSessionActive: true,
      escalateToRouter: true,
    })
    expect(result.path).toBe('escalate')
    expect(result.createsTicket).toBe(true)
  })

  it('includes a reason in the result', () => {
    const light = resolveTaskAssignmentPath({
      ...baseInput,
      teammateStatus: 'idle',
      dmSessionActive: true,
      escalateToRouter: false,
    })
    expect(light.reason).toBeTruthy()

    const escalate = resolveTaskAssignmentPath({
      ...baseInput,
      teammateStatus: 'asleep',
      dmSessionActive: false,
      escalateToRouter: false,
    })
    expect(escalate.reason).toBeTruthy()
  })
})
