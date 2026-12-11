/**
 * Delivery 状态机（#162）— 纯函数，无 IO，无 Pinia。
 *
 * 状态与转换表照 OpenBot `mailbox-store.ts` 的 deliveries 语义移植：
 *   queued → starting → running → completed | failed | interrupted
 *   queued → cancelled（用户取消；OpenBot 只允许取消 queued —— 已在引擎里的
 *   条目不从这里砍，abort 是另一条通路）
 *   starting / running → interrupted → queued（启动恢复重入队）
 *
 * 非法转换返回稳定错误码而不是静默改状态：调用方（门面与启动恢复）把
 * decision.kind === 'illegal' 压成日志，写库动作不发生。
 *
 * position（排第几）是只读派生值：对同一会话按 queued_at 排序后从 1 数起，
 * 终态条目没有 position —— 与 OpenBot `#queuedPositions` 一致，不落库。
 */
import type { DeliveryPayload, DeliveryRecord, QueueDeliveryStatus } from '@/shared/channels/queue'

/** 状态机内部用的状态别名；线上形状见 @/shared/channels/queue。 */
export type DeliveryStatus = QueueDeliveryStatus
export const DELIVERY_STATUSES = [
  'queued',
  'starting',
  'running',
  'completed',
  'failed',
  'interrupted',
  'cancelled',
] as const

/** 仍在队列里（等待/正在执行）的状态；快照与恢复都只关心这些。 */
export const OPEN_DELIVERY_STATUSES: readonly DeliveryStatus[] = [
  'queued',
  'starting',
  'running',
]

/** 启动恢复需要逐条对账的状态（崩溃时进程没了，结果无从知晓）。 */
export const UNRESOLVED_DELIVERY_STATUSES: readonly DeliveryStatus[] = [
  'starting',
  'running',
]

export type DeliveryStatusDecision =
  | { kind: 'change'; status: DeliveryStatus; patch: DeliveryStatusPatch }
  | { kind: 'same' }
  | { kind: 'illegal' }

/** 状态转换允许同时写入的字段；error 只能随失败类转换写入。 */
export interface DeliveryStatusPatch {
  error?: string | null
  turnUuid?: string | null
}

function change(status: DeliveryStatus, patch: DeliveryStatusPatch = {}): DeliveryStatusDecision {
  return { kind: 'change', status, patch }
}

const SAME: DeliveryStatusDecision = { kind: 'same' }
const ILLEGAL: DeliveryStatusDecision = { kind: 'illegal' }

/**
 * 标记「正在派发」：宿主已把正文交给引擎（sendMessage IPC 兑现前）。
 * 守卫照 OpenBot `markStarting`：只能从 queued 出发。
 */
export function decideDeliveryStarting(current: DeliveryStatus): DeliveryStatusDecision {
  if (current === 'queued') return change('starting', { error: null })
  return current === 'starting' ? SAME : ILLEGAL
}

/**
 * 标记「引擎已受理」（sendMessage IPC 兑现）：starting → running，
 * 同时回填引擎转录里的 user 消息 uuid，启动恢复靠它对账。
 */
export function decideDeliveryRunning(
  current: DeliveryStatus,
  turnUuid: string | null,
): DeliveryStatusDecision {
  if (current === 'starting' || current === 'running') {
    return change('running', { error: null, ...(turnUuid ? { turnUuid } : {}) })
  }
  return ILLEGAL
}

/**
 * 终态（completed / failed / interrupted）：OpenBot `markTerminal` 只允许从
 * starting / running 进入 —— 排队中的条目从不「完成」。
 */
export function decideDeliveryTerminal(
  current: DeliveryStatus,
  status: 'completed' | 'failed' | 'interrupted',
  error: string | null,
): DeliveryStatusDecision {
  if (current === 'starting' || current === 'running') {
    return change(status, { error })
  }
  return ILLEGAL
}

/** 用户取消：只有还在排队的条目可取消。 */
export function decideDeliveryCancelled(current: DeliveryStatus): DeliveryStatusDecision {
  if (current === 'queued') return change('cancelled', { error: null })
  return ILLEGAL
}

/**
 * 启动恢复的逐条判定（照 OpenBot `reconcileOrphanedDelivery` 的收敛规则，裁剪到
 * 单机单窗口的形态）：
 *  - 转录证明该轮已完成（引擎写了这条 user 消息之后的 assistant 回复）→ completed；
 *  - 未完成 → interrupted（崩溃时被砍），普通消息（可安全重放）→ queued 重新排队。
 */
export type DeliveryRecoveryVerdict = 'completed' | 'interrupted' | 'requeue'

export function decideDeliveryRecovery(
  record: Pick<DeliveryRecord, 'status'>,
  verdict: DeliveryRecoveryVerdict,
): DeliveryStatusDecision {
  // 启动恢复：starting/running 的在飞事实由转录裁决
  if (record.status === 'starting' || record.status === 'running') {
    if (verdict === 'completed') return change('completed', { error: null })
    if (verdict === 'interrupted') return change('interrupted', { error: null })
    return change('queued', { error: null, turnUuid: null })
  }
  // 渲染层恢复（queue.restore）：interrupted 的可重放条目拉回队列；
  // 其余状态不接受 requeue（completed/failed/cancelled 不许复活）。
  if (record.status === 'interrupted' && verdict === 'requeue') {
    return change('queued', { error: null, turnUuid: null })
  }
  return ILLEGAL
}

/**
 * 从 payload 判断这条消息能否在崩溃后安全重放。
 *
 * 「立即发送」（steer, priority=now）崩溃时打断语义无从恢复 —— 打断点在哪个
 * 工具边界只有当时的进程知道，重放等于把一次工具边界打断改成整轮 abort。
 * 普通排队消息（纯文本 + 引用待办快照）重放安全；带图片的也能重放 —— 图片
 * 字节已落 chat-images（image:save 在入队前完成），重放按 id 读回。
 */
export function isDeliveryReplayable(payload: DeliveryPayload): boolean {
  return payload.priority !== 'now'
}

// ── 只读派生 ──────────────────────────────────────────────────────────

export function isOpenDelivery(status: DeliveryStatus): boolean {
  return (OPEN_DELIVERY_STATUSES as readonly string[]).includes(status)
}

/**
 * 队列快照的 position 派生：按 queued_at（其次 created_at，稳定排序）升序数起。
 * 与 OpenBot 一致：`running` 也有 position（它通常占着第 1 位）。
 */
export function queuedPositions(records: readonly DeliveryRecord[]): Map<string, number> {
  const open = records.filter(record => isOpenDelivery(record.status))
  const sorted = [...open].sort((a, b) =>
    a.queuedAt.localeCompare(b.queuedAt) || a.createdAt.localeCompare(b.createdAt),
  )
  const positions = new Map<string, number>()
  sorted.forEach((record, index) => positions.set(record.id, index + 1))
  return positions
}
