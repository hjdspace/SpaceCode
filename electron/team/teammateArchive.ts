/**
 * 队友归档的工单交接（PA-07 #136）。
 *
 * 归档不是删除：未完成的 Assignment 转交给 Router 或用户指定的队友，
 * 每次转移写一条只增不改的审计台账（assignment_transfers）。
 * 调用方（service）负责把转移与归档包进同一个事务，保证不出现半归档状态。
 *
 * 未完成口径对齐 SuperAgent 领域词汇（electron/superAgent/model.ts）：
 *  - Assignment 未完成 = state != 'ended'（pending / running / interrupted）
 *  - Ticket 未完成 = state == 'open'
 */
import type { Database as DatabaseType } from 'better-sqlite3'

/** 归档触发的交接在审计台账里的固定 reason。 */
export const TEAMMATE_ARCHIVE_TRANSFER_REASON = 'teammate-archived'

export interface TeammateOpenWork {
  openTickets: number
  openAssignments: number
}

interface OpenAssignmentRow {
  id: string
  ticketId: string
}

/** 该队友名下未完成的 Assignment（含归属其的 pending / running / interrupted）。 */
function listOpenAssignments(
  db: DatabaseType,
  teamId: string,
  teammateId: string,
): OpenAssignmentRow[] {
  return db
    .prepare(
      `SELECT id, ticket_id AS ticketId FROM assignments
       WHERE team_id = ? AND teammate_id = ? AND state <> 'ended'`,
    )
    .all(teamId, teammateId) as OpenAssignmentRow[]
}

/** 归档预览：未完成执行数 + 它们涉及的未完成工单数（工单已结束的不计）。 */
export function readTeammateOpenWork(
  db: DatabaseType,
  teamId: string,
  teammateId: string,
): TeammateOpenWork {
  const assignments = listOpenAssignments(db, teamId, teammateId)
  if (assignments.length === 0) return { openTickets: 0, openAssignments: 0 }

  const openTicket = db.prepare('SELECT 1 FROM tickets WHERE id = ? AND state = ?')
  const ticketIds = new Set<string>()
  for (const assignment of assignments) {
    const row = openTicket.get(assignment.ticketId, 'open') as unknown
    if (row !== undefined) ticketIds.add(assignment.ticketId)
  }
  return { openTickets: ticketIds.size, openAssignments: assignments.length }
}

/**
 * 把某队友的未完成执行整体转交给目标队友，逐条写审计。
 * 只在调用方的事务内执行；返回转移的执行数。
 */
export function transferTeammateAssignments(
  db: DatabaseType,
  options: {
    teamId: string
    fromTeammateId: string
    toTeammateId: string
    at: string
  },
): number {
  const { teamId, fromTeammateId, toTeammateId, at } = options
  const assignments = listOpenAssignments(db, teamId, fromTeammateId)
  if (assignments.length === 0) return 0

  const reassign = db.prepare('UPDATE assignments SET teammate_id = ? WHERE id = ?')
  const audit = db.prepare(
    `INSERT INTO assignment_transfers(
       team_id, assignment_id, from_teammate_id, to_teammate_id, reason, at
     ) VALUES (?, ?, ?, ?, ?, ?)`,
  )
  for (const assignment of assignments) {
    reassign.run(toTeammateId, assignment.id)
    audit.run(
      teamId,
      assignment.id,
      fromTeammateId,
      toTeammateId,
      TEAMMATE_ARCHIVE_TRANSFER_REASON,
      at,
    )
  }
  return assignments.length
}
