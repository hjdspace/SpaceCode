/**
 * Deliveries 仓储（#162）：消息队列的 SQLite 读写。
 *
 * 领域语义（照 OpenBot `mailbox-store.ts` 的 deliveries 移植，单机版裁掉
 * lane 多路 / hold / 批处理编译）：
 *  - 一条用户消息从「按下发送」到「回合结束」是一条 delivery；
 *  - 状态机守卫在 deliveryState.ts（纯函数），仓储只执行已裁决的转换，
 *    非法转换抛稳定错误而不是静默改状态；
 *  - idempotency_key 幂等：同一键重放只落一行（发送 IPC 没送达时的重试安全）；
 *  - 终态行保留（interrupted / failed 用户要能看到原因），已完成的按会话
 *    只保留最近 N 条做审计，排队快照永远只看开放态。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import {
  QUEUE_DELIVERY_STATUSES,
  QUEUE_ID_MAX_LENGTH,
  QUEUE_MAX_PENDING_PER_SESSION,
  QUEUE_PAYLOAD_MAX_LENGTH,
  QUEUE_TODO_REFERENCES_MAX,
  type DeliveryPayload,
  type DeliveryRecord,
  type QueueDelivery,
  type QueueDeliveryStatus,
  type QueueLane,
} from '@/shared/channels/queue'
import { teamError } from './errors'
import {
  decideDeliveryCancelled,
  decideDeliveryRecovery,
  decideDeliveryRunning,
  decideDeliveryStarting,
  decideDeliveryTerminal,
  isDeliveryReplayable,
  isOpenDelivery,
  queuedPositions,
  type DeliveryStatusDecision,
} from './deliveryState'

const TERMINAL_KEEP_PER_SESSION = 20

// ── 行映射 ───────────────────────────────────────────────────────────

interface DeliveryRow {
  id: string
  session_id: string
  lane: string
  status: string
  payload_json: string
  priority: string
  idempotency_key: string | null
  turn_uuid: string | null
  error: string | null
  queued_at: string
  started_at: string | null
  ended_at: string | null
  created_at: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 校验 id：非空、长度受限。 */
function normalizeId(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > QUEUE_ID_MAX_LENGTH) {
    throw teamError('invalidCommand')
  }
  return value
}

function normalizeStatus(value: string): QueueDeliveryStatus {
  return (QUEUE_DELIVERY_STATUSES as readonly string[]).includes(value)
    ? (value as QueueDeliveryStatus)
    : 'failed'
}

/** payload 校验：正文非空不超限、附件只留引用字段（字节绝不进库）。 */
function normalizePayload(raw: unknown): DeliveryPayload {
  if (!isRecord(raw)) throw teamError('invalidCommand')
  const content = raw.content
  if (typeof content !== 'string' || content.length === 0 || content.length > QUEUE_PAYLOAD_MAX_LENGTH) {
    throw teamError('invalidCommand')
  }
  const attachments: DeliveryPayload['attachments'] = []
  if (raw.attachments !== undefined && raw.attachments !== null) {
    if (!Array.isArray(raw.attachments)) throw teamError('invalidCommand')
    for (const entry of raw.attachments) {
      if (!isRecord(entry)) throw teamError('invalidCommand')
      const name = entry.name
      const path = entry.path
      if (typeof name !== 'string' || typeof path !== 'string' || path.length === 0) {
        throw teamError('invalidCommand')
      }
      attachments.push({ name, path, isFolder: entry.isFolder === true })
    }
  }
  const images: DeliveryPayload['images'] = []
  if (raw.images !== undefined && raw.images !== null) {
    if (!Array.isArray(raw.images)) throw teamError('invalidCommand')
    for (const entry of raw.images) {
      if (!isRecord(entry)) throw teamError('invalidCommand')
      const id = entry.id
      const name = entry.name
      const mimeType = entry.mimeType
      if (typeof id !== 'string' || id.length === 0 || typeof name !== 'string') {
        throw teamError('invalidCommand')
      }
      images.push({
        id,
        name,
        type: 'image',
        mimeType: typeof mimeType === 'string' ? mimeType : 'image/png',
        previewUrl: '',
      })
    }
  }
  let todoReferences: unknown[] | undefined
  if (Array.isArray(raw.todoReferences) && raw.todoReferences.length > 0) {
    if (raw.todoReferences.length > QUEUE_TODO_REFERENCES_MAX) throw teamError('invalidCommand')
    todoReferences = raw.todoReferences
  }
  const priority = raw.priority === 'now' ? 'now' : 'later'
  const payload: DeliveryPayload = { content, attachments, images, priority }
  if (typeof raw.displayLabel === 'string' && raw.displayLabel.length > 0) {
    payload.displayLabel = raw.displayLabel
  }
  if (todoReferences) payload.todoReferences = todoReferences
  return payload
}

function rowToRecord(row: DeliveryRow): DeliveryRecord {
  let payload: DeliveryPayload = { content: '', attachments: [], images: [], priority: 'later' }
  try {
    payload = normalizePayload(JSON.parse(row.payload_json))
  } catch {
    // payload 损坏：保留骨架，content 置空 —— 该条目用户可见但不再自动发送
  }
  return {
    id: row.id,
    sessionId: row.session_id,
    lane: 'main' as QueueLane,
    status: normalizeStatus(row.status),
    payload: { ...payload, priority: row.priority === 'now' ? 'now' : 'later' },
    turnUuid: row.turn_uuid,
    queuedAt: row.queued_at,
    createdAt: row.created_at,
  }
}

function rowToDelivery(row: DeliveryRow, position: number | null): QueueDelivery {
  const record = rowToRecord(row)
  return {
    id: record.id,
    sessionId: record.sessionId,
    lane: record.lane,
    status: record.status,
    payload: record.payload,
    position,
    error: row.error,
    queuedAt: row.queued_at,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    createdAt: row.created_at,
  }
}

// ── 读取 ─────────────────────────────────────────────────────────────

function listSessionRows(db: DatabaseType, sessionId: string): DeliveryRow[] {
  return db
    .prepare('SELECT * FROM deliveries WHERE session_id = ? ORDER BY queued_at ASC, created_at ASC')
    .all(sessionId) as DeliveryRow[]
}

/** 单会话队列快照：开放态按序带 position，终态（最近若干条）不带。 */
export function loadQueueSnapshot(db: DatabaseType, sessionId: string): QueueDelivery[] {
  const rows = listSessionRows(db, sessionId)
  const positions = queuedPositions(rows.map(rowToRecord))
  return rows
    .map(row => rowToDelivery(row, positions.get(row.id) ?? null))
    .filter(delivery => isOpenDelivery(delivery.status))
}

/** 单条 delivery 行；不存在返回 null。 */
export function findDeliveryRow(db: DatabaseType, deliveryId: string): DeliveryRow | null {
  return (db
    .prepare('SELECT * FROM deliveries WHERE id = ?')
    .get(deliveryId) ?? null) as DeliveryRow | null
}

/** 启动恢复扫描：全部 starting / running 的行。 */
export function listUnresolvedDeliveries(db: DatabaseType): DeliveryRecord[] {
  const rows = db
    .prepare("SELECT * FROM deliveries WHERE status IN ('starting','running') ORDER BY queued_at ASC")
    .all() as DeliveryRow[]
  return rows.map(rowToRecord)
}

// ── 写入 ─────────────────────────────────────────────────────────────

export interface EnqueueDeliveryOptions {
  id: string
  sessionId: string
  payload: unknown
  idempotencyKey?: unknown
  /** lane 分区预留字段（issue #162 第 6 步：暂不启用，只写 'main'）。 */
  lane?: string
  at: string
}

/**
 * 入队。幂等键已存在时回放既有行（created=false），不产生第二行 ——
 * 「按了发送但结果没回屏」的重试据此安全。
 */
export function enqueueDelivery(
  db: DatabaseType,
  options: EnqueueDeliveryOptions,
): { delivery: QueueDelivery; created: boolean } {
  const id = normalizeId(options.id)
  const sessionId = normalizeId(options.sessionId)
  const payload = normalizePayload(options.payload)
  const idempotencyKey =
    typeof options.idempotencyKey === 'string' && options.idempotencyKey.length > 0
      ? options.idempotencyKey.slice(0, QUEUE_ID_MAX_LENGTH)
      : null

  const existingByTurn = findDeliveryRow(db, id)
  if (existingByTurn) {
    return { delivery: rowToDelivery(existingByTurn, null), created: false }
  }
  if (idempotencyKey) {
    const existing = (db
      .prepare('SELECT * FROM deliveries WHERE idempotency_key = ?')
      .get(idempotencyKey) ?? null) as DeliveryRow | null
    if (existing) return { delivery: rowToDelivery(existing, null), created: false }
  }

  const pending = db
    .prepare(
      "SELECT COUNT(*) AS count FROM deliveries WHERE session_id = ? AND status IN ('queued','starting','running')",
    )
    .get(sessionId) as { count: number }
  if (pending.count >= QUEUE_MAX_PENDING_PER_SESSION) throw teamError('invalidCommand')

  db.prepare(
    `INSERT INTO deliveries(id, session_id, lane, status, payload_json, priority, idempotency_key, queued_at, created_at, updated_at)
     VALUES (?, ?, 'main', 'queued', ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    sessionId,
    JSON.stringify(payload),
    payload.priority,
    idempotencyKey,
    options.at,
    options.at,
    options.at,
  )
  const row = findDeliveryRow(db, id)
  if (!row) throw teamError('databaseUnavailable')
  return { delivery: rowToDelivery(row, null), created: true }
}

/**
 * 执行一次状态转换。decision 由调用方从 deliveryState 的 decide* 产出；
 * same / illegal 在这里统一落地：same 不写库，illegal 抛稳定错误。
 */
function applyDecision(
  db: DatabaseType,
  row: DeliveryRow,
  decision: DeliveryStatusDecision,
  at: string,
): DeliveryRow | null {
  if (decision.kind === 'same') return row
  if (decision.kind === 'illegal') throw teamError('invalidCommand')

  const patch = decision.patch
  const sets: string[] = ['status = ?', 'updated_at = ?']
  const args: unknown[] = [decision.status, at]
  if ('error' in patch && patch.error !== undefined) {
    sets.push('error = ?')
    args.push(patch.error)
  }
  if ('turnUuid' in patch && patch.turnUuid !== undefined) {
    sets.push('turn_uuid = ?')
    args.push(patch.turnUuid)
  }
  if (decision.status === 'starting') {
    sets.push('started_at = COALESCE(started_at, ?)')
    args.push(at)
  }
  if (['completed', 'failed', 'interrupted', 'cancelled'].includes(decision.status)) {
    sets.push('ended_at = ?')
    args.push(at)
  }
  args.push(row.id)
  db.prepare(`UPDATE deliveries SET ${sets.join(', ')} WHERE id = ?`).run(...args)
  return findDeliveryRow(db, row.id)
}

/** 标记派发中（queued → starting）。 */
export function startDelivery(db: DatabaseType, deliveryId: string, at: string): DeliveryRow | null {
  const row = findDeliveryRow(db, deliveryId)
  if (!row) return null
  return applyDecision(db, row, decideDeliveryStarting(normalizeStatus(row.status)), at)
}

/** 引擎受理（→ running，回填引擎转录 uuid）。 */
export function markDeliveryRunning(
  db: DatabaseType,
  deliveryId: string,
  turnUuid: string | null,
  at: string,
): DeliveryRow | null {
  const row = findDeliveryRow(db, deliveryId)
  if (!row) return null
  return applyDecision(db, row, decideDeliveryRunning(normalizeStatus(row.status), turnUuid), at)
}

/** 回合收口终态（starting/running → completed|failed|interrupted）。 */
export function finishDelivery(
  db: DatabaseType,
  deliveryId: string,
  status: 'completed' | 'failed' | 'interrupted',
  error: string | null,
  at: string,
): DeliveryRow | null {
  const row = findDeliveryRow(db, deliveryId)
  if (!row) return null
  return applyDecision(db, row, decideDeliveryTerminal(normalizeStatus(row.status), status, error), at)
}

/** 会话收口：该会话所有 running 的 delivery 落同一终态；返回受影响的行。 */
export function finishSessionDeliveries(
  db: DatabaseType,
  sessionId: string,
  status: 'completed' | 'failed' | 'interrupted',
  error: string | null,
  at: string,
): DeliveryRow[] {
  const rows = db
    .prepare("SELECT * FROM deliveries WHERE session_id = ? AND status IN ('starting','running')")
    .all(sessionId) as DeliveryRow[]
  const updated: DeliveryRow[] = []
  for (const row of rows) {
    const next = applyDecision(db, row, decideDeliveryTerminal(normalizeStatus(row.status), status, error), at)
    if (next) updated.push(next)
  }
  return updated
}

/** 用户取消排队中的一条。 */
export function cancelDelivery(db: DatabaseType, deliveryId: string, at: string): DeliveryRow | null {
  const row = findDeliveryRow(db, deliveryId)
  if (!row) return null
  return applyDecision(db, row, decideDeliveryCancelled(normalizeStatus(row.status)), at)
}

/** 召回前的寻址：按 delivery id 读属主会话（召回会删行，服务层广播需要它）。 */
export function findDeliverySessionId(db: DatabaseType, deliveryId: string): string | null {
  const row = db
    .prepare('SELECT session_id AS sid FROM deliveries WHERE id = ?')
    .get(deliveryId) as { sid: string } | undefined
  return row?.sid ?? null
}

/**
 * 召回：排队中的条目直接删除（退回编辑器由渲染层处理），返回被召回的载荷；
 * 不存在或不在队里返回 null。
 */
export function recallDelivery(db: DatabaseType, deliveryId: string): DeliveryPayload | null {
  const row = findDeliveryRow(db, deliveryId)
  if (!row || normalizeStatus(row.status) !== 'queued') return null
  db.prepare('DELETE FROM deliveries WHERE id = ?').run(deliveryId)
  return rowToRecord(row).payload
}

/** 启动恢复：对一条 starting/running 的 delivery 应用裁决。 */
export function reconcileDelivery(
  db: DatabaseType,
  deliveryId: string,
  verdict: 'completed' | 'interrupted' | 'requeue',
  at: string,
): DeliveryRow | null {
  const row = findDeliveryRow(db, deliveryId)
  if (!row) return null
  return applyDecision(db, row, decideDeliveryRecovery(rowToRecord(row), verdict), at)
}

/**
 * 渲染层恢复（queue.restore）：把该会话 interrupted 且可安全重放的条目拉回队列。
 * 插话（priority=now）与不可重放载荷不回 —— 打断语义无从恢复。
 * 返回重新入队的条数。
 */
export function restoreInterruptedDeliveries(
  db: DatabaseType,
  sessionId: string,
  at: string,
): number {
  const rows = db
    .prepare("SELECT * FROM deliveries WHERE session_id = ? AND status = 'interrupted'")
    .all(sessionId) as DeliveryRow[]
  let restored = 0
  for (const row of rows) {
    const record = rowToRecord(row)
    if (!isDeliveryReplayable(record.payload)) continue
    const next = applyDecision(db, row, decideDeliveryRecovery(record, 'requeue'), at)
    if (next) restored += 1
  }
  return restored
}

/** 审计修剪：每会话只留最近 N 条终态行（queued_at 降序），返回删除数。 */
export function pruneFinishedDeliveries(db: DatabaseType): number {
  const sessions = db
    .prepare("SELECT DISTINCT session_id AS sid FROM deliveries WHERE status IN ('completed','failed','interrupted','cancelled')")
    .all() as Array<{ sid: string }>
  let removed = 0
  for (const { sid } of sessions) {
    const result = db.prepare(
      `DELETE FROM deliveries
       WHERE session_id = ? AND status IN ('completed','failed','interrupted','cancelled')
         AND id NOT IN (
           SELECT id FROM deliveries
           WHERE session_id = ? AND status IN ('completed','failed','interrupted','cancelled')
           ORDER BY queued_at DESC, created_at DESC
           LIMIT ?
         )`,
    ).run(sid, sid, TERMINAL_KEEP_PER_SESSION)
    removed += result.changes
  }
  return removed
}
