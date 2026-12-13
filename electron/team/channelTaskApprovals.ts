/**
 * 频道任务审批仓储（#164）。
 *
 * 频道回合里引擎触发 `permission_request` 时，主进程把请求落成一行
 * pending；人在频道 UI 里原地回答后行转 allowed/denied 并让引擎继续。
 * `(session_id, request_id)` 唯一：引擎重发同一个请求不会产生第二张卡。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import type { ChannelApprovalState, ChannelApprovalSummary } from '@/shared/channels/team'
import { teamError } from './errors'

export interface ChannelApprovalRow {
  id: string
  channel_id: string
  task_id: string
  session_id: string
  request_id: string
  tool_use_id: string | null
  tool_name: string
  payload_json: string
  state: string
  created_at: string
  resolved_at: string | null
}

function parsePayload(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value) as unknown
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function rowToApproval(row: ChannelApprovalRow): ChannelApprovalSummary {
  return {
    id: row.id,
    channelId: row.channel_id,
    taskId: row.task_id,
    sessionId: row.session_id,
    requestId: row.request_id,
    toolUseId: row.tool_use_id,
    toolName: row.tool_name,
    input: parsePayload(row.payload_json),
    state: row.state as ChannelApprovalState,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  }
}

export interface InsertChannelApprovalOptions {
  id: string
  channelId: string
  taskId: string
  sessionId: string
  requestId: string
  toolUseId: string | null
  toolName: string
  input: Record<string, unknown>
  at: string
}

/** 落审批行；同一 (session, request) 重放返回既有行。 */
export function insertChannelApprovalRow(
  db: DatabaseType,
  options: InsertChannelApprovalOptions,
): ChannelApprovalSummary {
  const existing = findApprovalByRequest(db, options.sessionId, options.requestId)
  if (existing) return existing

  db.prepare(
    `INSERT INTO channel_task_approvals(
       id, channel_id, task_id, session_id, request_id, tool_use_id, tool_name,
       payload_json, state, created_at, resolved_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL)`,
  ).run(
    options.id,
    options.channelId,
    options.taskId,
    options.sessionId,
    options.requestId,
    options.toolUseId,
    options.toolName,
    JSON.stringify(options.input ?? {}),
    options.at,
  )

  return findChannelApprovalRow(db, options.channelId, options.id)!
}

export function findApprovalByRequest(
  db: DatabaseType,
  sessionId: string,
  requestId: string,
): ChannelApprovalSummary | undefined {
  const row = db
    .prepare('SELECT * FROM channel_task_approvals WHERE session_id = ? AND request_id = ?')
    .get(sessionId, requestId) as ChannelApprovalRow | undefined
  return row ? rowToApproval(row) : undefined
}

export function findChannelApprovalRow(
  db: DatabaseType,
  channelId: string,
  approvalId: string,
): ChannelApprovalSummary | undefined {
  const row = db
    .prepare('SELECT * FROM channel_task_approvals WHERE channel_id = ? AND id = ?')
    .get(channelId, approvalId) as ChannelApprovalRow | undefined
  return row ? rowToApproval(row) : undefined
}

/** 列出频道审批；可选按状态过滤，按创建时间升序。 */
export function listChannelApprovalRows(
  db: DatabaseType,
  channelId: string,
  state?: ChannelApprovalState,
): ChannelApprovalSummary[] {
  const rows = (
    state
      ? db
          .prepare(
            'SELECT * FROM channel_task_approvals WHERE channel_id = ? AND state = ? ORDER BY created_at ASC, id ASC',
          )
          .all(channelId, state)
      : db
          .prepare(
            'SELECT * FROM channel_task_approvals WHERE channel_id = ? ORDER BY created_at ASC, id ASC',
          )
          .all(channelId)
  ) as ChannelApprovalRow[]
  return rows.map(rowToApproval)
}

/** 回答审批（或收口时批量置为 denied）。 */
export function resolveChannelApprovalRow(
  db: DatabaseType,
  options: {
    channelId: string
    approvalId: string
    state: Exclude<ChannelApprovalState, 'pending'>
    at: string
  },
): ChannelApprovalSummary {
  const existing = findChannelApprovalRow(db, options.channelId, options.approvalId)
  if (!existing) throw teamError('invalidChannelInput', { approvalId: options.approvalId })
  db.prepare(
    'UPDATE channel_task_approvals SET state = ?, resolved_at = ? WHERE channel_id = ? AND id = ?',
  ).run(options.state, options.at, options.channelId, options.approvalId)
  return findChannelApprovalRow(db, options.channelId, options.approvalId)!
}

/** 把某个执行会话遗留的 pending 审批收口（任务结束 / 失败 / 取消）。 */
export function resolvePendingApprovalsForSession(
  db: DatabaseType,
  sessionId: string,
  state: Exclude<ChannelApprovalState, 'pending'>,
  at: string,
): ChannelApprovalSummary[] {
  const rows = db
    .prepare("SELECT * FROM channel_task_approvals WHERE session_id = ? AND state = 'pending'")
    .all(sessionId) as ChannelApprovalRow[]
  if (rows.length === 0) return []
  db.prepare(
    "UPDATE channel_task_approvals SET state = ?, resolved_at = ? WHERE session_id = ? AND state = 'pending'",
  ).run(state, at, sessionId)
  return rows.map((row) => ({ ...rowToApproval(row), state, resolvedAt: at }))
}
