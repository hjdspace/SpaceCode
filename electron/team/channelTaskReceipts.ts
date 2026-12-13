/**
 * 频道任务操作的 operation receipt（#164）。
 *
 * 生命周期命令带 `operationId` 时，第一次执行后把结果 JSON 存下来；
 * 重复调用（IPC 重试 / 用户连点）直接返回同一份结果，不重复触发引擎副作用。
 */
import type { Database as DatabaseType } from 'better-sqlite3'

export interface ChannelTaskReceipt {
  operationId: string
  channelId: string
  command: string
  result: unknown
  createdAt: string
}

interface ReceiptRow {
  operation_id: string
  channel_id: string
  command: string
  result_json: string
  created_at: string
}

export function findChannelTaskReceipt(
  db: DatabaseType,
  operationId: string,
): ChannelTaskReceipt | undefined {
  const row = db
    .prepare('SELECT * FROM channel_task_receipts WHERE operation_id = ?')
    .get(operationId) as ReceiptRow | undefined
  if (!row) return undefined
  let result: unknown = null
  try {
    result = JSON.parse(row.result_json)
  } catch {
    result = null
  }
  return {
    operationId: row.operation_id,
    channelId: row.channel_id,
    command: row.command,
    result,
    createdAt: row.created_at,
  }
}

export function saveChannelTaskReceipt(
  db: DatabaseType,
  options: {
    operationId: string
    channelId: string
    command: string
    result: unknown
    at: string
  },
): void {
  db.prepare(
    `INSERT OR IGNORE INTO channel_task_receipts(operation_id, channel_id, command, result_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    options.operationId,
    options.channelId,
    options.command,
    JSON.stringify(options.result ?? null),
    options.at,
  )
}
