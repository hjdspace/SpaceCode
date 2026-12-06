/**
 * Workflow Trigger 规则仓储（PA-25 #154）。
 *
 * 管理事件触发规则：四源（channel_mention / run_completion /
 * external_message / file_change），每源有模式匹配字段与深度上限。
 * 同时管理幂等去重日志（workflow_trigger_log）。
 *
 * 不做：
 * - 触发逻辑（由 WorkflowTriggerDispatcher 负责）
 * - Run 创建（由 service 复用 startWorkflowRunCommand）
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import { randomUUID } from 'crypto'
import {
  TEAM_WORKFLOW_TRIGGER_DEFAULT_MAX_DEPTH,
  TEAM_WORKFLOW_TRIGGER_SOURCES,
  type WorkflowTriggerSource,
  type WorkflowTriggerSummary,
} from '@/shared/channels/team'
import { teamError } from './errors'

// ── 行类型 ──────────────────────────────────────────────────────────────────

export interface WorkflowTriggerRow {
  id: string
  workflow_id: string
  source: string
  channel_pattern: string | null
  external_source: string | null
  path_pattern: string | null
  max_depth: number
  enabled: number
  created_at: string
  updated_at: string
}

export interface WorkflowTriggerLogRow {
  id: string
  workflow_id: string
  trigger_key: string
  source: string
  source_run_id: string | null
  chain_depth: number
  run_id: string | null
  skipped: number
  skip_reason: string | null
  created_at: string
}

// ── 校验 ──────────────────────────────────────────────────────────────────

function isWorkflowTriggerSource(value: unknown): value is WorkflowTriggerSource {
  return typeof value === 'string' && (TEAM_WORKFLOW_TRIGGER_SOURCES as readonly string[]).includes(value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// ── 行转换 ──────────────────────────────────────────────────────────────────

function rowToTrigger(row: WorkflowTriggerRow): WorkflowTriggerSummary {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    source: isWorkflowTriggerSource(row.source) ? row.source : 'channel_mention',
    channelPattern: row.channel_pattern,
    externalSource: row.external_source,
    pathPattern: row.path_pattern,
    maxDepth: row.max_depth,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

// ── 读取 ──────────────────────────────────────────────────────────────────

export function findWorkflowTriggerRow(
  db: DatabaseType,
  workflowId: string,
  source: string,
): WorkflowTriggerRow | undefined {
  return db
    .prepare('SELECT * FROM workflow_triggers WHERE workflow_id = ? AND source = ?')
    .get(workflowId, source) as WorkflowTriggerRow | undefined
}

export function listWorkflowTriggerRows(
  db: DatabaseType,
  workflowId: string,
): WorkflowTriggerRow[] {
  return db
    .prepare('SELECT * FROM workflow_triggers WHERE workflow_id = ? ORDER BY source ASC')
    .all(workflowId) as WorkflowTriggerRow[]
}

export function listWorkflowTriggerSummaries(
  db: DatabaseType,
  workflowId: string,
): WorkflowTriggerSummary[] {
  return listWorkflowTriggerRows(db, workflowId).map(rowToTrigger)
}

/** 列出所有 enabled 且 source 匹配的 trigger（供 dispatcher 扫描）。 */
export function listEnabledTriggerRowsBySource(
  db: DatabaseType,
  source: string,
): WorkflowTriggerRow[] {
  return db
    .prepare('SELECT * FROM workflow_triggers WHERE source = ? AND enabled = 1')
    .all(source) as WorkflowTriggerRow[]
}

// ── 幂等日志 ────────────────────────────────────────────────────────────────

/** 检查幂等键是否已处理过。返回已有记录（skipped 或已触发）。 */
export function findTriggerLogRow(
  db: DatabaseType,
  triggerKey: string,
): WorkflowTriggerLogRow | undefined {
  return db
    .prepare('SELECT * FROM workflow_trigger_log WHERE trigger_key = ?')
    .get(triggerKey) as WorkflowTriggerLogRow | undefined
}

/** 记录一条触发日志（幂等：UNIQUE(trigger_key) 保证只写一条）。 */
export function insertTriggerLogRow(
  db: DatabaseType,
  options: {
    triggerKey: string
    workflowId: string
    source: string
    sourceRunId: string | null
    chainDepth: number
    runId: string | null
    skipped: boolean
    skipReason: string | null
    at: string
  },
): void {
  const { triggerKey, workflowId, source, sourceRunId, chainDepth, runId, skipped, skipReason, at } = options
  db.prepare(
    `INSERT OR IGNORE INTO workflow_trigger_log
     (id, workflow_id, trigger_key, source, source_run_id, chain_depth, run_id, skipped, skip_reason, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    workflowId,
    triggerKey,
    source,
    sourceRunId,
    chainDepth,
    runId,
    skipped ? 1 : 0,
    skipReason,
    at,
  )
}

/** 更新日志的 runId（Run 创建后回填）。 */
export function updateTriggerLogRunId(
  db: DatabaseType,
  triggerKey: string,
  runId: string,
): void {
  db.prepare('UPDATE workflow_trigger_log SET run_id = ? WHERE trigger_key = ?').run(runId, triggerKey)
}

/**
 * 计算从 sourceRunId 开始的触发链深度（含自身）。
 *
 * 通过追溯 workflow_trigger_log 中 source_run_id → run_id 的链条来计算。
 * 追溯方向：从 sourceRunId 出发，查找它是由哪个上游事件触发的（作为 run_id 出现在某条 log 中），
 * 然后查找那条 log 的 source_run_id，继续追溯直到没有上游。
 *
 * 返回值 = 链条中的 Run 数量（含 sourceRunId 自身）：
 * - sourceRunId 无上游触发记录 → 1（它是链条的第一个 Run）
 * - sourceRunId 由外部事件触发（source_run_id 为 null）→ 1
 * - sourceRunId 由另一个 Run 的完成事件触发 → 1 + 上游深度
 */
export function calculateChainDepth(
  db: DatabaseType,
  sourceRunId: string,
): number {
  let depth = 1 // sourceRunId 自身算 1
  let currentRunId: string | null = sourceRunId
  const visited = new Set<string>()

  while (currentRunId && !visited.has(currentRunId)) {
    visited.add(currentRunId)
    // 查找 currentRunId 作为 run_id 的日志记录（即它是由某个事件触发的）
    const logRow = db
      .prepare('SELECT * FROM workflow_trigger_log WHERE run_id = ? AND skipped = 0 ORDER BY created_at DESC LIMIT 1')
      .get(currentRunId) as WorkflowTriggerLogRow | undefined

    if (!logRow || !logRow.source_run_id) break
    depth += 1
    currentRunId = logRow.source_run_id
  }

  return depth
}

// ── 写入 ──────────────────────────────────────────────────────────────────

/**
 * 创建或更新 trigger 规则（upsert 语义）。
 * 每个 workflow 每种 source 只有一个 trigger。
 */
export function upsertWorkflowTriggerRow(
  db: DatabaseType,
  options: {
    workflowId: string
    source: WorkflowTriggerSource
    channelPattern?: string | null
    externalSource?: string | null
    pathPattern?: string | null
    maxDepth?: number
    at: string
  },
): WorkflowTriggerSummary {
  const {
    workflowId,
    source,
    channelPattern = null,
    externalSource = null,
    pathPattern = null,
    maxDepth = TEAM_WORKFLOW_TRIGGER_DEFAULT_MAX_DEPTH,
    at,
  } = options

  const existing = findWorkflowTriggerRow(db, workflowId, source)
  if (existing) {
    db.prepare(
      `UPDATE workflow_triggers
       SET channel_pattern = ?, external_source = ?, path_pattern = ?, max_depth = ?, enabled = 1, updated_at = ?
       WHERE id = ?`,
    ).run(channelPattern, externalSource, pathPattern, maxDepth, at, existing.id)
  } else {
    const id = randomUUID()
    db.prepare(
      `INSERT INTO workflow_triggers
       (id, workflow_id, source, channel_pattern, external_source, path_pattern, max_depth, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(id, workflowId, source, channelPattern, externalSource, pathPattern, maxDepth, at, at)
  }

  const row = findWorkflowTriggerRow(db, workflowId, source)
  if (!row) throw new Error('workflow trigger projection could not be read after upsert')
  return rowToTrigger(row)
}

/** 删除 trigger 规则。不存在时静默返回（幂等）。 */
export function deleteWorkflowTriggerRow(
  db: DatabaseType,
  workflowId: string,
  source: string,
): boolean {
  const result = db
    .prepare('DELETE FROM workflow_triggers WHERE workflow_id = ? AND source = ?')
    .run(workflowId, source)
  return Number(result.changes) > 0
}

/** 启停 trigger 规则。 */
export function setWorkflowTriggerEnabledRow(
  db: DatabaseType,
  options: {
    workflowId: string
    source: string
    enabled: boolean
    at: string
  },
): WorkflowTriggerSummary {
  const { workflowId, source, enabled, at } = options
  const existing = findWorkflowTriggerRow(db, workflowId, source)
  if (!existing) throw teamError('workflowTriggerNotFound', { workflowId, source })

  db.prepare(
    'UPDATE workflow_triggers SET enabled = ?, updated_at = ? WHERE id = ?',
  ).run(enabled ? 1 : 0, at, existing.id)

  const row = findWorkflowTriggerRow(db, workflowId, source)
  if (!row) throw new Error('workflow trigger projection could not be read after setState')
  return rowToTrigger(row)
}

// ── 规范化 ──────────────────────────────────────────────────────────────────

export interface NormalizedWorkflowTrigger {
  source: WorkflowTriggerSource
  channelPattern: string | null
  externalSource: string | null
  pathPattern: string | null
  maxDepth: number
}

/** 校验并归一化 trigger 规则草案。 */
export function normalizeWorkflowTriggerDraft(draft: unknown): NormalizedWorkflowTrigger {
  if (!isRecord(draft)) throw teamError('invalidWorkflowTrigger')

  const source = draft.source
  if (!isWorkflowTriggerSource(source)) throw teamError('invalidWorkflowTrigger')

  const channelPattern =
    typeof draft.channelPattern === 'string' && draft.channelPattern.trim()
      ? draft.channelPattern.trim()
      : null
  const externalSource =
    typeof draft.externalSource === 'string' && draft.externalSource.trim()
      ? draft.externalSource.trim()
      : null
  const pathPattern =
    typeof draft.pathPattern === 'string' && draft.pathPattern.trim()
      ? draft.pathPattern.trim()
      : null

  // 按源校验必填字段
  if (source === 'channel_mention' && !channelPattern) throw teamError('invalidWorkflowTrigger')
  if (source === 'external_message' && !externalSource) throw teamError('invalidWorkflowTrigger')
  if (source === 'file_change' && !pathPattern) throw teamError('invalidWorkflowTrigger')

  const maxDepth =
    typeof draft.maxDepth === 'number' && draft.maxDepth > 0 && draft.maxDepth <= 20
      ? Math.floor(draft.maxDepth)
      : TEAM_WORKFLOW_TRIGGER_DEFAULT_MAX_DEPTH

  return { source, channelPattern, externalSource, pathPattern, maxDepth }
}
