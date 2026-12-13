/**
 * Webhook 路由 / 墓碑 / 投递凭据仓储（#169）。
 *
 * - 每条 workflow 至多一条路由；全库最多 `WEBHOOK_ROUTE_LIMIT` 条活跃路由。
 * - secret 只存密文（safeStorage 加密，见 webhookSecretCipher），明文只在
 *   创建 / 轮换的响应里出现一次。
 * - 撤销 = 写墓碑 + 删路由行：routeId 永久保留在 `workflow_webhook_tombstones`
 *   里，旧 URL 只会命中 404，也不会被重新分配。
 * - receipt 的唯一键是 `(route_id, delivery_id)`：重复投递返回既有 runId，
 *   调用方据此回 200 而不是再跑一次；7 天后可清理。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import { randomBytes } from 'crypto'
import { teamError } from './errors'

/** 全库活跃路由上限（每 host 64 条）。 */
export const WEBHOOK_ROUTE_LIMIT = 64

/** receipt 保留窗口：7 天。 */
export const WEBHOOK_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export interface WorkflowWebhookRow {
  id: string
  workflow_id: string
  team_id: string
  secret_ciphertext: string
  created_at: string
  updated_at: string
}

export interface WorkflowWebhookReceiptRow {
  route_id: string
  delivery_id: string
  workflow_id: string
  run_id: string
  created_at: string
}

/** 生成 `whsec_<base64url(32 bytes)>` 形式的 secret。 */
export function createWebhookSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`
}

function findTombstone(db: DatabaseType, routeId: string): boolean {
  const row = db
    .prepare('SELECT route_id FROM workflow_webhook_tombstones WHERE route_id = ?')
    .get(routeId) as { route_id: string } | undefined
  return row !== undefined
}

export function isWebhookRouteTombstoned(db: DatabaseType, routeId: string): boolean {
  return findTombstone(db, routeId)
}

export function findWorkflowWebhookRow(
  db: DatabaseType,
  workflowId: string,
): WorkflowWebhookRow | null {
  const row = db
    .prepare('SELECT * FROM workflow_webhooks WHERE workflow_id = ?')
    .get(workflowId) as WorkflowWebhookRow | undefined
  return row ?? null
}

export function findWebhookRowByRouteId(
  db: DatabaseType,
  routeId: string,
): WorkflowWebhookRow | null {
  const row = db
    .prepare('SELECT * FROM workflow_webhooks WHERE id = ?')
    .get(routeId) as WorkflowWebhookRow | undefined
  return row ?? null
}

export function countActiveWorkflowWebhookRows(db: DatabaseType): number {
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM workflow_webhooks')
    .get() as { count: number }
  return row.count
}

/** 某个队友参与的所有 workflow 的 webhook 路由（归档队友时撤销）。 */
export function listWorkflowWebhookRowsForTeammate(
  db: DatabaseType,
  teammateId: string,
): WorkflowWebhookRow[] {
  return db
    .prepare(
      `SELECT w.* FROM workflow_webhooks w
       JOIN workflow_steps s ON s.workflow_id = w.workflow_id
       WHERE s.teammate_id = ?`,
    )
    .all(teammateId) as WorkflowWebhookRow[]
}

export function createWorkflowWebhookRow(
  db: DatabaseType,
  options: {
    id: string
    workflowId: string
    teamId: string
    secretCiphertext: string
    at: string
  },
): WorkflowWebhookRow {
  const { id, workflowId, teamId, secretCiphertext, at } = options
  if (findTombstone(db, id)) throw teamError('webhookRouteRevoked', { routeId: id })
  if (findWorkflowWebhookRow(db, workflowId)) {
    throw teamError('workflowWebhookExists', { workflowId })
  }
  if (countActiveWorkflowWebhookRows(db) >= WEBHOOK_ROUTE_LIMIT) {
    throw teamError('webhookRouteLimitReached', { limit: WEBHOOK_ROUTE_LIMIT })
  }

  db.prepare(
    `INSERT INTO workflow_webhooks
       (id, workflow_id, team_id, secret_ciphertext, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, workflowId, teamId, secretCiphertext, at, at)

  const row = findWorkflowWebhookRow(db, workflowId)
  if (!row) throw new Error('workflow webhook projection could not be read after create')
  return row
}

export function rotateWorkflowWebhookSecretRow(
  db: DatabaseType,
  options: { routeId: string; secretCiphertext: string; at: string },
): WorkflowWebhookRow | null {
  const { routeId, secretCiphertext, at } = options
  const result = db
    .prepare('UPDATE workflow_webhooks SET secret_ciphertext = ?, updated_at = ? WHERE id = ?')
    .run(secretCiphertext, at, routeId)
  if (Number(result.changes) === 0) return null
  return findWebhookRowByRouteId(db, routeId)
}

/**
 * 撤销路由：先写墓碑再删行（同一事务）。
 *
 * 路由不存在 / 已撤销时返回 false 且不改墓碑（保留第一次撤销的原因与时间）；
 * 墓碑只会由真实存在的路由产生，因此 workflow_id 一定可写。
 */
export function revokeWorkflowWebhookRow(
  db: DatabaseType,
  options: { routeId: string; reason: string; at: string },
): boolean {
  const { routeId, reason, at } = options
  const row = findWebhookRowByRouteId(db, routeId)
  if (!row) return false

  const run = db.transaction(() => {
    db.prepare(
      `INSERT INTO workflow_webhook_tombstones(route_id, workflow_id, reason, revoked_at)
       VALUES (?, ?, ?, ?)`,
    ).run(routeId, row.workflow_id, reason, at)
    db.prepare('DELETE FROM workflow_webhooks WHERE id = ?').run(routeId)
  })
  run()
  return true
}

export function findWebhookReceipt(
  db: DatabaseType,
  routeId: string,
  deliveryId: string,
): WorkflowWebhookReceiptRow | null {
  const row = db
    .prepare('SELECT * FROM workflow_webhook_receipts WHERE route_id = ? AND delivery_id = ?')
    .get(routeId, deliveryId) as WorkflowWebhookReceiptRow | undefined
  return row ?? null
}

/** 写入 receipt；同一 (routeId, deliveryId) 已存在时返回 false（重复投递）。 */
export function insertWebhookReceipt(
  db: DatabaseType,
  options: {
    routeId: string
    deliveryId: string
    workflowId: string
    runId: string
    at: string
  },
): boolean {
  const result = db
    .prepare(
      `INSERT OR IGNORE INTO workflow_webhook_receipts
         (route_id, delivery_id, workflow_id, run_id, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(options.routeId, options.deliveryId, options.workflowId, options.runId, options.at)
  return Number(result.changes) > 0
}

/** 清理早于 beforeIso 的 receipt；返回删除条数。 */
export function pruneWebhookReceipts(db: DatabaseType, beforeIso: string): number {
  return db
    .prepare('DELETE FROM workflow_webhook_receipts WHERE created_at < ?')
    .run(beforeIso).changes
}
