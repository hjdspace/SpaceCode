/**
 * 频道任务仓储（PA-20 #149）：频道内任务的 CRUD。
 *
 * 领域语义：
 *  - 任务在频道内创建，归属于一个队友（assigneeId）。
 *  - 有两条路径：
 *    - lightweight：人在场的轻运行，不建 Ticket（ticketId=null）。
 *    - escalate：升级 Router 建单，ticketId 关联 SuperAgent Ticket。
 *  - 任务状态：pending → assigned → running → completed/failed/cancelled。
 *
 * 参考 OpenBot `0018-channels.ts` 的 projection_channel_tasks / assignments 设计。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import {
  TEAM_CHANNEL_TASK_BODY_MAX_LENGTH,
  TEAM_CHANNEL_TASK_ID_MAX_LENGTH,
  TEAM_CHANNEL_TASK_STATUSES,
  TEAM_CHANNEL_TASK_TITLE_MAX_LENGTH,
  type ChannelTaskPath,
  type ChannelTaskStatus,
  type ChannelTaskSummary,
} from '@/shared/channels/team'
import { teamError } from './errors'

// ── 行映射 ───────────────────────────────────────────────────────────

interface ChannelTaskRow {
  id: string
  channel_id: string
  title: string
  body: string
  assigner_id: string
  assignee_id: string
  status: string
  path: string
  ticket_id: string | null
  source_message_id: string | null
  created_at: string
  updated_at: string
}

function rowToTaskSummary(row: ChannelTaskRow): ChannelTaskSummary {
  return {
    id: row.id,
    channelId: row.channel_id,
    title: row.title,
    body: row.body,
    assignerId: row.assigner_id,
    assigneeId: row.assignee_id,
    status: row.status as ChannelTaskStatus,
    path: row.path as ChannelTaskPath,
    ticketId: row.ticket_id,
    sourceMessageId: row.source_message_id,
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
export function normalizeTaskStatus(value: unknown): ChannelTaskStatus {
  if (
    typeof value !== 'string' ||
    !(TEAM_CHANNEL_TASK_STATUSES as readonly string[]).includes(value)
  ) {
    throw teamError('invalidChannelInput')
  }
  return value as ChannelTaskStatus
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
  status: ChannelTaskStatus
  path: ChannelTaskPath
  ticketId: string | null
  sourceMessageId: string | null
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
    status,
    path,
    ticketId,
    sourceMessageId,
    at,
  } = options

  db.prepare(
    `INSERT INTO channel_tasks(id, channel_id, title, body, assigner_id, assignee_id, status, path, ticket_id, source_message_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    channelId,
    title,
    body,
    assignerId,
    assigneeId,
    status,
    path,
    ticketId,
    sourceMessageId,
    at,
    at,
  )

  const row = db
    .prepare('SELECT * FROM channel_tasks WHERE id = ?')
    .get(id) as ChannelTaskRow
  return rowToTaskSummary(row)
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
  return row ? rowToTaskSummary(row) : undefined
}

/** 列出频道内的任务；可选按状态过滤。 */
export function listChannelTaskRows(
  db: DatabaseType,
  channelId: string,
  status?: ChannelTaskStatus,
): ChannelTaskSummary[] {
  const sql = status
    ? 'SELECT * FROM channel_tasks WHERE channel_id = ? AND status = ? ORDER BY created_at ASC, id ASC'
    : 'SELECT * FROM channel_tasks WHERE channel_id = ? ORDER BY created_at ASC, id ASC'
  const rows = (
    status
      ? db.prepare(sql).all(channelId, status)
      : db.prepare(sql).all(channelId)
  ) as ChannelTaskRow[]
  return rows.map(rowToTaskSummary)
}

/** 更新任务状态（可选回填 ticketId）。 */
export function updateChannelTaskStatusRow(
  db: DatabaseType,
  options: {
    channelId: string
    taskId: string
    status: ChannelTaskStatus
    ticketId?: string | null
    at: string
  },
): ChannelTaskSummary {
  const { channelId, taskId, status, ticketId, at } = options

  if (ticketId !== undefined && ticketId !== null) {
    db.prepare(
      `UPDATE channel_tasks SET status = ?, ticket_id = ?, updated_at = ? WHERE channel_id = ? AND id = ?`,
    ).run(status, ticketId, at, channelId, taskId)
  } else {
    db.prepare(
      `UPDATE channel_tasks SET status = ?, updated_at = ? WHERE channel_id = ? AND id = ?`,
    ).run(status, at, channelId, taskId)
  }

  const row = db
    .prepare('SELECT * FROM channel_tasks WHERE channel_id = ? AND id = ?')
    .get(channelId, taskId) as ChannelTaskRow
  return rowToTaskSummary(row)
}
