/**
 * Workflow Run 仓储（PA-22 #151）。
 *
 * 管理 Workflow Run 的持久化：创建 Run（含定义快照与步骤）、读取、更新状态、
 * 更新步骤产出。Run 与 Ticket 关联（一次 Run = 一张 Ticket），每个 Step
 * 关联一个 Assignment。snapshot 在启动时写入，运行中编辑定义不影响在跑的 Run。
 *
 * 与编排图完全隔离：本模块只读写 workflow_runs / workflow_run_steps 表。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import { randomUUID } from 'crypto'
import {
  TEAM_WORKFLOW_ID_MAX_LENGTH,
  TEAM_WORKFLOW_RUN_STATES,
  TEAM_WORKFLOW_RUN_STEP_STATES,
  TEAM_WORKFLOW_RUN_TRIGGERS,
  type WorkflowRunState,
  type WorkflowRunStepState,
  type WorkflowRunStepSummary,
  type WorkflowRunSummary,
  type WorkflowRunTrigger,
  type WorkflowStepKind,
  type WorkflowGraphNode,
} from '@/shared/channels/team'
import { teamError } from './errors'
import type { NormalizedWorkflowStep } from './workflows'
import { createWorkflowRunNodeRows, listWorkflowRunNodeRows } from './workflowRunNodes'

// ── 行类型 ──────────────────────────────────────────────────────────────────

export interface WorkflowRunRow {
  id: string
  team_id: string
  workflow_id: string
  snapshot_json: string
  ticket_id: string | null
  state: string
  current_step: number
  started_at: string
  ended_at: string | null
  fail_reason: string | null
  trigger: string
  trigger_ref: string | null
  created_at: string
  updated_at: string
}

export interface WorkflowRunStepRow {
  id: string
  run_id: string
  position: number
  kind: string
  teammate_id: string | null
  model_override: string | null
  provider_override: string | null
  instruction: string
  state: string
  output_summary: string | null
  output_ref: string | null
  assignment_id: string | null
  approval_response: string | null
  started_at: string | null
  ended_at: string | null
  fail_reason: string | null
  created_at: string
  updated_at: string
}

// ── 校验 ──────────────────────────────────────────────────────────────────

function isWorkflowRunId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= TEAM_WORKFLOW_ID_MAX_LENGTH
}

function isWorkflowRunState(value: string): value is WorkflowRunState {
  return (TEAM_WORKFLOW_RUN_STATES as readonly string[]).includes(value)
}

function isWorkflowRunStepState(value: string): value is WorkflowRunStepState {
  return (TEAM_WORKFLOW_RUN_STEP_STATES as readonly string[]).includes(value)
}

function isWorkflowStepKind(value: string): value is WorkflowStepKind {
  return value === 'teammate' || value === 'approval'
}

function isWorkflowRunTrigger(value: string): value is WorkflowRunTrigger {
  return (TEAM_WORKFLOW_RUN_TRIGGERS as readonly string[]).includes(value)
}

// ── 行转换 ──────────────────────────────────────────────────────────────────

function rowToStep(row: WorkflowRunStepRow): WorkflowRunStepSummary {
  return {
    id: row.id,
    runId: row.run_id,
    position: row.position,
    kind: isWorkflowStepKind(row.kind) ? row.kind : 'teammate',
    teammateId: row.teammate_id,
    modelOverride: row.model_override,
    providerOverride: row.provider_override,
    instruction: row.instruction,
    state: isWorkflowRunStepState(row.state) ? row.state : 'pending',
    outputSummary: row.output_summary,
    outputRef: row.output_ref,
    assignmentId: row.assignment_id,
    approvalResponse: row.approval_response,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    failReason: row.fail_reason,
  }
}

function rowToRun(
  row: WorkflowRunRow,
  steps: WorkflowRunStepSummary[],
  graphNodes: WorkflowRunSummary['graphNodes'],
): WorkflowRunSummary {
  return {
    id: row.id,
    teamId: row.team_id,
    workflowId: row.workflow_id,
    snapshotJson: row.snapshot_json,
    ticketId: row.ticket_id,
    state: isWorkflowRunState(row.state) ? row.state : 'pending',
    currentStep: row.current_step,
    steps,
    graphNodes,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    failReason: row.fail_reason,
    trigger: isWorkflowRunTrigger(row.trigger) ? row.trigger : 'manual',
    triggerRef: row.trigger_ref,
  }
}

// ── 读取 ──────────────────────────────────────────────────────────────────

function readStepRows(db: DatabaseType, runId: string): WorkflowRunStepRow[] {
  return db
    .prepare('SELECT * FROM workflow_run_steps WHERE run_id = ? ORDER BY position ASC')
    .all(runId) as WorkflowRunStepRow[]
}

function readStepSummaries(db: DatabaseType, runId: string): WorkflowRunStepSummary[] {
  return readStepRows(db, runId).map(rowToStep)
}

function findRunRow(db: DatabaseType, runId: string): WorkflowRunRow | undefined {
  return db
    .prepare('SELECT * FROM workflow_runs WHERE id = ?')
    .get(runId) as WorkflowRunRow | undefined
}

// ── 公共 API ──────────────────────────────────────────────────────────────────

/**
 * 创建一个 Workflow Run（含步骤）。
 * snapshotJson 冻结启动时的定义；steps 从定义复制为 Run 级别步骤。
 */
export function createWorkflowRunRow(
  db: DatabaseType,
  options: {
    id: string
    teamId: string
    workflowId: string
    snapshotJson: string
    steps: NormalizedWorkflowStep[]
    at: string
    /** 触发来源；缺省 manual（手动启动）。 */
    trigger?: WorkflowRunTrigger
    /** 触发来源补充标识（webhook 投递 ID 等）。 */
    triggerRef?: string | null
  },
): WorkflowRunSummary {
  const { id, teamId, workflowId, snapshotJson, steps, at } = options
  const trigger = options.trigger ?? 'manual'

  db.prepare(
    `INSERT INTO workflow_runs (id, team_id, workflow_id, snapshot_json, ticket_id, state, current_step, started_at, ended_at, fail_reason, trigger, trigger_ref, created_at, updated_at)
     VALUES (?, ?, ?, ?, NULL, 'pending', 0, ?, NULL, NULL, ?, ?, ?, ?)`,
  ).run(id, teamId, workflowId, snapshotJson, at, trigger, options.triggerRef ?? null, at, at)

  const insertStep = db.prepare(
    `INSERT INTO workflow_run_steps (id, run_id, position, kind, teammate_id, model_override, provider_override, instruction, state, output_summary, output_ref, assignment_id, approval_response, started_at, ended_at, fail_reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
  )
  steps.forEach((step, position) => {
    insertStep.run(
      randomUUID(),
      id,
      position,
      step.kind,
      step.teammateId,
      step.modelOverride,
      step.providerOverride,
      step.instruction,
      at,
      at,
    )
  })

  let graphNodes: WorkflowGraphNode[] = []
  try {
    const snapshot = JSON.parse(snapshotJson) as { graph?: { nodes?: WorkflowGraphNode[] } }
    if (Array.isArray(snapshot.graph?.nodes)) graphNodes = snapshot.graph.nodes
  } catch {
    graphNodes = []
  }
  if (graphNodes.length) createWorkflowRunNodeRows(db, id, graphNodes, at)

  const result = getWorkflowRunRow(db, id)
  if (!result) throw new Error('workflow run projection could not be read after create')
  return result
}

/**
 * 读取单个 Run 详情；不存在返回 null。
 */
export function getWorkflowRunRow(db: DatabaseType, runId: string): WorkflowRunSummary | null {
  const row = findRunRow(db, runId)
  if (!row) return null
  return rowToRun(row, readStepSummaries(db, runId), listWorkflowRunNodeRows(db, runId))
}

/**
 * 列出 Run；可按 workflowId 过滤，按 created_at 降序。
 */
export function listWorkflowRunRows(
  db: DatabaseType,
  teamId: string,
  workflowId?: string,
): WorkflowRunSummary[] {
  const rows = workflowId
    ? db
        .prepare('SELECT * FROM workflow_runs WHERE team_id = ? AND workflow_id = ? ORDER BY created_at DESC, id ASC')
        .all(teamId, workflowId) as WorkflowRunRow[]
    : db
        .prepare('SELECT * FROM workflow_runs WHERE team_id = ? ORDER BY created_at DESC, id ASC')
        .all(teamId) as WorkflowRunRow[]
  return rows.map((row) => rowToRun(row, readStepSummaries(db, row.id), listWorkflowRunNodeRows(db, row.id)))
}

/**
 * 更新 Run 状态。可同时更新 currentStep、ticketId、endedAt、failReason。
 */
export function updateWorkflowRunStateRow(
  db: DatabaseType,
  options: {
    runId: string
    state: WorkflowRunState
    currentStep?: number
    ticketId?: string
    endedAt?: string | null
    failReason?: string | null
    at: string
  },
): WorkflowRunSummary {
  const { runId, state, currentStep, ticketId, endedAt, failReason, at } = options
  const row = findRunRow(db, runId)
  if (!row) throw teamError('workflowRunNotFound', { runId })

  const sets: string[] = ['state = ?', 'updated_at = ?']
  const params: (string | number | null)[] = [state, at]

  if (currentStep !== undefined) {
    sets.push('current_step = ?')
    params.push(currentStep)
  }
  if (ticketId !== undefined) {
    sets.push('ticket_id = ?')
    params.push(ticketId)
  }
  if (endedAt !== undefined) {
    sets.push('ended_at = ?')
    params.push(endedAt)
  }
  if (failReason !== undefined) {
    sets.push('fail_reason = ?')
    params.push(failReason ?? null)
  }

  params.push(runId)
  db.prepare(`UPDATE workflow_runs SET ${sets.join(', ')} WHERE id = ?`).run(...params)

  const result = getWorkflowRunRow(db, runId)
  if (!result) throw new Error('workflow run projection could not be read after update')
  return result
}

/**
 * 更新单个步骤的状态与产出字段。
 */
export function updateWorkflowRunStepRow(
  db: DatabaseType,
  options: {
    stepId: string
    state?: WorkflowRunStepState
    outputSummary?: string | null
    outputRef?: string | null
    assignmentId?: string | null
    approvalResponse?: string | null
    startedAt?: string | null
    endedAt?: string | null
    failReason?: string | null
    at: string
  },
): WorkflowRunStepSummary {
  const { stepId } = options
  const row = db
    .prepare('SELECT * FROM workflow_run_steps WHERE id = ?')
    .get(stepId) as WorkflowRunStepRow | undefined
  if (!row) throw teamError('workflowRunNotFound', { runId: stepId })

  const sets: string[] = ['updated_at = ?']
  const params: (string | number | null)[] = [options.at]

  if (options.state !== undefined) {
    sets.push('state = ?')
    params.push(options.state)
  }
  if (options.outputSummary !== undefined) {
    sets.push('output_summary = ?')
    params.push(options.outputSummary ?? null)
  }
  if (options.outputRef !== undefined) {
    sets.push('output_ref = ?')
    params.push(options.outputRef ?? null)
  }
  if (options.assignmentId !== undefined) {
    sets.push('assignment_id = ?')
    params.push(options.assignmentId ?? null)
  }
  if (options.approvalResponse !== undefined) {
    sets.push('approval_response = ?')
    params.push(options.approvalResponse ?? null)
  }
  if (options.startedAt !== undefined) {
    sets.push('started_at = ?')
    params.push(options.startedAt ?? null)
  }
  if (options.endedAt !== undefined) {
    sets.push('ended_at = ?')
    params.push(options.endedAt ?? null)
  }
  if (options.failReason !== undefined) {
    sets.push('fail_reason = ?')
    params.push(options.failReason ?? null)
  }

  params.push(stepId)
  db.prepare(`UPDATE workflow_run_steps SET ${sets.join(', ')} WHERE id = ?`).run(...params)

  const updated = db
    .prepare('SELECT * FROM workflow_run_steps WHERE id = ?')
    .get(stepId) as WorkflowRunStepRow
  return rowToStep(updated)
}

/**
 * 校验 runId 形态。
 */
export function isWorkflowRunIdValue(value: unknown): value is string {
  return isWorkflowRunId(value)
}
