/**
 * 本地脚本 API 的 SQLite 仓储（#168）。
 *
 * 三张表都在团队库（ADR 0022 的同一库）：
 *  - `automation_agents`：每队友开关与每小时配额，默认关闭；
 *  - `automation_deliveries`：脚本投递的持久状态与 24h 幂等；
 *  - `automation_pending`：脚本回合挂住的审批 / 提问。
 *
 * 写路径只从主进程来（Electron main 单写者），renderer 只读团队投影里的
 * `automation` 段。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import {
  AUTOMATION_DEFAULT_RUNS_PER_HOUR,
  AUTOMATION_IDEMPOTENCY_PREFIX,
  AUTOMATION_IDEMPOTENCY_WINDOW_MS,
  type AutomationAgentState,
  type AutomationAgentStates,
  type AutomationDeliveryKind,
  type AutomationDeliveryStatus,
  type AutomationDeliverySummary,
  type AutomationPendingKind,
  type AutomationPendingSummary,
} from '@/shared/automation'

interface AgentRow {
  teammate_id: string
  enabled: number
  runs_per_hour: number
  updated_at: string
}

interface DeliveryRow {
  id: string
  team_id: string
  teammate_id: string
  kind: string
  status: string
  client_message_id: string | null
  routine_id: string | null
  payload_json: string
  answer: string | null
  error: string | null
  session_id: string | null
  run_id: string | null
  created_at: string
  updated_at: string
}

interface PendingRow {
  request_id: string
  team_id: string
  teammate_id: string
  delivery_id: string
  kind: string
  tool_name: string
  tool_use_id: string | null
  input_json: string
  owner_only: number
  responded_by: string | null
  resolved_at: string | null
  created_at: string
}

const DELIVERY_STATUSES = new Set<AutomationDeliveryStatus>([
  'queued',
  'running',
  'waiting',
  'completed',
  'failed',
  'cancelled',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeStatus(value: string): AutomationDeliveryStatus {
  return DELIVERY_STATUSES.has(value as AutomationDeliveryStatus)
    ? (value as AutomationDeliveryStatus)
    : 'failed'
}

function rowToDelivery(row: DeliveryRow): AutomationDeliverySummary {
  const rawClientId = row.client_message_id
  return {
    id: row.id,
    teammateId: row.teammate_id,
    kind: (row.kind === 'routine' ? 'routine' : 'message') satisfies AutomationDeliveryKind,
    status: normalizeStatus(row.status),
    clientMessageId:
      rawClientId && rawClientId.startsWith(AUTOMATION_IDEMPOTENCY_PREFIX)
        ? rawClientId.slice(AUTOMATION_IDEMPOTENCY_PREFIX.length)
        : rawClientId,
    answer: row.answer,
    error: row.error,
    runId: row.run_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToPending(row: PendingRow): AutomationPendingSummary {
  let input: Record<string, unknown> = {}
  try {
    const parsed = JSON.parse(row.input_json) as unknown
    if (isRecord(parsed)) input = parsed
  } catch {
    // 损坏的 input：保留空对象，卡片仍然可见（脚本读到的是空参数）。
  }
  return {
    requestId: row.request_id,
    teammateId: row.teammate_id,
    deliveryId: row.delivery_id,
    kind: (row.kind === 'prompt' ? 'prompt' : 'approval') satisfies AutomationPendingKind,
    toolName: row.tool_name,
    toolUseId: row.tool_use_id,
    input,
    ownerOnly: row.owner_only === 1,
    createdAt: row.created_at,
  }
}

// ── 开关与配额 ───────────────────────────────────────────────────────

export function readAutomationAgentStates(db: DatabaseType): AutomationAgentStates {
  const rows = db.prepare('SELECT * FROM automation_agents').all() as AgentRow[]
  const states: AutomationAgentStates = {}
  for (const row of rows) {
    states[row.teammate_id] = {
      enabled: row.enabled === 1,
      runsPerHour: row.runs_per_hour,
    }
  }
  return states
}

export function findAutomationAgentState(
  db: DatabaseType,
  teammateId: string,
): AutomationAgentState | null {
  const row = db
    .prepare('SELECT * FROM automation_agents WHERE teammate_id = ?')
    .get(teammateId) as AgentRow | undefined
  if (!row) return null
  return { enabled: row.enabled === 1, runsPerHour: row.runs_per_hour }
}

/** 写入开关；runsPerHour 缺省时保留原值（首次落默认 30）。 */
export function upsertAutomationAgentState(
  db: DatabaseType,
  options: {
    teammateId: string
    enabled: boolean
    runsPerHour?: number
    at: string
  },
): AutomationAgentState {
  const current = findAutomationAgentState(db, options.teammateId)
  const runsPerHour = options.runsPerHour ?? current?.runsPerHour ?? AUTOMATION_DEFAULT_RUNS_PER_HOUR
  db.prepare(
    `INSERT INTO automation_agents(teammate_id, enabled, runs_per_hour, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(teammate_id) DO UPDATE SET
       enabled = excluded.enabled,
       runs_per_hour = excluded.runs_per_hour,
       updated_at = excluded.updated_at`,
  ).run(options.teammateId, options.enabled ? 1 : 0, runsPerHour, options.at)
  return { enabled: options.enabled, runsPerHour }
}

export function listEnabledAutomationTeammateIds(db: DatabaseType): string[] {
  const rows = db
    .prepare('SELECT teammate_id FROM automation_agents WHERE enabled = 1 ORDER BY updated_at ASC')
    .all() as Array<{ teammate_id: string }>
  return rows.map((row) => row.teammate_id)
}

// ── 投递 ─────────────────────────────────────────────────────────────

function findDeliveryByClientMessageId(
  db: DatabaseType,
  teamId: string,
  teammateId: string,
  clientMessageId: string,
): DeliveryRow | null {
  return (db
    .prepare(
      `SELECT * FROM automation_deliveries
       WHERE team_id = ? AND teammate_id = ? AND client_message_id = ?`,
    )
    .get(teamId, teammateId, clientMessageId) ?? null) as DeliveryRow | null
}

/**
 * 插入一条投递；clientMessageId 命中 24h 内的既有行时直接回放（created=false）。
 * 超过窗口的旧行让位：先删旧行再插入，保持 UNIQUE(team_id, client_message_id)。
 */
export function insertAutomationDelivery(
  db: DatabaseType,
  options: {
    id: string
    teamId: string
    teammateId: string
    kind: AutomationDeliveryKind
    clientMessageId?: string | null
    routineId?: string | null
    payload?: Record<string, unknown>
    at: string
  },
): { delivery: AutomationDeliverySummary; created: boolean } {
  const clientMessageId = options.clientMessageId
    ? `${AUTOMATION_IDEMPOTENCY_PREFIX}${options.clientMessageId}`
    : null
  if (clientMessageId) {
    const existing = findDeliveryByClientMessageId(
      db,
      options.teamId,
      options.teammateId,
      clientMessageId,
    )
    if (existing) {
      const createdAtMs = Date.parse(existing.created_at)
      const atMs = Date.parse(options.at)
      const withinWindow =
        Number.isFinite(createdAtMs)
        && Number.isFinite(atMs)
        && atMs - createdAtMs <= AUTOMATION_IDEMPOTENCY_WINDOW_MS
      if (withinWindow) return { delivery: rowToDelivery(existing), created: false }
      db.prepare('DELETE FROM automation_deliveries WHERE id = ?').run(existing.id)
    }
  }

  db.prepare(
    `INSERT INTO automation_deliveries(
       id, team_id, teammate_id, kind, status, client_message_id, routine_id,
       payload_json, answer, error, session_id, run_id, created_at, updated_at
     ) VALUES (?, ?, ?, ?, 'queued', ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
  ).run(
    options.id,
    options.teamId,
    options.teammateId,
    options.kind,
    clientMessageId,
    options.routineId ?? null,
    JSON.stringify(options.payload ?? {}),
    options.at,
    options.at,
  )

  const row = db
    .prepare('SELECT * FROM automation_deliveries WHERE id = ?')
    .get(options.id) as DeliveryRow
  return { delivery: rowToDelivery(row), created: true }
}

export function findAutomationDelivery(
  db: DatabaseType,
  options: { teamId: string; teammateId: string; id: string },
): AutomationDeliverySummary | null {
  const row = db
    .prepare(
      `SELECT * FROM automation_deliveries
       WHERE id = ? AND team_id = ? AND teammate_id = ?`,
    )
    .get(options.id, options.teamId, options.teammateId) as DeliveryRow | undefined
  return row ? rowToDelivery(row) : null
}

export function findAutomationDeliveryById(
  db: DatabaseType,
  id: string,
): AutomationDeliverySummary | null {
  const row = db
    .prepare('SELECT * FROM automation_deliveries WHERE id = ?')
    .get(id) as DeliveryRow | undefined
  return row ? rowToDelivery(row) : null
}

/** 应答 pending 时需要会话 id（引擎按会话寻址）；行不存在返回 null。 */
export function findAutomationDeliverySessionId(
  db: DatabaseType,
  id: string,
): string | null {
  const row = db
    .prepare('SELECT session_id FROM automation_deliveries WHERE id = ?')
    .get(id) as { session_id: string | null } | undefined
  return row?.session_id ?? null
}

export function updateAutomationDelivery(
  db: DatabaseType,
  options: {
    id: string
    status: AutomationDeliveryStatus
    answer?: string | null
    error?: string | null
    sessionId?: string | null
    runId?: string | null
    at: string
  },
): AutomationDeliverySummary | null {
  const sets = ['status = ?', 'updated_at = ?']
  const args: unknown[] = [options.status, options.at]
  if (options.answer !== undefined) {
    sets.push('answer = ?')
    args.push(options.answer)
  }
  if (options.error !== undefined) {
    sets.push('error = ?')
    args.push(options.error)
  }
  if (options.sessionId !== undefined) {
    sets.push('session_id = ?')
    args.push(options.sessionId)
  }
  if (options.runId !== undefined) {
    sets.push('run_id = ?')
    args.push(options.runId)
  }
  args.push(options.id)
  const result = db
    .prepare(`UPDATE automation_deliveries SET ${sets.join(', ')} WHERE id = ?`)
    .run(...args)
  if (result.changes === 0) return null
  return findAutomationDeliveryById(db, options.id)
}

// ── 待处理提问 / 审批 ────────────────────────────────────────────────

export function insertAutomationPending(
  db: DatabaseType,
  options: {
    requestId: string
    teamId: string
    teammateId: string
    deliveryId: string
    kind: AutomationPendingKind
    toolName: string
    toolUseId?: string | null
    input: Record<string, unknown>
    ownerOnly: boolean
    at: string
  },
): AutomationPendingSummary {
  db.prepare(
    `INSERT OR REPLACE INTO automation_pending(
       request_id, team_id, teammate_id, delivery_id, kind, tool_name,
       tool_use_id, input_json, owner_only, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    options.requestId,
    options.teamId,
    options.teammateId,
    options.deliveryId,
    options.kind,
    options.toolName,
    options.toolUseId ?? null,
    JSON.stringify(options.input),
    options.ownerOnly ? 1 : 0,
    options.at,
  )
  const row = db
    .prepare('SELECT * FROM automation_pending WHERE request_id = ?')
    .get(options.requestId) as PendingRow
  return rowToPending(row)
}

export function listAutomationPending(
  db: DatabaseType,
  teammateId: string,
): AutomationPendingSummary[] {
  const rows = db
    .prepare(
      `SELECT * FROM automation_pending
       WHERE teammate_id = ? AND resolved_at IS NULL
       ORDER BY created_at ASC`,
    )
    .all(teammateId) as PendingRow[]
  return rows.map(rowToPending)
}

export function findAutomationPending(
  db: DatabaseType,
  requestId: string,
): AutomationPendingSummary | null {
  const row = db
    .prepare('SELECT * FROM automation_pending WHERE request_id = ? AND resolved_at IS NULL')
    .get(requestId) as PendingRow | undefined
  return row ? rowToPending(row) : null
}

export function deleteAutomationPending(db: DatabaseType, requestId: string): void {
  db.prepare('DELETE FROM automation_pending WHERE request_id = ?').run(requestId)
}

/**
 * 应答挂起项：保留行做审计，写入 respondedBy（automation）与 resolvedAt。
 * 列表 / 查询只看未解决的项，所以脚本不会再看到它。
 */
export function resolveAutomationPending(
  db: DatabaseType,
  options: { requestId: string; respondedBy: 'automation' | 'owner' | 'system'; at: string },
): void {
  db.prepare(
    `UPDATE automation_pending
     SET responded_by = ?, resolved_at = ?
     WHERE request_id = ? AND resolved_at IS NULL`,
  ).run(options.respondedBy, options.at, options.requestId)
}

/** 回合收口 / 失败时清掉该投递下所有挂起项（引擎已不再等待）。 */
export function deleteAutomationPendingForDelivery(
  db: DatabaseType,
  deliveryId: string,
): number {
  return db
    .prepare('DELETE FROM automation_pending WHERE delivery_id = ?')
    .run(deliveryId).changes
}

/**
 * 启动对账（崩溃恢复）：上一个进程留下的 queued/running/waiting 投递没有
 * 活着的引擎会话，一律收口为 failed('interrupted') 并清掉对应挂起项。
 * 返回收口的投递条数（启动日志用）。
 */
export function recoverAutomationDeliveries(db: DatabaseType, at: string): number {
  const rows = db
    .prepare(
      `SELECT id FROM automation_deliveries
       WHERE status IN ('queued','running','waiting')`,
    )
    .all() as Array<{ id: string }>
  if (rows.length === 0) return 0

  const settle = db.prepare(
    `UPDATE automation_deliveries SET status = 'failed', error = ?, updated_at = ? WHERE id = ?`,
  )
  const clear = db.prepare('DELETE FROM automation_pending WHERE delivery_id = ?')
  const run = db.transaction(() => {
    for (const row of rows) {
      settle.run('interrupted', at, row.id)
      clear.run(row.id)
    }
  })
  run()
  return rows.length
}
