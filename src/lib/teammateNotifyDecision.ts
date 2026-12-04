/**
 * PA-13 #142 — 队友通知决策纯函数。
 *
 * 参考 OpenBot `agent-notifications.ts` 的 `agentEventCanNotify`：
 * 只在特定事件（等待用户、执行失败）触发系统通知，普通回复不通知。
 *
 * 决策链：
 * 1. 归档队友 → skip
 * 2. DM 在前台 → suppress（既有策略抑制）
 * 3. 同类别已在去重窗口内 → skip
 * 4. 状态转入 waiting 或 failed → notify
 * 5. 其余状态变化 → skip（普通回复只增未读，不发通知）
 *
 * 纯函数：无副作用、无状态。调用方负责维护 notifiedKinds 集合与
 * 发送通道（api.showNotification）。
 */
import type { TeammateStatus } from '@/shared/channels/team'

/** 通知类别：等待用户介入或执行失败。 */
export type TeammateNotifyKind = 'waiting' | 'failed'

/** 决策结果。 */
export type TeammateNotifyDecision =
  | { action: 'notify'; kind: TeammateNotifyKind; sessionId: string; dedupKey: string }
  | { action: 'suppress' }
  | { action: 'skip' }

/** 决策输入。 */
export interface TeammateNotifyInput {
  /** 队友 ID。 */
  teammateId: string
  /** DM 会话 ID（点击通知跳转用）。 */
  sessionId: string
  /** 状态变化前的 TeammateStatus。 */
  prevState: TeammateStatus
  /** 状态变化后的 TeammateStatus。 */
  currentState: TeammateStatus
  /** 该队友的 DM 是否在前台查看中。 */
  isDmActive: boolean
  /** 已在去重窗口内通知过的类别 key 集合（由调用方维护）。 */
  notifiedKinds: Set<string>
  /** 归档时间戳；非 null 表示已归档。 */
  archivedAt?: string | null
}

/**
 * 去重 key：`${teammateId}:${kind}`。
 * 与 OpenBot `notificationRequestKey` 同思路：同一队友同一类别在同一窗口内只通知一次。
 */
export function dedupKeyFor(teammateId: string, kind: TeammateNotifyKind): string {
  return `${teammateId}:${kind}`
}

/**
 * 判断状态变化是否应触发通知。
 * 只有「从非 waiting 转入 waiting」或「从非 failed 转入 failed」才算新事件。
 */
function isNotifiableTransition(
  prevState: TeammateStatus,
  currentState: TeammateStatus,
): TeammateNotifyKind | null {
  if (currentState === 'waiting' && prevState !== 'waiting') return 'waiting'
  if (currentState === 'failed' && prevState !== 'failed') return 'failed'
  return null
}

/**
 * 队友通知决策主函数。
 *
 * 调用方在 teammate.status 变化时调用此函数，根据返回的 action 决定：
 * - `'notify'` → 调用 api.showNotification，并将 dedupKey 加入 notifiedKinds
 * - `'suppress'` → 不通知（DM 在前台，用户已看到）
 * - `'skip'` → 不通知（无状态变化或已在去重窗口内）
 */
export function decideTeammateNotification(input: TeammateNotifyInput): TeammateNotifyDecision {
  // 1. 归档队友不通知
  if (input.archivedAt) return { action: 'skip' }

  // 2. DM 在前台 → 抑制
  if (input.isDmActive) return { action: 'suppress' }

  // 3. 判断是否为可通知的状态转入
  const kind = isNotifiableTransition(input.prevState, input.currentState)
  if (!kind) return { action: 'skip' }

  // 4. 去重：同一类别在窗口内已通知过
  const key = dedupKeyFor(input.teammateId, kind)
  if (input.notifiedKinds.has(key)) return { action: 'skip' }

  // 5. 通知
  return {
    action: 'notify',
    kind,
    sessionId: input.sessionId,
    dedupKey: key,
  }
}
