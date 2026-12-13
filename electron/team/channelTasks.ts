/**
 * 频道任务仓储（PA-20 #149 / #164）。
 *
 * 领域语义：
 *  - 任务在频道内创建，归属于一个队友（assigneeId），状态由主进程权威推进。
 *  - 两条路径：lightweight（人在场的轻运行，不建 Ticket）/ escalate（升级 Router 建单）。
 *  - 每个任务有根请求（rootTaskId）与 revision；改派 / 恢复会让 revision +1，
 *    执行会话按 taskId + revision 派生，互不串上下文。
 *
 * 排队位置是派生值：由频道内 queued 任务的创建顺序算出，不落库，
 * 避免排队刷一次就要写一次库。
 *
 * 参考 OpenBot `0018-channels.ts` 的 projection_channel_tasks / assignments 设计。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import {
  TEAM_CHANNEL_TASK_BODY_MAX_LENGTH,
  TEAM_CHANNEL_TASK_ID_MAX_LENGTH,
  TEAM_CHANNEL_TASK_STATES,
  TEAM_CHANNEL_TASK_TITLE_MAX_LENGTH,
  type ChannelTaskPath,
  type ChannelTaskState,
  type ChannelTaskSummary,
} from '@/shared/channels/team'
import { teamError } from './errors'
import { computeQueuedPositions } from './channelDispatch'
import { assertChannelTaskTransition } from './channelTaskState'

// ── 行映射 ───────────────────────────────────────────────────────────

export interface ChannelTaskRow {
  id: string
  channel_id: string
  title: string
  body: string
  assigner_id: string
  assignee_id: string
  state: string
  path: string
  ticket_id: string | null
  request_message_id: string | null
  parent_task_id: string | null
  root_task_id: string
  revision: number
  assignment_count: number
  execution_session_id: string | null
  result_message_id: string | null
  archived_at: string | null
  created_at: string
  updated_at: string
}

function rowToTaskSummary(
  row: ChannelTaskRow,
  queuedPosition: number | null = null,
): ChannelTaskSummary {
  return {
    id: row.id,
    channelId: row.channel_id,
    title: row.title,
    body: row.body,
    assignerId: row.assigner_id,
    assigneeId: row.assignee_id,
    state: row.state as ChannelTaskState,
    path: row.path as ChannelTaskPath,
    ticketId: row.ticket_id,
    requestMessageId: row.request_message_id,
    parentTaskId: row.parent_task_id,
    rootTaskId: row.root_task_id,
    revision: row.revision,
    assignmentCount: row.assignment_count,
    executionSessionId: row.execution_session_id,
    resultMessageId: row.result_message_id,
    archivedAt: row.archived_at,
    queuedPosition,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

// ── 校验 ─────────────────────────────────────────────────────────────

/** 校验任务标题：非空、不超上限。 */
export function normalizeTaskTitle(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw teamError('invalidChannelInput')
  }
  if (value.length > TEAM_CHANNEL_TASK_TITLE_MAX_LENGTH) {
    throw teamError('invalidChannelInput')
  }
  return value
}

/** 校验任务正文：非空、不超上限。 */
export function normalizeTaskBody(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw teamError('invalidChannelMessage')
  }
  if (value.length > TEAM_CHANNEL_TASK_BODY_MAX_LENGTH) {
    throw teamError('invalidChannelMessage')
  }
  return value
}

/** 校验任务状态：必须是有效枚举值。 */
export function normalizeTaskState(value: unknown): ChannelTaskState {
  if (
    typeof value !== 'string' ||
    !(TEAM_CHANNEL_TASK_STATES as readonly string[]).includes(value)
  ) {
    throw teamError('invalidChannelInput')
  }
  return value as ChannelTaskState
}

/** 校验任务 ID：非空、长度受限。 */
export function normalizeTaskId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.trim().length === 0 ||
    value.length > TEAM_CHANNEL_TASK_ID_MAX_LENGTH
  ) {
    throw teamError('invalidChannelInput')
  }
  return value
}

// ── 公开 API ───────────────────────────────────────────────────────────

export interface CreateChannelTaskOptions {
  id: string
  channelId: string
  title: string
  body: string
  assignerId: string
  assigneeId: string
  state: ChannelTaskState
  path: ChannelTaskPath
  ticketId: string | null
  requestMessageId: string | null
  /** 根请求任务 ID；缺省等于自身（根任务）。 */
  rootTaskId?: string
  parentTaskId?: string | null
  revision?: number
  assignmentCount?: number
  executionSessionId?: string | null
  at: string
}

/** 创建频道任务行。 */
export function createChannelTaskRow(
  db: DatabaseType,
  options: CreateChannelTaskOptions,
): ChannelTaskSummary {
  const {
    id,
    channelId,
    title,
    body,
    assignerId,
    assigneeId,
    state,
    path,
    ticketId,
    requestMessageId,
    parentTaskId = null,
    rootTaskId = id,
    revision = 0,
    assignmentCount = 1,
    executionSessionId = null,
    at,
  } = options

  db.prepare(
    `INSERT INTO channel_tasks(
       id, channel_id, title, body, assigner_id, assignee_id, state, path, ticket_id,
       request_message_id, parent_task_id, root_task_id, revision, assignment_count,
       execution_session_id, result_message_id, archived_at, created_at, updated_at
     )
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?)`,
  ).run(
    id,
    channelId,
    title,
    body,
    assignerId,
    assigneeId,
    state,
    path,
    ticketId,
    requestMessageId,
    parentTaskId,
    rootTaskId,
    revision,
    assignmentCount,
    executionSessionId,
    at,
    at,
  )

  return findChannelTaskRow(db, channelId, id)!
}

/** 频道内所有任务的排队位置映射。 */
function queuedPositionsForChannel(db: DatabaseType, channelId: string): Map<string, number> {
  const rows = db
    .prepare('SELECT id, state, created_at FROM channel_tasks WHERE channel_id = ?')
    .all(channelId) as Pick<ChannelTaskRow, 'id' | 'state' | 'created_at'>[]
  return computeQueuedPositions(
    rows.map((row) => ({ id: row.id, state: row.state as ChannelTaskState, createdAt: row.created_at })),
  )
}

/** 查找单个任务行；不存在返回 undefined。 */
export function findChannelTaskRow(
  db: DatabaseType,
  channelId: string,
  taskId: string,
): ChannelTaskSummary | undefined {
  const row = db
    .prepare('SELECT * FROM channel_tasks WHERE channel_id = ? AND id = ?')
    .get(channelId, taskId) as ChannelTaskRow | undefined
  if (!row) return undefined
  const positions = queuedPositionsForChannel(db, channelId)
  return rowToTaskSummary(row, positions.get(row.id) ?? null)
}

/** 列出频道内的任务；可选按状态过滤。 */
export function listChannelTaskRows(
  db: DatabaseType,
  channelId: string,
  state?: ChannelTaskState,
): ChannelTaskSummary[] {
  const columns = 'SELECT * FROM channel_tasks'
  const order = ' ORDER BY created_at ASC, id ASC'
  const rows = (
    state
      ? db.prepare(`${columns} WHERE channel_id = ? AND state = ?${order}`).all(channelId, state)
      : db.prepare(`${columns} WHERE channel_id = ?${order}`).all(channelId)
  ) as ChannelTaskRow[]
  const positions = queuedPositionsForChannel(db, channelId)
  return rows.map((row) => rowToTaskSummary(row, positions.get(row.id) ?? null))
}

/** 任务可更新的字段（只允许调度器拥有的列）。 */
export interface UpdateChannelTaskPatch {
  state?: ChannelTaskState
  assigneeId?: string
  revision?: number
  assignmentCount?: number
  executionSessionId?: string | null
  resultMessageId?: string | null
  ticketId?: string | null
  archivedAt?: string | null
}

/** 更新任务行；未提供的字段保持原值。 */
export function updateChannelTaskRow(
  db: DatabaseType,
  options: {
    channelId: string
    taskId: string
    patch: UpdateChannelTaskPatch
    at: string
  },
): ChannelTaskSummary {
  const { channelId, taskId, patch, at } = options
  const existing = db
    .prepare('SELECT * FROM channel_tasks WHERE channel_id = ? AND id = ?')
    .get(channelId, taskId) as ChannelTaskRow | undefined
  if (!existing) throw teamError('invalidChannelInput', { taskId })

  const next = {
    state: patch.state ?? (existing.state as ChannelTaskState),
    assignee_id: patch.assigneeId ?? existing.assignee_id,
    revision: patch.revision ?? existing.revision,
    assignment_count: patch.assignmentCount ?? existing.assignment_count,
    execution_session_id:
      patch.executionSessionId === undefined
        ? existing.execution_session_id
        : patch.executionSessionId,
    result_message_id:
      patch.resultMessageId === undefined ? existing.result_message_id : patch.resultMessageId,
    ticket_id: patch.ticketId === undefined ? existing.ticket_id : patch.ticketId,
    archived_at: patch.archivedAt === undefined ? existing.archived_at : patch.archivedAt,
  }

  db.prepare(
    `UPDATE channel_tasks
        SET state = ?, assignee_id = ?, revision = ?, assignment_count = ?,
            execution_session_id = ?, result_message_id = ?, ticket_id = ?,
            archived_at = ?, updated_at = ?
      WHERE channel_id = ? AND id = ?`,
  ).run(
    next.state,
    next.assignee_id,
    next.revision,
    next.assignment_count,
    next.execution_session_id,
    next.result_message_id,
    next.ticket_id,
    next.archived_at,
    at,
    channelId,
    taskId,
  )

  return findChannelTaskRow(db, channelId, taskId)!
}

/** 兜底状态更新（保留旧命令语义：只动状态与 ticketId）。 */
export function updateChannelTaskStatusRow(
  db: DatabaseType,
  options: {
    channelId: string
    taskId: string
    state: ChannelTaskState
    ticketId?: string | null
    at: string
  },
): ChannelTaskSummary {
  const existing = findChannelTaskRow(db, options.channelId, options.taskId)
  // 手工回填也必须经过状态机：只有主进程能推进状态，非法转换落库前拦下。
  if (existing && existing.state !== options.state) {
    assertChannelTaskTransition(existing.state, options.state)
  }
  return updateChannelTaskRow(db, {
    channelId: options.channelId,
    taskId: options.taskId,
    patch: { state: options.state, ticketId: options.ticketId },
    at: options.at,
  })
}

/**
 * 根请求下已发生的自动指派次数。
 *
 * 按每个任务的 assignmentCount 求和：改派不会新增行，但会让同一根请求
 * 的指派次数增长，因此额度必须按「次数」而不是「任务数」结算。
 */
export function countRootRequestAssignments(db: DatabaseType, rootTaskId: string): number {
  const row = db
    .prepare(
      'SELECT COALESCE(SUM(assignment_count), 0) AS count FROM channel_tasks WHERE root_task_id = ?',
    )
    .get(rootTaskId) as { count: number }
  return row.count
}

/** 按请求消息查找既有任务（响应幂等：同一消息只派发一次）。 */
export function listTasksByRequestMessage(
  db: DatabaseType,
  channelId: string,
  requestMessageId: string,
): ChannelTaskSummary[] {
  const rows = db
    .prepare(
      'SELECT * FROM channel_tasks WHERE channel_id = ? AND request_message_id = ? ORDER BY created_at ASC, id ASC',
    )
    .all(channelId, requestMessageId) as ChannelTaskRow[]
  const positions = queuedPositionsForChannel(db, channelId)
  return rows.map((row) => rowToTaskSummary(row, positions.get(row.id) ?? null))
}

/**
 * 找出调度恢复后需要重新排队的任务。
 *
 * 主进程崩溃时 running/waiting 的任务既没有真实执行进程，也不该假装完成；
 * 重开时把它们折回 queued，由并发闸门重新调度。
 */
export function requeueInterruptedChannelTasks(
  db: DatabaseType,
  at: string,
): ChannelTaskSummary[] {
  const rows = db
    .prepare(
      "SELECT * FROM channel_tasks WHERE state IN ('running','waiting') AND archived_at IS NULL",
    )
    .all() as ChannelTaskRow[]
  for (const row of rows) {
    db.prepare(
      "UPDATE channel_tasks SET state = 'queued', execution_session_id = NULL, updated_at = ? WHERE id = ?",
    ).run(at, row.id)
  }
  return rows.map((row) => row.id).map((id) => {
    const row = db.prepare('SELECT * FROM channel_tasks WHERE id = ?').get(id) as ChannelTaskRow
    return rowToTaskSummary(row)
  })
}
