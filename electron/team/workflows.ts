/**
 * Workflow 定义与步骤 CRUD（PA-21 #150）。
 *
 * 线性步骤：teammate 步骤（可覆盖 model/provider）或 approval 步骤。
 * 参考 OpenBot `workflow-store.ts` 的 create/detail/list/rename/remove/setPaused
 * 与 `routine-store.ts` 的字段校验模式，适配 SpaceCode 的 team schema 前进迁移。
 *
 * 与现有 Orchestration Graph 数据完全隔离：本模块只读写 workflows/workflow_steps 表，
 * 不引用编排图的任何表或类型。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import { randomUUID } from 'crypto'
import {
  TEAM_WORKFLOW_ID_MAX_LENGTH,
  TEAM_WORKFLOW_INSTRUCTION_MAX_LENGTH,
  TEAM_WORKFLOW_MAX_STEPS,
  TEAM_WORKFLOW_NAME_MAX_LENGTH,
  TEAM_WORKFLOW_STATES,
  TEAM_WORKFLOW_STEP_KINDS,
  type WorkflowStepKind,
  type WorkflowStepSummary,
  type WorkflowSummary,
  type WorkflowState,
  type WorkflowGraph,
} from '@/shared/channels/team'
import { graphFromLegacySteps, legacyStepsFromGraph, normalizeWorkflowGraph, parseWorkflowGraph } from './workflowGraph'
export { normalizeWorkflowGraph } from './workflowGraph'
import { isTeammateId } from './teammates'
import { teamError } from './errors'

// ── 类型 ──────────────────────────────────────────────────────────────────

export interface WorkflowRow {
  id: string
  team_id: string
  name: string
  state: string
  graph_json: string
  created_at: string
  updated_at: string
}

export interface WorkflowStepRow {
  id: string
  workflow_id: string
  position: number
  kind: string
  teammate_id: string | null
  model_override: string | null
  provider_override: string | null
  instruction: string
  created_at: string
  updated_at: string
}

// ── 校验 ──────────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isWorkflowStepKind(value: unknown): value is WorkflowStepKind {
  return typeof value === 'string' && (TEAM_WORKFLOW_STEP_KINDS as readonly string[]).includes(value)
}

function isWorkflowState(value: unknown): value is WorkflowState {
  return typeof value === 'string' && (TEAM_WORKFLOW_STATES as readonly string[]).includes(value)
}

function isWorkflowId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= TEAM_WORKFLOW_ID_MAX_LENGTH
}

function validateWorkflowName(value: unknown): string {
  if (typeof value !== 'string') throw teamError('invalidWorkflowName')
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > TEAM_WORKFLOW_NAME_MAX_LENGTH) {
    throw teamError('invalidWorkflowName')
  }
  return trimmed
}

function validateInstruction(value: unknown): string {
  if (typeof value !== 'string') throw teamError('invalidWorkflowStep')
  if (value.length > TEAM_WORKFLOW_INSTRUCTION_MAX_LENGTH) throw teamError('invalidWorkflowStep')
  return value
}

const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/[\],=-]*$/

function validateModelOverride(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw teamError('invalidWorkflowStep')
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 160) throw teamError('invalidWorkflowStep')
  if (!MODEL_PATTERN.test(trimmed)) throw teamError('invalidWorkflowStep')
  return trimmed
}

function validateProviderOverride(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw teamError('invalidWorkflowStep')
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 40) throw teamError('invalidWorkflowStep')
  if (!PROVIDER_PATTERN.test(trimmed)) throw teamError('invalidWorkflowStep')
  return trimmed
}

/**
 * 校验并归一化一份步骤草案列表。
 * - teammate 步骤必须带有效的 teammateId
 * - approval 步骤的 teammateId 忽略
 * - 指令长度校验
 * - 步骤数上限校验
 */
export function normalizeWorkflowSteps(drafts: unknown): NormalizedWorkflowStep[] {
  if (!Array.isArray(drafts)) throw teamError('invalidWorkflowStep')
  if (drafts.length === 0) throw teamError('invalidWorkflowStep')
  if (drafts.length > TEAM_WORKFLOW_MAX_STEPS) {
    throw teamError('workflowStepLimitReached', { limit: TEAM_WORKFLOW_MAX_STEPS })
  }

  return drafts.map((draft) => {
    if (!isRecord(draft)) throw teamError('invalidWorkflowStep')
    if (!isWorkflowStepKind(draft.kind)) throw teamError('invalidWorkflowStep')

    const instruction = validateInstruction(draft.instruction)
    const modelOverride = validateModelOverride(draft.modelOverride)
    const providerOverride = validateProviderOverride(draft.providerOverride)

    let teammateId: string | null = null
    if (draft.kind === 'teammate') {
      if (!isTeammateId(draft.teammateId)) throw teamError('invalidWorkflowStep')
      teammateId = draft.teammateId
    }

    return {
      kind: draft.kind,
      teammateId,
      modelOverride,
      providerOverride,
      instruction,
    }
  })
}

export interface NormalizedWorkflowStep {
  kind: WorkflowStepKind
  teammateId: string | null
  modelOverride: string | null
  providerOverride: string | null
  instruction: string
}

export interface WorkflowRunSnapshot {
  /** 冻结后的定义 JSON，落 workflow_runs.snapshot_json。 */
  snapshotJson: string
  /** 从快照恢复出的 Run 步骤。 */
  steps: NormalizedWorkflowStep[]
  /** 是否含 teammate 步骤；只有 approval 的 workflow 无法接收 payload / 事件。 */
  hasTeammateStep: boolean
  graphRuntime: boolean
}

/**
 * 冻结 workflow 定义为 Run 快照（#169 收敛了 service / scheduler / dispatcher /
 * webhook 四处逐字重复的构造）。`appendInstruction` 拼到第一个 teammate 步骤，
 * 用于脚本 payload 与 webhook 事件区块。
 */
export function buildWorkflowRunSnapshot(
  workflow: WorkflowSummary,
  options: { appendInstruction?: string; inputData?: string } = {},
): WorkflowRunSnapshot {
  const snapshotSteps = workflow.steps.map((step) => ({
    position: step.position,
    kind: step.kind,
    teammateId: step.teammateId,
    modelOverride: step.modelOverride,
    providerOverride: step.providerOverride,
    instruction: step.instruction,
  }))
  const firstTeammateStep = snapshotSteps.find((step) => step.kind === 'teammate')
  if (options.appendInstruction && firstTeammateStep) {
    firstTeammateStep.instruction = `${firstTeammateStep.instruction}\n\n${options.appendInstruction}`
  }
  const snapshotGraph = JSON.parse(JSON.stringify(workflow.graph)) as WorkflowGraph
  const legacyGraph = graphFromLegacySteps(workflow.steps.map((step) => ({
    kind: step.kind,
    teammateId: step.teammateId,
    modelOverride: step.modelOverride,
    providerOverride: step.providerOverride,
    instruction: step.instruction,
  })))
  const graphRuntime = JSON.stringify(snapshotGraph) !== JSON.stringify(legacyGraph)
  if (options.appendInstruction && firstTeammateStep) {
    const firstAgent = snapshotGraph.nodes.find((node) => node.kind === 'agent')
    if (firstAgent) firstAgent.fields.task = firstTeammateStep.instruction
  }
  const snapshotJson = JSON.stringify({
    id: workflow.id,
    name: workflow.name,
    steps: snapshotSteps,
    graph: snapshotGraph,
    graphRuntime,
    ...(options.inputData ? { workflowInput: options.inputData } : {}),
  })
  const snapshot = JSON.parse(snapshotJson) as { steps: unknown[] }
  return {
    snapshotJson,
    steps: snapshot.steps.length === 0 ? [] : normalizeWorkflowSteps(snapshot.steps),
    hasTeammateStep: Boolean(firstTeammateStep),
    graphRuntime,
  }
}

// ── 行转换 ──────────────────────────────────────────────────────────────────

function isWorkflowRowState(value: string): value is WorkflowState {
  return (TEAM_WORKFLOW_STATES as readonly string[]).includes(value)
}

function isWorkflowRowStepKind(value: string): value is WorkflowStepKind {
  return (TEAM_WORKFLOW_STEP_KINDS as readonly string[]).includes(value)
}

function rowToStep(row: WorkflowStepRow): WorkflowStepSummary {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    position: row.position,
    kind: isWorkflowRowStepKind(row.kind) ? row.kind : 'teammate',
    teammateId: row.teammate_id,
    modelOverride: row.model_override,
    providerOverride: row.provider_override,
    instruction: row.instruction,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToWorkflow(row: WorkflowRow, steps: WorkflowStepSummary[]): WorkflowSummary {
  const legacySteps: NormalizedWorkflowStep[] = steps.map((step) => ({
    kind: step.kind,
    teammateId: step.teammateId,
    modelOverride: step.modelOverride,
    providerOverride: step.providerOverride,
    instruction: step.instruction,
  }))
  return {
    id: row.id,
    teamId: row.team_id,
    name: row.name,
    state: isWorkflowRowState(row.state) ? row.state : 'active',
    steps,
    graph: parseWorkflowGraph(row.graph_json, legacySteps),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

// ── 仓储 ──────────────────────────────────────────────────────────────────

/**
 * 读取单个 workflow 的步骤行，按 position 排序。
 */
function readStepRows(db: DatabaseType, workflowId: string): WorkflowStepRow[] {
  return db
    .prepare('SELECT * FROM workflow_steps WHERE workflow_id = ? ORDER BY position ASC')
    .all(workflowId) as WorkflowStepRow[]
}

function readStepSummaries(db: DatabaseType, workflowId: string): WorkflowStepSummary[] {
  return readStepRows(db, workflowId).map(rowToStep)
}

/**
 * 查找 workflow 行；不存在返回 undefined。
 */
function findWorkflowRow(db: DatabaseType, workflowId: string): WorkflowRow | undefined {
  return db
    .prepare('SELECT * FROM workflows WHERE id = ?')
    .get(workflowId) as WorkflowRow | undefined
}

/**
 * 写入步骤行：先删旧、再批量插入新。position 从 0 起连续。
 */
function writeSteps(
  db: DatabaseType,
  workflowId: string,
  steps: NormalizedWorkflowStep[],
  at: string,
  newId: () => string,
): void {
  db.prepare('DELETE FROM workflow_steps WHERE workflow_id = ?').run(workflowId)
  const insert = db.prepare(
    `INSERT INTO workflow_steps (id, workflow_id, position, kind, teammate_id, model_override, provider_override, instruction, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  steps.forEach((step, position) => {
    insert.run(
      newId(),
      workflowId,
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
}

// ── 公共 API ──────────────────────────────────────────────────────────────────

/**
 * 列出团队下的所有 workflow（含步骤）。
 */
export function listWorkflowRows(db: DatabaseType, teamId: string): WorkflowSummary[] {
  const rows = db
    .prepare('SELECT * FROM workflows WHERE team_id = ? ORDER BY updated_at DESC, id ASC')
    .all(teamId) as WorkflowRow[]
  return rows.map((row) => rowToWorkflow(row, readStepSummaries(db, row.id)))
}

/**
 * 读取单个 workflow 详情；不存在返回 null。
 */
export function getWorkflowRow(db: DatabaseType, workflowId: string): WorkflowSummary | null {
  const row = findWorkflowRow(db, workflowId)
  if (!row) return null
  return rowToWorkflow(row, readStepSummaries(db, workflowId))
}

/**
 * 创建 workflow（含步骤）。
 * 校验：名称非空、步骤列表非空且每步合法。
 */
export function createWorkflowRow(
  db: DatabaseType,
  options: {
    id: string
    teamId: string
    name: string
    steps: NormalizedWorkflowStep[]
    graph?: WorkflowGraph
    at: string
  },
): WorkflowSummary {
  const { id, teamId, name, at } = options
  const graph = options.graph ? normalizeWorkflowGraph(options.graph) : graphFromLegacySteps(options.steps)
  const steps = options.graph ? legacyStepsFromGraph(graph) : options.steps
  const trimmedName = validateWorkflowName(name)

  db.prepare(
    'INSERT INTO workflows (id, team_id, name, state, graph_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  ).run(id, teamId, trimmedName, 'active', JSON.stringify(graph), at, at)
  writeSteps(db, id, steps, at, () => randomUUID())

  const result = getWorkflowRow(db, id)
  if (!result) throw new Error('workflow projection could not be read after create')
  return result
}

/**
 * 更新 workflow（名称和/或步骤）。
 * 整体替换步骤：position 重新分配。
 */
export function updateWorkflowRow(
  db: DatabaseType,
  options: {
    workflowId: string
    name?: string
    steps?: NormalizedWorkflowStep[]
    graph?: WorkflowGraph
    at: string
  },
): WorkflowSummary {
  const { workflowId, name, at } = options
  let steps = options.steps
  let graph = options.graph ? normalizeWorkflowGraph(options.graph) : undefined
  if (graph) steps = legacyStepsFromGraph(graph)
  else if (steps) graph = graphFromLegacySteps(steps)
  const row = findWorkflowRow(db, workflowId)
  if (!row) throw teamError('workflowNotFound', { workflowId })

  if (name !== undefined) {
    const trimmedName = validateWorkflowName(name)
    db.prepare('UPDATE workflows SET name = ?, updated_at = ? WHERE id = ?').run(
      trimmedName,
      at,
      workflowId,
    )
  }

  if (steps !== undefined) {
    writeSteps(db, workflowId, steps, at, () => randomUUID())
  }
  if (graph !== undefined) {
    db.prepare('UPDATE workflows SET graph_json = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(graph), at, workflowId)
  }

  // 仅当 name 或 steps 有变动时才更新 updated_at
  if (name !== undefined || steps !== undefined || graph !== undefined) {
    db.prepare('UPDATE workflows SET updated_at = ? WHERE id = ?').run(at, workflowId)
  }

  const result = getWorkflowRow(db, workflowId)
  if (!result) throw new Error('workflow projection could not be read after update')
  return result
}

/**
 * 启停 workflow。
 */
export function setWorkflowStateRow(
  db: DatabaseType,
  options: {
    workflowId: string
    state: WorkflowState
    at: string
  },
): WorkflowSummary {
  const { workflowId, state, at } = options
  const row = findWorkflowRow(db, workflowId)
  if (!row) throw teamError('workflowNotFound', { workflowId })

  db.prepare('UPDATE workflows SET state = ?, updated_at = ? WHERE id = ?').run(
    state,
    at,
    workflowId,
  )

  const result = getWorkflowRow(db, workflowId)
  if (!result) throw new Error('workflow projection could not be read after setState')
  return result
}

/**
 * 删除 workflow（级联删除步骤）。
 */
export function deleteWorkflowRow(db: DatabaseType, workflowId: string): boolean {
  const row = findWorkflowRow(db, workflowId)
  if (!row) throw teamError('workflowNotFound', { workflowId })

  // ON DELETE CASCADE 会自动清理 workflow_steps
  const result = db.prepare('DELETE FROM workflows WHERE id = ?').run(workflowId)
  return Number(result.changes) > 0
}

/**
 * 校验 workflowId 形态。
 */
export function isWorkflowIdValue(value: unknown): value is string {
  return isWorkflowId(value)
}

/**
 * 校验并归一化 workflow state。
 */
export function normalizeWorkflowState(value: unknown): WorkflowState {
  if (!isWorkflowState(value)) throw teamError('invalidWorkflowState')
  return value
}
