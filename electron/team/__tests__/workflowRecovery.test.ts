// @vitest-environment node
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openTeamDatabase, type TeamDatabase } from '../database'
import {
  recoverRunningWorkflowRuns,
  WORKFLOW_RUN_INTERRUPTED_REASON,
} from '../workflowRecovery'

const NOW = '2026-12-13T08:00:00.000Z'

function insertRun(
  db: TeamDatabase,
  input: {
    runId: string
    workflowId: string
    state: string
    stepStates: Array<{ id: string; position: number; state: string }>
  },
): void {
  db.connection
    .prepare(
      `INSERT INTO workflow_runs
         (id, team_id, workflow_id, snapshot_json, state, current_step,
          started_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    )
    .run(input.runId, 'team-1', input.workflowId, '{"steps":[]}', input.state, NOW, NOW, NOW)

  for (const step of input.stepStates) {
    db.connection
      .prepare(
        `INSERT INTO workflow_run_steps
           (id, run_id, position, kind, teammate_id, instruction, state,
            started_at, created_at, updated_at)
         VALUES (?, ?, ?, 'teammate', 'tm-1', 'do it', ?, ?, ?, ?)`,
      )
      .run(step.id, input.runId, step.position, step.state, NOW, NOW, NOW)
  }
}

describe('recoverRunningWorkflowRuns', () => {
  let dir: string
  let db: TeamDatabase

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'spacecode-workflow-recovery-'))
    db = openTeamDatabase({ userDataDir: dir })
    db.connection
      .prepare(
        `INSERT INTO workflows (id, team_id, name, state, created_at, updated_at)
         VALUES ('wf-1', 'team-1', '发布流程', 'active', ?, ?)`,
      )
      .run(NOW, NOW)
  })

  afterEach(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })

  it('把 running 的 Run 与其 running 步骤收口为 failed，待审批保持原样', () => {
    insertRun(db, {
      runId: 'run-running',
      workflowId: 'wf-1',
      state: 'running',
      stepStates: [
        { id: 's-1', position: 0, state: 'completed' },
        { id: 's-2', position: 1, state: 'running' },
      ],
    })
    insertRun(db, {
      runId: 'run-approval',
      workflowId: 'wf-1',
      state: 'awaiting_approval',
      stepStates: [{ id: 's-3', position: 0, state: 'awaiting_approval' }],
    })

    const result = recoverRunningWorkflowRuns(db.connection, '2026-12-13T09:00:00.000Z')
    expect(result.interrupted).toEqual(['run-running'])

    const run = db.connection
      .prepare('SELECT state, fail_reason, ended_at FROM workflow_runs WHERE id = ?')
      .get('run-running') as { state: string; fail_reason: string; ended_at: string }
    expect(run.state).toBe('failed')
    expect(run.fail_reason).toBe(WORKFLOW_RUN_INTERRUPTED_REASON)
    expect(run.ended_at).toBe('2026-12-13T09:00:00.000Z')

    const steps = db.connection
      .prepare('SELECT id, state, fail_reason FROM workflow_run_steps WHERE run_id = ? ORDER BY position')
      .all('run-running') as Array<{ id: string; state: string; fail_reason: string | null }>
    expect(steps).toEqual([
      { id: 's-1', state: 'completed', fail_reason: null },
      { id: 's-2', state: 'failed', fail_reason: WORKFLOW_RUN_INTERRUPTED_REASON },
    ])

    const approval = db.connection
      .prepare('SELECT state FROM workflow_runs WHERE id = ?')
      .get('run-approval') as { state: string }
    expect(approval.state).toBe('awaiting_approval')
  })

  it('幂等：没有 running 的 Run 时什么都不做', () => {
    insertRun(db, {
      runId: 'run-done',
      workflowId: 'wf-1',
      state: 'completed',
      stepStates: [{ id: 's-done', position: 0, state: 'completed' }],
    })

    expect(recoverRunningWorkflowRuns(db.connection, NOW)).toEqual({ interrupted: [] })
    const run = db.connection
      .prepare('SELECT state FROM workflow_runs WHERE id = ?')
      .get('run-done') as { state: string }
    expect(run.state).toBe('completed')
  })
})
