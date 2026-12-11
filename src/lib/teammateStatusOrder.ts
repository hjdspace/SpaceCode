/**
 * 队友侧边栏状态优先级排序（#161）。
 *
 * 与 OpenBot 一致：等待用户 > 工作中 > 未读 > 空闲；同优先级保持布局顺序，
 * 布局外的成员沿用既有约定排在同优先级最前。
 */
import type { TeammateSidebarState } from '@/lib/teammateStatusProjection'
import type { TeammateSummary } from '@/shared/channels/team'

export const SIDEBAR_STATE_PRIORITY = {
  waiting: 0,
  working: 1,
  unread: 2,
  idle: 3,
} as const satisfies Record<TeammateSidebarState['kind'], number>

export function teammateSidebarStatePriority(state: TeammateSidebarState): number {
  return SIDEBAR_STATE_PRIORITY[state.kind]
}

export function sortTeammatesBySidebarStatePriority(
  members: readonly TeammateSummary[],
  memberOrder: readonly string[],
  stateOf: (member: TeammateSummary) => TeammateSidebarState,
): TeammateSummary[] {
  const order = new Map(memberOrder.map((id, index) => [id, index] as const))
  const priority = new Map(
    members.map((member) => [member.id, teammateSidebarStatePriority(stateOf(member))] as const),
  )
  return [...members].sort((a, b) => {
    const byPriority = (priority.get(a.id) ?? SIDEBAR_STATE_PRIORITY.idle)
      - (priority.get(b.id) ?? SIDEBAR_STATE_PRIORITY.idle)
    if (byPriority !== 0) return byPriority
    return (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1)
  })
}
