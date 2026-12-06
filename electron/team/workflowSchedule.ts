/**
 * Workflow Schedule 仓储（PA-24 #153）。
 *
 * 管理 Workflow 的定时触发配置：cron 表达式、时区、错过策略。
 * 每个 workflow 最多一个 schedule（UNIQUE(workflow_id) 约束）。
 *
 * 不做：
 * - 触发逻辑（由 WorkflowScheduler 负责）
 * - Run 创建（由 service 复用 startWorkflowRunCommand）
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import { randomUUID } from 'crypto'
import { isValidCron } from '../cron/cronParser'
import { teamError } from './errors'

// ── 类型 ──────────────────────────────────────────────────────────────────

export interface WorkflowScheduleRow {
  id: string
  workflow_id: string
  cron: string
  timezone: string
  missed_policy: string
  enabled: number
  last_fired_at: string | null
  last_trigger: string | null
  missed_count: number
  missed_until: string | null
  created_at: string
  updated_at: string
}

// ── 校验 ──────────────────────────────────────────────────────────────────

const MISSED_POLICIES = ['skip', 'run-once'] as const
export type WorkflowMissedPolicy = (typeof MISSED_POLICIES)[number]

export const TEAM_WORKFLOW_MISSED_POLICIES = MISSED_POLICIES

function isMissedPolicy(value: unknown): value is WorkflowMissedPolicy {
  return typeof value === 'string' && (MISSED_POLICIES as readonly string[]).includes(value)
}

/** 校验 IANA 时区格式：至少包含一个 '/' */
function isValidTimezone(value: unknown): value is string {
  if (typeof value !== 'string') return false
  if (value.trim().length === 0 || value.length > 64) return false
  // UTC 是合法的特殊值
  if (value === 'UTC') return true
  // IANA 时区格式：Area/Location[/Location...]
  return /^[A-Za-z_]+\/[A-Za-z_]+(\/[A-Za-z_]+)*$/.test(value)
}

export interface NormalizedWorkflowSchedule {
  cron: string
  timezone: string
  missedPolicy: WorkflowMissedPolicy
}

export function normalizeWorkflowScheduleDraft(draft: unknown): NormalizedWorkflowSchedule {
  if (typeof draft !== 'object' || draft === null || Array.isArray(draft)) {
    throw teamError('invalidWorkflowSchedule')
  }
  const record = draft as Record<string, unknown>

  const cron = record.cron
  if (typeof cron !== 'string' || !isValidCron(cron)) {
    throw teamError('invalidWorkflowSchedule')
  }

  const timezone = record.timezone ?? 'UTC'
  if (!isValidTimezone(timezone)) {
    throw teamError('invalidWorkflowSchedule')
  }

  const missedPolicy = record.missedPolicy ?? 'skip'
  if (!isMissedPolicy(missedPolicy)) {
    throw teamError('invalidWorkflowSchedule')
  }

  return { cron, timezone, missedPolicy }
}

// ── 行转换 ──────────────────────────────────────────────────────────────────

// ── 读取 ──────────────────────────────────────────────────────────────────

export function findWorkflowScheduleRow(
  db: DatabaseType,
  workflowId: string,
): WorkflowScheduleRow | undefined {
  return db
    .prepare('SELECT * FROM workflow_schedules WHERE workflow_id = ?')
    .get(workflowId) as WorkflowScheduleRow | undefined
}

export function listWorkflowScheduleRows(
  db: DatabaseType,
  workflowId: string,
): WorkflowScheduleRow[] {
  return db
    .prepare('SELECT * FROM workflow_schedules WHERE workflow_id = ?')
    .all(workflowId) as WorkflowScheduleRow[]
}

/** 列出所有 enabled=1 的 schedule（供调度器扫描） */
export function listEnabledScheduleRows(db: DatabaseType): WorkflowScheduleRow[] {
  return db
    .prepare('SELECT * FROM workflow_schedules WHERE enabled = 1')
    .all() as WorkflowScheduleRow[]
}

// ── 写入 ──────────────────────────────────────────────────────────────────

/**
 * 创建或更新 schedule（upsert 语义）。
 * 每个 workflow 只有一个 schedule。
 */
export function upsertWorkflowScheduleRow(
  db: DatabaseType,
  options: {
    workflowId: string
    cron: string
    timezone: string
    missedPolicy: WorkflowMissedPolicy
    at: string
  },
): WorkflowScheduleRow {
  const { workflowId, cron, timezone, missedPolicy, at } = options

  const existing = findWorkflowScheduleRow(db, workflowId)
  if (existing) {
    db.prepare(
      `UPDATE workflow_schedules
       SET cron = ?, timezone = ?, missed_policy = ?, enabled = 1, updated_at = ?
       WHERE id = ?`,
    ).run(cron, timezone, missedPolicy, at, existing.id)
  } else {
    const id = randomUUID()
    db.prepare(
      `INSERT INTO workflow_schedules (id, workflow_id, cron, timezone, missed_policy, enabled, last_fired_at, last_trigger, missed_count, missed_until, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, NULL, NULL, 0, NULL, ?, ?)`,
    ).run(id, workflowId, cron, timezone, missedPolicy, at, at)
  }

  const result = findWorkflowScheduleRow(db, workflowId)
  if (!result) throw new Error('workflow schedule projection could not be read after upsert')
  return result
}

/** 删除 schedule。不存在时静默返回（幂等）。 */
export function deleteWorkflowScheduleRow(db: DatabaseType, workflowId: string): boolean {
  const result = db.prepare('DELETE FROM workflow_schedules WHERE workflow_id = ?').run(workflowId)
  return Number(result.changes) > 0
}

/** 启停 schedule。 */
export function setWorkflowScheduleEnabledRow(
  db: DatabaseType,
  options: {
    workflowId: string
    enabled: boolean
    at: string
  },
): WorkflowScheduleRow {
  const { workflowId, enabled, at } = options
  const existing = findWorkflowScheduleRow(db, workflowId)
  if (!existing) throw teamError('workflowScheduleNotFound', { workflowId })

  db.prepare(
    'UPDATE workflow_schedules SET enabled = ?, updated_at = ? WHERE id = ?',
  ).run(enabled ? 1 : 0, at, existing.id)

  const result = findWorkflowScheduleRow(db, workflowId)
  if (!result) throw new Error('workflow schedule projection could not be read after setState')
  return result
}

/**
 * 更新调度器的触发记录（lastFiredAt、lastTrigger、missedCount、missedUntil）。
 * 供 WorkflowScheduler 在 tick 后调用。
 */
export function updateScheduleFiredRow(
  db: DatabaseType,
  options: {
    scheduleId: string
    lastFiredAt: string
    lastTrigger: string
    missedCount?: number
    missedUntil?: string | null
    at: string
  },
): void {
  const { scheduleId, lastFiredAt, lastTrigger, missedCount, missedUntil, at } = options
  const sets: string[] = ['last_fired_at = ?', 'last_trigger = ?', 'updated_at = ?']
  const params: (string | number | null)[] = [lastFiredAt, lastTrigger, at]

  if (missedCount !== undefined) {
    sets.push('missed_count = ?')
    params.push(missedCount)
  }
  if (missedUntil !== undefined) {
    sets.push('missed_until = ?')
    params.push(missedUntil ?? null)
  }

  params.push(scheduleId)
  db.prepare(`UPDATE workflow_schedules SET ${sets.join(', ')} WHERE id = ?`).run(...params)
}

// ── 校验导出 ──────────────────────────────────────────────────────────────────

export function isWorkflowScheduleEnabled(value: unknown): value is boolean {
  return typeof value === 'boolean'
}

export function normalizeWorkflowMissedPolicy(value: unknown): WorkflowMissedPolicy {
  if (!isMissedPolicy(value)) throw teamError('invalidWorkflowSchedule')
  return value
}
