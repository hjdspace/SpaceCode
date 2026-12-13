import type { Database as DatabaseType } from 'better-sqlite3'
import { randomUUID } from 'crypto'
import type { WorkflowGraphNode, WorkflowRunNodeState, WorkflowRunNodeSummary } from '@/shared/channels/team'

interface WorkflowRunNodeRow {
  id: string
  run_id: string
  node_id: string
  position: number
  kind: string
  node_json: string
  state: string
  output_summary: string | null
  output_ref: string | null
  approval_response: string | null
  started_at: string | null
  ended_at: string | null
  fail_reason: string | null
}

function rowToSummary(row: WorkflowRunNodeRow): WorkflowRunNodeSummary {
  let node: WorkflowGraphNode
  try {
    node = JSON.parse(row.node_json) as WorkflowGraphNode
  } catch {
    node = { id: row.node_id, kind: 'text', at: { x: 0, y: 0 }, fields: {} }
  }
  const states: readonly string[] = ['pending', 'running', 'completed', 'failed', 'skipped', 'awaiting_approval', 'approved', 'rejected']
  return {
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    position: row.position,
    kind: node.kind,
    state: (states.includes(row.state) ? row.state : 'pending') as WorkflowRunNodeState,
    outputSummary: row.output_summary,
    outputRef: row.output_ref,
    approvalResponse: row.approval_response,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    failReason: row.fail_reason,
  }
}

export function createWorkflowRunNodeRows(
  db: DatabaseType,
  runId: string,
  nodes: readonly WorkflowGraphNode[],
  at: string,
): void {
  const insert = db.prepare(
    `INSERT INTO workflow_run_nodes
      (id, run_id, node_id, position, kind, node_json, state, output_summary, output_ref, approval_response, started_at, ended_at, fail_reason, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
  )
  nodes.forEach((node, position) => {
    insert.run(randomUUID(), runId, node.id, position, node.kind, JSON.stringify(node), at, at)
  })
}

export function listWorkflowRunNodeRows(db: DatabaseType, runId: string): WorkflowRunNodeSummary[] {
  const rows = db.prepare('SELECT * FROM workflow_run_nodes WHERE run_id = ? ORDER BY position ASC')
    .all(runId) as WorkflowRunNodeRow[]
  return rows.map(rowToSummary)
}

export function updateWorkflowRunNodeRow(
  db: DatabaseType,
  options: {
    runId: string
    nodeId: string
    state: WorkflowRunNodeState
    outputSummary?: string | null
    outputRef?: string | null
    approvalResponse?: string | null
    startedAt?: string | null
    endedAt?: string | null
    failReason?: string | null
    at: string
  },
): void {
  const { runId, nodeId, state, at } = options
  const fields: string[] = ['state = ?', 'updated_at = ?']
  const values: Array<string | null> = [state, at]
  for (const key of ['outputSummary', 'outputRef', 'approvalResponse', 'startedAt', 'endedAt', 'failReason'] as const) {
    const value = options[key]
    if (value === undefined) continue
    const column = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
    fields.push(`${column} = ?`)
    values.push(value)
  }
  values.push(runId, nodeId)
  db.prepare(`UPDATE workflow_run_nodes SET ${fields.join(', ')} WHERE run_id = ? AND node_id = ?`).run(...values)
}
