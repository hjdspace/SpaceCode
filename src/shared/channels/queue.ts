/**
 * 消息队列 Channel 定义（#162）— IPC 与 DTO 的单一真相源。
 *
 * 前缀 `queue:`。 deliveries 的唯一真相源在主进程 SQLite（ADR 0022）：
 * Renderer 只读投影、发命令，不接触数据库。状态机与转换守卫在
 * `@electron/team/deliveryState`（纯函数），本文件只承载线上形状。
 *
 * 状态枚举照 OpenBot `packages/contracts/src/ipc-queue.ts` 的
 * QUEUE_DELIVERY_STATUSES 移植（单机版裁掉 hold / lane 多路）。
 */
import { defineNamespace } from '@/shared/channelMap'
import type { TeamErrorPayload } from '@electron/team/errors'

export const QUEUE_PREFIX = 'queue:'

/** 与 OpenBot 同名的七态机：queued → starting → running → 终态。 */
export const QUEUE_DELIVERY_STATUSES = [
  'queued',
  'starting',
  'running',
  'completed',
  'failed',
  'interrupted',
  'cancelled',
] as const
export type QueueDeliveryStatus = (typeof QUEUE_DELIVERY_STATUSES)[number]

export const QUEUE_LANES = ['main'] as const
export type QueueLane = (typeof QUEUE_LANES)[number]

/** 排队优先级：'now' = 插话（安全点打断当前回合），'later' = 回合后 FIFO。 */
export type QueuePriority = 'now' | 'later'

/** 单条正文的长度上限；超出视为越界参数（与 DM 正文同一量级）。 */
export const QUEUE_PAYLOAD_MAX_LENGTH = 200_000
/** payload_json 引用的待办快照上限。 */
export const QUEUE_TODO_REFERENCES_MAX = 32
/** 单会话排队上限：防止队列无限增长拖垮 drain。 */
export const QUEUE_MAX_PENDING_PER_SESSION = 50
/** delivery id / 会话 id 的最大长度。 */
export const QUEUE_ID_MAX_LENGTH = 128

/** 附件投影：文件引用（路径），不含字节。 */
export interface QueueFileAttachment {
  name: string
  path: string
  isFolder: boolean
}

/** 图片投影：字节已由 image:save 落盘，按 id 读回。 */
export interface QueueImageAttachment {
  id: string
  name: string
  type: 'image'
  mimeType: string
  previewUrl: string
}

/**
 * 发送载荷：出队重放时宿主据此重建一次 handleSend。
 * 与 PendingMessage 的字段一一对应（attachments 只保留 path 引用，
 * images 只保留 id 引用 —— 字节在 chat-images / uploads 目录里）。
 */
export interface DeliveryPayload {
  content: string
  attachments: QueueFileAttachment[]
  images: QueueImageAttachment[]
  displayLabel?: string
  todoReferences?: unknown[]
  priority: QueuePriority
}

/** 一条持久化投递的只读投影（renderer 可见的全部形状）。 */
export interface QueueDelivery {
  id: string
  sessionId: string
  lane: QueueLane
  status: QueueDeliveryStatus
  payload: DeliveryPayload
  /** 排第几（1 起）；终态条目为 null。由主进程按 queued_at 派生，不落库。 */
  position: number | null
  error: string | null
  queuedAt: string
  startedAt: string | null
  endedAt: string | null
  createdAt: string
}

/** 主进程侧的 delivery 行（含恢复所需的内部字段；不跨 IPC 下发）。 */
export interface DeliveryRecord {
  id: string
  sessionId: string
  lane: QueueLane
  status: QueueDeliveryStatus
  payload: DeliveryPayload
  /** 引擎转录里这条 user 消息的 uuid；发送成功后回填，启动恢复据此对账。 */
  turnUuid: string | null
  queuedAt: string
  createdAt: string
}

/** 单会话队列快照：投影订阅 / 恢复查询共用。 */
export interface QueueSnapshot {
  sessionId: string
  deliveries: QueueDelivery[]
}

// ── 命令 ──────────────────────────────────────────────────────────────

/** 入队（按了发送但回合在飞）。idempotencyKey 由渲染层生成（消息 id），重放只落一行。 */
export interface QueueEnqueueCommand {
  type: 'queue.enqueue'
  sessionId: string
  /** delivery id；与渲染层内存条目同 id，投影去重靠它。 */
  id: string
  payload: DeliveryPayload
  idempotencyKey: string
}

/** 标记派发中：宿主已把队首交给 sendMessage 通路。 */
export interface QueueStartCommand {
  type: 'queue.start'
  deliveryId: string
}

/** 引擎受理（IPC 兑现）：running + 回填引擎转录里的 user 消息 uuid。 */
export interface QueueRunningCommand {
  type: 'queue.running'
  deliveryId: string
  turnUuid: string | null
}

/** 回合收口：本轮所有 running 的 delivery 落终态。 */
export interface QueueFinishCommand {
  type: 'queue.finish'
  sessionId: string
  status: 'completed' | 'failed' | 'interrupted'
  error?: string | null
}

/** 取消排队中的一条（用户点 ×）。 */
export interface QueueCancelCommand {
  type: 'queue.cancel'
  deliveryId: string
}

/** 召回：把排队中的一条退回编辑器（从队列移除）。 */
export interface QueueRecallCommand {
  type: 'queue.recall'
  deliveryId: string
}

/** 启动恢复：主进程自查 starting/running 的对账结果（读引擎转录后调用）。 */
export interface QueueReconcileCommand {
  type: 'queue.reconcile'
  verdicts: Array<{ deliveryId: string; verdict: 'completed' | 'interrupted' | 'requeue' }>
}

/**
 * 按会话恢复：渲染层拿到会话工作目录后，把本会话 interrupted 且可安全重放
 * 的条目重新排队（主进程按 deliveryState.isDeliveryReplayable 守卫，插话不回）。
 */
export interface QueueRestoreCommand {
  type: 'queue.restore'
  sessionId: string
}

export type QueueCommand =
  | QueueEnqueueCommand
  | QueueStartCommand
  | QueueRunningCommand
  | QueueFinishCommand
  | QueueCancelCommand
  | QueueRecallCommand
  | QueueReconcileCommand
  | QueueRestoreCommand

export type QueueCommandValue =
  | QueueSnapshot
  | QueueDelivery
  | { delivery: QueueDelivery | null }
  | { reconciled: number }
  | { restored: number }
  | { recalled: boolean; delivery: QueueDelivery | null }

/** 命令结果信封：与 team 域同一形态，稳定错误不靠异常跨进程。 */
export type QueueResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: TeamErrorPayload }

export const queueNamespace = defineNamespace({
  channels: {
    /** 读单会话队列快照（打开面板 / 恢复后拉取）。 */
    snapshot: {
      req: [] as unknown as [sessionId: string],
      res: null as unknown as QueueResult<QueueSnapshot>,
    },
    /** 统一命令入口（enqueue / start / running / finish / cancel / recall / reconcile）。 */
    command: {
      req: [] as unknown as [command: QueueCommand],
      res: null as unknown as QueueResult<QueueCommandValue>,
    },
  },
  events: {
    /** 投影广播：任何写命令提交成功后推全量单会话快照。 */
    onSnapshot: {
      channel: 'snapshot',
      args: [] as unknown as [snapshot: QueueSnapshot],
    },
  },
})

export type QueueRendererApi = import('@/shared/channelMap').DeriveRendererApi<typeof queueNamespace.channels>
export type QueueEventApi = import('@/shared/channelMap').DeriveEventApi<typeof queueNamespace.events>
