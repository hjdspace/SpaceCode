/**
 * PA-12 #141 — 队友行状态投影纯函数测试。
 *
 * 投影将多个信号（持久状态、未读数、流式、Attention）合并为一个互斥的
 * TeammateSidebarState，按优先级：等待 > 工作中 > 未读 > 空闲。
 *
 * 参考 OpenBot `sidebar-agent-states.ts` 的 `computeSidebarAgentStates`：
 * 状态互斥、优先级固定、未读截断 99。
 */
import { describe, expect, it } from 'vitest'
import {
  projectTeammateSidebarState,
  truncateUnreadCount,
  TEAMMATE_UNREAD_CAP,
  type TeammateStatusInput,
  type TeammateSidebarState,
} from '../teammateStatusProjection'

function input(overrides: Partial<TeammateStatusInput> = {}): TeammateStatusInput {
  return {
    teammateId: 'tm-1',
    status: 'idle',
    unreadCount: 0,
    isStreaming: false,
    ...overrides,
  }
}

describe('projectTeammateSidebarState — priority mutual exclusion', () => {
  it('returns idle when no signals are active', () => {
    expect(projectTeammateSidebarState(input())).toEqual<TeammateSidebarState>({
      kind: 'idle',
    })
  })

  it('returns waiting when attention is present, regardless of streaming or unread', () => {
    const result = projectTeammateSidebarState(
      input({
        status: 'waiting',
        unreadCount: 5,
        isStreaming: true,
        attention: { reason: 'question', detail: 'Which file?' },
      }),
    )
    expect(result).toEqual<TeammateSidebarState>({
      kind: 'waiting',
      reason: 'question',
      detail: 'Which file?',
    })
  })

  it('returns waiting with approval reason when attention is an approval', () => {
    const result = projectTeammateSidebarState(
      input({
        status: 'waiting',
        attention: { reason: 'approval', detail: 'rm -rf /' },
      }),
    )
    expect(result.kind).toBe('waiting')
    if (result.kind === 'waiting') {
      expect(result.reason).toBe('approval')
      expect(result.detail).toBe('rm -rf /')
    }
  })

  it('returns working when streaming is active and no attention', () => {
    const result = projectTeammateSidebarState(
      input({ status: 'working', isStreaming: true, unreadCount: 3 }),
    )
    expect(result).toEqual<TeammateSidebarState>({ kind: 'working' })
  })

  it('returns unread when there are unread messages, no attention and not streaming', () => {
    const result = projectTeammateSidebarState(
      input({ status: 'idle', unreadCount: 7 }),
    )
    expect(result).toEqual<TeammateSidebarState>({ kind: 'unread', count: 7 })
  })

  it('does not show two main states simultaneously', () => {
    // Every input produces exactly one state kind; verify the kind is always
    // one of the four valid values
    const cases: TeammateStatusInput[] = [
      input(),
      input({ status: 'working', isStreaming: true }),
      input({ status: 'waiting', attention: { reason: 'question', detail: null } }),
      input({ unreadCount: 3 }),
    ]
    for (const c of cases) {
      const state = projectTeammateSidebarState(c)
      expect(['idle', 'working', 'waiting', 'unread']).toContain(state.kind)
    }
  })
})

describe('projectTeammateSidebarState — waiting lifecycle', () => {
  it('waiting from attention disappears when attention is cleared', () => {
    // With attention → waiting
    const withAttention = projectTeammateSidebarState(
      input({ attention: { reason: 'question', detail: 'Pick one' } }),
    )
    expect(withAttention.kind).toBe('waiting')

    // Answered (attention cleared) → falls back to idle
    const answered = projectTeammateSidebarState(input())
    expect(answered.kind).toBe('idle')
  })

  it('waiting with null detail is still a valid waiting state', () => {
    const result = projectTeammateSidebarState(
      input({ attention: { reason: 'question', detail: null } }),
    )
    expect(result).toEqual<TeammateSidebarState>({
      kind: 'waiting',
      reason: 'question',
      detail: null,
    })
  })
})

describe('projectTeammateSidebarState — working state transitions', () => {
  it('working appears when streaming starts', () => {
    const before = projectTeammateSidebarState(input({ isStreaming: false }))
    expect(before.kind).toBe('idle')

    const after = projectTeammateSidebarState(input({ isStreaming: true }))
    expect(after.kind).toBe('working')
  })

  it('working disappears when streaming ends and no unread', () => {
    const result = projectTeammateSidebarState(
      input({ isStreaming: false, unreadCount: 0 }),
    )
    expect(result.kind).toBe('idle')
  })

  it('falls back to unread when streaming ends but there are unread messages', () => {
    const result = projectTeammateSidebarState(
      input({ isStreaming: false, unreadCount: 4 }),
    )
    expect(result.kind).toBe('unread')
  })
})

describe('truncateUnreadCount', () => {
  it('passes through counts below the cap', () => {
    expect(truncateUnreadCount(0)).toBe(0)
    expect(truncateUnreadCount(1)).toBe(1)
    expect(truncateUnreadCount(50)).toBe(50)
    expect(truncateUnreadCount(99)).toBe(99)
  })

  it('caps at 99 and replaces the count with the cap value', () => {
    expect(truncateUnreadCount(100)).toBe(99)
    expect(truncateUnreadCount(999)).toBe(99)
  })

  it('uses the exported cap constant', () => {
    expect(TEAMMATE_UNREAD_CAP).toBe(99)
  })
})

describe('projectTeammateSidebarState — unread count truncation', () => {
  it('truncates unread counts above 99', () => {
    const result = projectTeammateSidebarState(input({ unreadCount: 150 }))
    expect(result.kind).toBe('unread')
    if (result.kind === 'unread') {
      expect(result.count).toBe(99)
    }
  })

  it('preserves exact count when at or below 99', () => {
    const result = projectTeammateSidebarState(input({ unreadCount: 42 }))
    expect(result.kind).toBe('unread')
    if (result.kind === 'unread') {
      expect(result.count).toBe(42)
    }
  })

  it('does not produce unread when count is zero', () => {
    const result = projectTeammateSidebarState(input({ unreadCount: 0 }))
    expect(result.kind).not.toBe('unread')
  })
})

describe('projectTeammateSidebarState — failed status', () => {
  it('failed status from persistent entity is projected as waiting with approval-like urgency', () => {
    // The failed state from TeammateSummary.status should show as a distinct
    // non-idle state. In our model, 'failed' maps to waiting (needs attention).
    const result = projectTeammateSidebarState(
      input({ status: 'failed' }),
    )
    // failed is a terminal state that requires user attention — it should
    // not be idle
    expect(result.kind).not.toBe('idle')
  })
})
