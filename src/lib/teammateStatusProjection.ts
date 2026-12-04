/**
 * PA-12 #141 — 队友行状态投影纯函数。
 *
 * 将多个信号（持久状态、未读数、流式、Attention）合并为一个互斥的
 * `TeammateSidebarState`，按固定优先级：
 *
 *   等待（waiting） > 工作中（working） > 未读（unread） > 空闲（idle）
 *
 * 参考 OpenBot `sidebar-agent-states.ts` 的 `computeSidebarAgentStates`：
 * 状态互斥、优先级固定、未读截断 99。
 *
 * 纯函数：无副作用、无状态，可直接单测。UI 组件调用此函数获得状态后渲染。
 */
import type { TeammateStatus } from '@/shared/channels/team'

/** 未读数截断上限；99 以上显示 99（与 OpenBot `sidebarUnreadBadge` 一致）。 */
export const TEAMMATE_UNREAD_CAP = 99

/** Attention 来源描述：等待用户回答问题或审批命令。 */
export interface TeammateAttention {
  reason: 'question' | 'approval'
  detail: string | null
}

/** 投影输入：UI 层从各 store 收集后传入。 */
export interface TeammateStatusInput {
  /** 队友 ID；仅用于日志，不参与投影逻辑。 */
  teammateId: string
  /** 持久实体的状态字段（`TeammateSummary.status`）。 */
  status: TeammateStatus
  /** 未读消息数（来自 DM 消息读位）。 */
  unreadCount: number
  /** 该队友的 DM 会话是否正在流式输出（来自 `turnStore.getIsLoading`）。 */
  isStreaming: boolean
  /** Attention 投影；存在即最高优先级。 */
  attention?: TeammateAttention | undefined
}

/** 投影输出：互斥的四种主状态。 */
export type TeammateSidebarState =
  | { kind: 'waiting'; reason: 'question' | 'approval'; detail: string | null }
  | { kind: 'working' }
  | { kind: 'unread'; count: number }
  | { kind: 'idle' }

/**
 * 截断未读数：超过上限显示上限值。
 * `sidebarUnreadBadge` 在 OpenBot 里用的是 `Math.min(unreadCount, 99)`。
 */
export function truncateUnreadCount(count: number): number {
  return Math.min(count, TEAMMATE_UNREAD_CAP)
}

/**
 * 队友行状态投影主函数。
 *
 * 优先级链：
 * 1. Attention 存在 → waiting（question / approval）
 * 2. 持久状态为 `failed` → waiting（需要用户介入，视同审批等待）
 * 3. 持久状态为 `waiting` 且无 attention → waiting（兼容持久化等待态）
 * 4. 流式活跃 → working
 * 5. 未读数 > 0 → unread（截断 99）
 * 6. 否则 → idle
 *
 * `asleep` 状态投影为 idle（侧边栏不区分休眠与空闲，只在头像表现）。
 * `responded` 状态投影为 idle（已回复是瞬时态，下一轮投影即消退）。
 */
export function projectTeammateSidebarState(input: TeammateStatusInput): TeammateSidebarState {
  // 1. Attention 最高优先级
  if (input.attention) {
    return {
      kind: 'waiting',
      reason: input.attention.reason,
      detail: input.attention.detail,
    }
  }

  // 2. failed 持久状态 → 等待用户介入
  if (input.status === 'failed') {
    return {
      kind: 'waiting',
      reason: 'approval',
      detail: null,
    }
  }

  // 3. waiting 持久状态（无 attention 时仍表达等待）
  if (input.status === 'waiting') {
    return {
      kind: 'waiting',
      reason: 'question',
      detail: null,
    }
  }

  // 4. 流式活跃 → working
  if (input.isStreaming || input.status === 'working') {
    return { kind: 'working' }
  }

  // 5. 未读数 > 0 → unread（截断 99）
  if (input.unreadCount > 0) {
    return { kind: 'unread', count: truncateUnreadCount(input.unreadCount) }
  }

  // 6. 默认空闲
  return { kind: 'idle' }
}
