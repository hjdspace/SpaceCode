// @vitest-environment node
/**
 * Workflow Run 仓储测试（PA-22 #151）。
 *
 * 测试只打 store 的公开行为：创建 Run（含快照与步骤）、读取、更新状态、
 * 更新步骤产出、停止与重试、持久化恢复。
 * 使用真实 SQLite 临时数据库，不 mock 内部实现。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import {
  createWorkflowRow,
  normalizeWorkflowSteps,
} from '../workflows'
import {
  createWorkflowRunRow,
  getWorkflowRunRow,
  listWorkflowRunRows,
  updateWorkflowRunStateRow,
  updateWorkflowRunStepRow,
  isWorkflowRunIdValue,
} from '../workflowRuns'
import { TeamDomainError } from '../errors'
import type { NormalizedWorkflowStep } from '../workflows'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-wf-run-test-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return db
}

function expectTeamError(run: () => unknown, code: string): TeamDomainError {
  try {
    run()
  } catch (err) {
    expect(err).toBeInstanceOf(TeamDomainError)
    const e = err as TeamDomainError
    expect(e.code).toBe(code)
    return e
  }
  throw new Error(`expected TeamDomainError(${code})`)
}

function makeSteps(): NormalizedWorkflowStep[] {
  return normalizeWorkflowSteps([
    { kind: 'teammate', teammateId: 'tm-1', instruction: 'Do the first thing' },
    { kind: 'approval', instruction: 'Review the work' },
    { kind: 'teammate', teammateId: 'tm-2', instruction: 'Finalize' },
  ])
}

function setupWorkflow(db: TeamDatabase): string {
  const steps = makeSteps()
  const wf = createWorkflowRow(db.connection, {
    id: 'wf-1',
    teamId: 'team-1',
    name: 'Release Pipeline',
    steps,
    at: '2026-01-01T00:00:00.000Z',
  })
  return wf.id
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

// ── createWorkflowRunRow ─────────────────────────────────────────────────

describe('createWorkflowRunRow', () => {
  it('creates a run with snapshot and steps', () => {
    const db = makeDatabase()
    const wfId = setupWorkflow(db)
    const at = '2026-01-01T10:00:00.000Z'
    const run = createWorkflowRunRow(db.connection, {
      id: 'run-1',
      teamId: 'team-1',
      workflowId: wfId,
      snapshotJson: JSON.stringify({ name: 'Release Pipeline', steps: [] }),
      steps: makeSteps(),
      at,
    })

    expect(run.id).toBe('run-1')
    expect(run.teamId).toBe('team-1')
    expect(run.workflowId).toBe(wfId)
    expect(run.state).toBe('pending')
    expect(run.currentStep).toBe(0)
    expect(run.ticketId).toBeNull()
    expect(run.startedAt).toBe(at)
    expect(run.endedAt).toBeNull()
    expect(run.failReason).toBeNull()
    expect(run.steps).toHaveLength(3)
    expect(run.steps[0].position).toBe(0)
    expect(run.steps[0].kind).toBe('teammate')
    expect(run.steps[0].teammateId).toBe('tm-1')
    expect(run.steps[0].state).toBe('pending')
    expect(run.steps[0].outputSummary).toBeNull()
    expect(run.steps[1].kind).toBe('approval')
    expect(run.steps[2].kind).toBe('teammate')
  })

  it('freezes the workflow definition in snapshot', () => {
    const db = makeDatabase()
    const wfId = setupWorkflow(db)
    const snapshot = JSON.stringify({ name: 'Original', steps: [{ kind: 'teammate', teammateId: 'tm-1', instruction: 'Original' }] })
    const run = createWorkflowRunRow(db.connection, {
      id: 'run-1',
      teamId: 'team-1',
      workflowId: wfId,
      snapshotJson: snapshot,
      steps: makeSteps(),
      at: '2026-01-01T00:00:00.000Z',
    })
    expect(run.snapshotJson).toBe(snapshot)
  })
})

// ── getWorkflowRunRow ─────────────────────────────────────────────────────

describe('getWorkflowRunRow', () => {
  it('returns null for a missing run', () => {
    const db = makeDatabase()
    expect(getWorkflowRunRow(db.connection, 'nope')).toBeNull()
  })

  it('returns the run with steps after create', () => {
    const db = makeDatabase()
    const wfId = setupWorkflow(db)
    createWorkflowRunRow(db.connection, {
      id: 'run-1',
      teamId: 'team-1',
      workflowId: wfId,
      snapshotJson: '{}',
      steps: makeSteps(),
      at: '2026-01-01T00:00:00.000Z',
    })
    const run = getWorkflowRunRow(db.connection, 'run-1')
    expect(run).not.toBeNull()
    expect(run!.steps).toHaveLength(3)
  })
})

// ── listWorkflowRunRows ───────────────────────────────────────────────────

describe('listWorkflowRunRows', () => {
  it('returns empty array when no runs exist', () => {
    const db = makeDatabase()
    expect(listWorkflowRunRows(db.connection, 'team-1')).toEqual([])
  })

  it('lists runs for a team ordered by created_at desc', () => {
    const db = makeDatabase()
    const wfId = setupWorkflow(db)
    createWorkflowRunRow(db.connection, {
      id: 'run-1',
      teamId: 'team-1',
      workflowId: wfId,
      snapshotJson: '{}',
      steps: makeSteps(),
      at: '2026-01-01T00:00:00.000Z',
    })
    createWorkflowRunRow(db.connection, {
      id: 'run-2',
      teamId: 'team-1',
      workflowId: wfId,
      snapshotJson: '{}',
      steps: makeSteps(),
      at: '2026-01-02T00:00:00.000Z',
    })
    const runs = listWorkflowRunRows(db.connection, 'team-1')
    expect(runs).toHaveLength(2)
    expect(runs[0].id).toBe('run-2')
    expect(runs[1].id).toBe('run-1')
  })

  it('filters by workflowId when provided', () => {
    const db = makeDatabase()
    const steps = makeSteps()
    createWorkflowRow(db.connection, {
      id: 'wf-1', teamId: 'team-1', name: 'WF1', steps, at: '2026-01-01T00:00:00.000Z',
    })
    createWorkflowRow(db.connection, {
      id: 'wf-2', teamId: 'team-1', name: 'WF2', steps, at: '2026-01-01T00:00:00.000Z',
    })
    createWorkflowRunRow(db.connection, {
      id: 'run-1', teamId: 'team-1', workflowId: 'wf-1',
      snapshotJson: '{}', steps: makeSteps(), at: '2026-01-01T00:00:00.000Z',
    })
    createWorkflowRunRow(db.connection, {
      id: 'run-2', teamId: 'team-1', workflowId: 'wf-2',
      snapshotJson: '{}', steps: makeSteps(), at: '2026-01-02T00:00:00.000Z',
    })
    const runs = listWorkflowRunRows(db.connection, 'team-1', 'wf-1')
    expect(runs).toHaveLength(1)
    expect(runs[0].id).toBe('run-1')
  })
})

// ── updateWorkflowRunStateRow ─────────────────────────────────────────────

describe('updateWorkflowRunStateRow', () => {
  it('updates run state', () => {
    const db = makeDatabase()
    const wfId = setupWorkflow(db)
    createWorkflowRunRow(db.connection, {
      id: 'run-1', teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}', steps: makeSteps(), at: '2026-01-01T00:00:00.000Z',
    })
    const updated = updateWorkflowRunStateRow(db.connection, {
      runId: 'run-1',
      state: 'running',
      currentStep: 1,
      at: '2026-01-01T10:00:00.000Z',
    })
    expect(updated.state).toBe('running')
    expect(updated.currentStep).toBe(1)
  })

  it('updates run to completed with endedAt', () => {
    const db = makeDatabase()
    const wfId = setupWorkflow(db)
    createWorkflowRunRow(db.connection, {
      id: 'run-1', teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}', steps: makeSteps(), at: '2026-01-01T00:00:00.000Z',
    })
    const updated = updateWorkflowRunStateRow(db.connection, {
      runId: 'run-1',
      state: 'completed',
      at: '2026-01-01T20:00:00.000Z',
      endedAt: '2026-01-01T20:00:00.000Z',
    })
    expect(updated.state).toBe('completed')
    expect(updated.endedAt).toBe('2026-01-01T20:00:00.000Z')
  })

  it('updates run to stopped with failReason', () => {
    const db = makeDatabase()
    const wfId = setupWorkflow(db)
    createWorkflowRunRow(db.connection, {
      id: 'run-1', teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}', steps: makeSteps(), at: '2026-01-01T00:00:00.000Z',
    })
    const updated = updateWorkflowRunStateRow(db.connection, {
      runId: 'run-1',
      state: 'stopped',
      at: '2026-01-01T15:00:00.000Z',
      endedAt: '2026-01-01T15:00:00.000Z',
      failReason: 'user stopped',
    })
    expect(updated.state).toBe('stopped')
    expect(updated.failReason).toBe('user stopped')
  })

  it('updates ticketId', () => {
    const db = makeDatabase()
    const wfId = setupWorkflow(db)
    createWorkflowRunRow(db.connection, {
      id: 'run-1', teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}', steps: makeSteps(), at: '2026-01-01T00:00:00.000Z',
    })
    const updated = updateWorkflowRunStateRow(db.connection, {
      runId: 'run-1',
      state: 'running',
      ticketId: 'ticket-1',
      at: '2026-01-01T10:00:00.000Z',
    })
    expect(updated.ticketId).toBe('ticket-1')
  })

  it('rejects on missing run', () => {
    const db = makeDatabase()
    expectTeamError(
      () => updateWorkflowRunStateRow(db.connection, {
        runId: 'missing', state: 'running', at: '2026-01-01T00:00:00.000Z',
      }),
      'workflowRunNotFound',
    )
  })
})

// ── updateWorkflowRunStepRow ──────────────────────────────────────────────

describe('updateWorkflowRunStepRow', () => {
  it('updates step state and output', () => {
    const db = makeDatabase()
    const wfId = setupWorkflow(db)
    const run = createWorkflowRunRow(db.connection, {
      id: 'run-1', teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}', steps: makeSteps(), at: '2026-01-01T00:00:00.000Z',
    })
    const stepId = run.steps[0].id
    const updated = updateWorkflowRunStepRow(db.connection, {
      stepId,
      state: 'completed',
      outputSummary: 'Built the project successfully',
      outputRef: 'file:///workspace/build.log',
      endedAt: '2026-01-01T11:00:00.000Z',
      at: '2026-01-01T11:00:00.000Z',
    })
    expect(updated.state).toBe('completed')
    expect(updated.outputSummary).toBe('Built the project successfully')
    expect(updated.outputRef).toBe('file:///workspace/build.log')
    expect(updated.endedAt).toBe('2026-01-01T11:00:00.000Z')
  })

  it('updates step to running with startedAt', () => {
    const db = makeDatabase()
    const wfId = setupWorkflow(db)
    const run = createWorkflowRunRow(db.connection, {
      id: 'run-1', teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}', steps: makeSteps(), at: '2026-01-01T00:00:00.000Z',
    })
    const updated = updateWorkflowRunStepRow(db.connection, {
      stepId: run.steps[0].id,
      state: 'running',
      startedAt: '2026-01-01T10:00:00.000Z',
      at: '2026-01-01T10:00:00.000Z',
    })
    expect(updated.state).toBe('running')
    expect(updated.startedAt).toBe('2026-01-01T10:00:00.000Z')
  })

  it('updates step to awaiting_approval', () => {
    const db = makeDatabase()
    const wfId = setupWorkflow(db)
    const run = createWorkflowRunRow(db.connection, {
      id: 'run-1', teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}', steps: makeSteps(), at: '2026-01-01T00:00:00.000Z',
    })
    const updated = updateWorkflowRunStepRow(db.connection, {
      stepId: run.steps[1].id, // approval step
      state: 'awaiting_approval',
      startedAt: '2026-01-01T12:00:00.000Z',
      at: '2026-01-01T12:00:00.000Z',
    })
    expect(updated.state).toBe('awaiting_approval')
  })

  it('updates approval response', () => {
    const db = makeDatabase()
    const wfId = setupWorkflow(db)
    const run = createWorkflowRunRow(db.connection, {
      id: 'run-1', teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}', steps: makeSteps(), at: '2026-01-01T00:00:00.000Z',
    })
    const updated = updateWorkflowRunStepRow(db.connection, {
      stepId: run.steps[1].id,
      state: 'approved',
      approvalResponse: 'LGTM',
      endedAt: '2026-01-01T13:00:00.000Z',
      at: '2026-01-01T13:00:00.000Z',
    })
    expect(updated.state).toBe('approved')
    expect(updated.approvalResponse).toBe('LGTM')
  })

  it('updates assignmentId on a teammate step', () => {
    const db = makeDatabase()
    const wfId = setupWorkflow(db)
    const run = createWorkflowRunRow(db.connection, {
      id: 'run-1', teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}', steps: makeSteps(), at: '2026-01-01T00:00:00.000Z',
    })
    const updated = updateWorkflowRunStepRow(db.connection, {
      stepId: run.steps[0].id,
      state: 'running',
      assignmentId: 'asg-1',
      startedAt: '2026-01-01T10:00:00.000Z',
      at: '2026-01-01T10:00:00.000Z',
    })
    expect(updated.assignmentId).toBe('asg-1')
  })

  it('updates step to failed with failReason', () => {
    const db = makeDatabase()
    const wfId = setupWorkflow(db)
    const run = createWorkflowRunRow(db.connection, {
      id: 'run-1', teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}', steps: makeSteps(), at: '2026-01-01T00:00:00.000Z',
    })
    const updated = updateWorkflowRunStepRow(db.connection, {
      stepId: run.steps[0].id,
      state: 'failed',
      failReason: 'engine error',
      endedAt: '2026-01-01T11:00:00.000Z',
      at: '2026-01-01T11:00:00.000Z',
    })
    expect(updated.state).toBe('failed')
    expect(updated.failReason).toBe('engine error')
  })
})

// ── 持久化恢复 ──────────────────────────────────────────────────────────────

describe('persistence', () => {
  it('survives database close and reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spacecode-wf-run-persist-'))
    tempDirs.push(dir)
    const db1 = openTeamDatabase({ userDataDir: dir })
    const wfId = setupWorkflow(db1)
    createWorkflowRunRow(db1.connection, {
      id: 'run-1', teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{"name":"test"}', steps: makeSteps(), at: '2026-01-01T00:00:00.000Z',
    })
    db1.close()

    const db2 = openTeamDatabase({ userDataDir: dir })
    openDatabases.push(db2)
    const run = getWorkflowRunRow(db2.connection, 'run-1')
    expect(run).not.toBeNull()
    expect(run!.snapshotJson).toBe('{"name":"test"}')
    expect(run!.steps).toHaveLength(3)
    expect(run!.steps[0].kind).toBe('teammate')
    expect(run!.steps[0].teammateId).toBe('tm-1')
  })
})

// ── isWorkflowRunIdValue ───────────────────────────────────────────────────

describe('isWorkflowRunIdValue', () => {
  it('accepts a valid id', () => {
    expect(isWorkflowRunIdValue('run-1')).toBe(true)
  })

  it('rejects empty string', () => {
    expect(isWorkflowRunIdValue('')).toBe(false)
  })

  it('rejects non-string', () => {
    expect(isWorkflowRunIdValue(42)).toBe(false)
    expect(isWorkflowRunIdValue(null)).toBe(false)
  })
})
