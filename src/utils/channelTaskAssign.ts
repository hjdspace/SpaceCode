/**
 * 频道任务分配路径决策（PA-20 #149）。
 *
 * 频道内可给队友指派任务，有两条授权路径：
 * - **轻运行（lightweight）**：人在场（队友状态 idle/working/responded 且未归档），
 *   直接通过 DM 触发队友处理，不创建 Ticket。
 * - **升级 Router（escalate）**：需要无人值守推进时（队友不在场、已归档、失败、
 *   或显式请求升级），升级给 Router 建单，任务卡关联 Ticket。
 *
 * 参考 OpenBot `ChannelService` 的路由选择：
 * - 人在场的指派走轻运行，不建 Ticket
 * - 需要后台推进时走 Router 建单
 */
import type { TeammateStatus } from '@/shared/channels/team'

/** 分配路径决策的输入。 */
export interface ChannelTaskAssignmentInput {
  channelId: string
  teammateId: string
  assignerId: string
  body: string
  /** 队友当前状态（来自 TeammateSummary.status）。 */
  teammateStatus: TeammateStatus | 'archived'
  /** DM 会话是否活跃（人在场标志）。 */
  dmSessionActive: boolean
  /** 显式请求升级 Router（用户选择「后台推进」）。 */
  escalateToRouter: boolean
}

/** 分配路径决策的结果。 */
export interface ChannelTaskAssignmentDecision {
  /** 'lightweight' = 轻运行（不建 Ticket）；'escalate' = 升级 Router 建单。 */
  path: 'lightweight' | 'escalate'
  /** 是否创建 Ticket（escalate=true, lightweight=false）。 */
  createsTicket: boolean
  /** 决策原因（用于审计与 UI 提示）。 */
  reason: string
}

/**
 * 队友「人在场」的状态集合：idle / working / responded / waiting。
 * 这些状态表示队友在线或活跃，可以走轻运行路径。
 */
const PRESENT_STATUSES: ReadonlySet<string> = new Set([
  'idle',
  'working',
  'responded',
  'waiting',
])

/**
 * 决定频道任务的分配路径。
 *
 * 规则（优先级从高到低）：
 * 1. 显式 escalateToRouter → 升级 Router
 * 2. 队友已归档 → 升级 Router（归档队友不可走轻运行）
 * 3. 队友状态在 PRESENT_STATUSES 中 → 轻运行（不建 Ticket）
 * 4. 队友 asleep / failed → 升级 Router（需要无人值守推进）
 *
 * @param input 分配决策输入
 * @returns 路径决策结果
 */
export function resolveTaskAssignmentPath(
  input: ChannelTaskAssignmentInput,
): ChannelTaskAssignmentDecision {
  // 1. 显式升级
  if (input.escalateToRouter) {
    return {
      path: 'escalate',
      createsTicket: true,
      reason: 'explicit-escalation',
    }
  }

  // 2. 归档队友
  if (input.teammateStatus === 'archived') {
    return {
      path: 'escalate',
      createsTicket: true,
      reason: 'teammate-archived',
    }
  }

  // 3. 人在场 → 轻运行
  if (PRESENT_STATUSES.has(input.teammateStatus)) {
    return {
      path: 'lightweight',
      createsTicket: false,
      reason: 'teammate-present',
    }
  }

  // 4. 不在场（asleep / failed）→ 升级 Router
  return {
    path: 'escalate',
    createsTicket: true,
    reason: `teammate-${input.teammateStatus}`,
  }
}
