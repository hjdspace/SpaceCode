// @vitest-environment node
/**
 * Workflow 定义与步骤 CRUD（PA-21 #150）。
 *
 * 测试只打 store 的公开行为：创建、读取、更新、删除、校验、持久化。
 * 使用真实 SQLite 临时数据库，不 mock 内部实现。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import {
  createWorkflowRow,
  deleteWorkflowRow,
  getWorkflowRow,
  listWorkflowRows,
  normalizeWorkflowState,
  normalizeWorkflowSteps,
  setWorkflowStateRow,
  updateWorkflowRow,
  isWorkflowIdValue,
  normalizeWorkflowGraph,
  type NormalizedWorkflowStep,
} from '../workflows'
import { TeamDomainError } from '../errors'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-workflow-test-'))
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
    { kind: 'teammate', teammateId: 'tm-2', modelOverride: 'claude-sonnet-4-20250514', instruction: 'Finalize' },
  ])
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

// ── normalizeWorkflowSteps ─────────────────────────────────────────────────

describe('normalizeWorkflowSteps', () => {
  it('accepts valid teammate and approval steps', () => {
    const steps = normalizeWorkflowSteps([
      { kind: 'teammate', teammateId: 'tm-1', instruction: 'Build it' },
      { kind: 'approval', instruction: 'Approve it' },
    ])
    expect(steps).toHaveLength(2)
    expect(steps[0].kind).toBe('teammate')
    expect(steps[0].teammateId).toBe('tm-1')
    expect(steps[1].kind).toBe('approval')
    expect(steps[1].teammateId).toBeNull()
  })

  it('accepts model and provider overrides on teammate steps', () => {
    const steps = normalizeWorkflowSteps([
      { kind: 'teammate', teammateId: 'tm-1', modelOverride: 'gpt-4o', providerOverride: 'openai', instruction: 'Work' },
    ])
    expect(steps[0].modelOverride).toBe('gpt-4o')
    expect(steps[0].providerOverride).toBe('openai')
  })

  it('returns null for empty/undefined overrides', () => {
    const steps = normalizeWorkflowSteps([
      { kind: 'teammate', teammateId: 'tm-1', instruction: 'Work' },
    ])
    expect(steps[0].modelOverride).toBeNull()
    expect(steps[0].providerOverride).toBeNull()
  })

  it('rejects empty steps array', () => {
    expectTeamError(() => normalizeWorkflowSteps([]), 'invalidWorkflowStep')
  })

  it('rejects too many steps', () => {
    const steps = Array.from({ length: 33 }, () => ({
      kind: 'approval' as const,
      instruction: 'step',
    }))
    const err = expectTeamError(() => normalizeWorkflowSteps(steps), 'workflowStepLimitReached')
    expect(err.params.limit).toBe(32)
  })

  it('rejects teammate step without teammateId', () => {
    expectTeamError(
      () => normalizeWorkflowSteps([{ kind: 'teammate', instruction: 'work' }]),
      'invalidWorkflowStep',
    )
  })

  it('rejects invalid step kind', () => {
    expectTeamError(
      () => normalizeWorkflowSteps([{ kind: 'magic', instruction: 'work' }]),
      'invalidWorkflowStep',
    )
  })

  it('rejects non-array input', () => {
    expectTeamError(() => normalizeWorkflowSteps(null), 'invalidWorkflowStep')
    expectTeamError(() => normalizeWorkflowSteps('not an array'), 'invalidWorkflowStep')
  })

  it('rejects invalid model override format', () => {
    expectTeamError(
      () =>
        normalizeWorkflowSteps([
          { kind: 'teammate', teammateId: 'tm-1', modelOverride: 'has spaces', instruction: 'work' },
        ]),
      'invalidWorkflowStep',
    )
  })

  it('rejects invalid provider override format', () => {
    expectTeamError(
      () =>
        normalizeWorkflowSteps([
          { kind: 'teammate', teammateId: 'tm-1', providerOverride: 'Has Spaces!', instruction: 'work' },
        ]),
      'invalidWorkflowStep',
    )
  })
})

describe('workflow graph persistence', () => {
  it('validates and persists nodes, edges, and branch metadata', () => {
    const db = makeDatabase()
    const graph = normalizeWorkflowGraph({
      nodes: [
        { id: 'trigger', kind: 'trigger', at: { x: 0, y: 20 }, fields: { trigger: 'schedule' } },
        { id: 'agent', kind: 'agent', at: { x: 440, y: 20 }, fields: { agentId: 'tm-1', task: 'Summarize' } },
        { id: 'output', kind: 'output', at: { x: 880, y: 20 }, fields: { target: 'notify' } },
      ],
      edges: [
        { id: 'e1', from: 'trigger', to: 'agent', type: 'text' },
        { id: 'e2', from: 'agent', to: 'output', type: 'text', branch: 'yes' },
      ],
      strokes: [],
    })
    const created = createWorkflowRow(db.connection, {
      id: 'wf-graph', teamId: 'team-1', name: 'Graph', steps: [], graph, at: '2026-01-01T00:00:00.000Z',
    })
    const loaded = getWorkflowRow(db.connection, created.id)
    expect(loaded?.graph).toEqual(graph)
    expect(loaded?.steps).toHaveLength(1)
    expect(loaded?.steps[0].teammateId).toBe('tm-1')
  })

  it('rejects an edge whose endpoint is missing', () => {
    expectTeamError(() => normalizeWorkflowGraph({
      nodes: [{ id: 'node', kind: 'agent', at: { x: 0, y: 0 }, fields: {} }],
      edges: [{ id: 'edge', from: 'node', to: 'missing', type: 'text' }],
      strokes: [],
    }), 'invalidWorkflowStep')
  })
})

// ── createWorkflowRow ───────────────────────────────────────────────────────

describe('createWorkflowRow', () => {
  it('creates a workflow with teammate and approval steps', () => {
    const db = makeDatabase()
    const at = '2026-01-01T00:00:00.000Z'
    const steps = makeSteps()
    const workflow = createWorkflowRow(db.connection, {
      id: 'wf-1',
      teamId: 'team-1',
      name: 'Release Pipeline',
      steps,
      at,
    })

    expect(workflow.id).toBe('wf-1')
    expect(workflow.teamId).toBe('team-1')
    expect(workflow.name).toBe('Release Pipeline')
    expect(workflow.state).toBe('active')
    expect(workflow.steps).toHaveLength(3)
    expect(workflow.steps[0].kind).toBe('teammate')
    expect(workflow.steps[0].teammateId).toBe('tm-1')
    expect(workflow.steps[0].position).toBe(0)
    expect(workflow.steps[1].kind).toBe('approval')
    expect(workflow.steps[1].position).toBe(1)
    expect(workflow.steps[2].kind).toBe('teammate')
    expect(workflow.steps[2].modelOverride).toBe('claude-sonnet-4-20250514')
    expect(workflow.steps[2].position).toBe(2)
    expect(workflow.createdAt).toBe(at)
    expect(workflow.updatedAt).toBe(at)
  })

  it('rejects empty name', () => {
    const db = makeDatabase()
    expectTeamError(
      () =>
        createWorkflowRow(db.connection, {
          id: 'wf-1',
          teamId: 'team-1',
          name: '',
          steps: makeSteps(),
          at: '2026-01-01T00:00:00.000Z',
        }),
      'invalidWorkflowName',
    )
  })

  it('rejects name that is too long', () => {
    const db = makeDatabase()
    expectTeamError(
      () =>
        createWorkflowRow(db.connection, {
          id: 'wf-1',
          teamId: 'team-1',
          name: 'x'.repeat(201),
          steps: makeSteps(),
          at: '2026-01-01T00:00:00.000Z',
        }),
      'invalidWorkflowName',
    )
  })

  it('trims whitespace from name', () => {
    const db = makeDatabase()
    const workflow = createWorkflowRow(db.connection, {
      id: 'wf-1',
      teamId: 'team-1',
      name: '  Spaced Name  ',
      steps: makeSteps(),
      at: '2026-01-01T00:00:00.000Z',
    })
    expect(workflow.name).toBe('Spaced Name')
  })
})

// ── getWorkflowRow ─────────────────────────────────────────────────────────

describe('getWorkflowRow', () => {
  it('returns null for a missing workflow', () => {
    const db = makeDatabase()
    expect(getWorkflowRow(db.connection, 'nope')).toBeNull()
  })

  it('returns the workflow with steps after create', () => {
    const db = makeDatabase()
    createWorkflowRow(db.connection, {
      id: 'wf-1',
      teamId: 'team-1',
      name: 'My Workflow',
      steps: makeSteps(),
      at: '2026-01-01T00:00:00.000Z',
    })
    const workflow = getWorkflowRow(db.connection, 'wf-1')
    expect(workflow).not.toBeNull()
    expect(workflow!.name).toBe('My Workflow')
    expect(workflow!.steps).toHaveLength(3)
  })
})

// ── listWorkflowRows ───────────────────────────────────────────────────────

describe('listWorkflowRows', () => {
  it('returns empty array for a team with no workflows', () => {
    const db = makeDatabase()
    expect(listWorkflowRows(db.connection, 'team-1')).toEqual([])
  })

  it('lists workflows for a team ordered by updated_at desc', () => {
    const db = makeDatabase()
    createWorkflowRow(db.connection, {
      id: 'wf-1',
      teamId: 'team-1',
      name: 'First',
      steps: makeSteps(),
      at: '2026-01-01T00:00:00.000Z',
    })
    createWorkflowRow(db.connection, {
      id: 'wf-2',
      teamId: 'team-1',
      name: 'Second',
      steps: makeSteps(),
      at: '2026-01-02T00:00:00.000Z',
    })
    const workflows = listWorkflowRows(db.connection, 'team-1')
    expect(workflows).toHaveLength(2)
    expect(workflows[0].name).toBe('Second')
    expect(workflows[1].name).toBe('First')
  })

  it('does not return workflows from other teams', () => {
    const db = makeDatabase()
    createWorkflowRow(db.connection, {
      id: 'wf-1',
      teamId: 'team-1',
      name: 'A',
      steps: makeSteps(),
      at: '2026-01-01T00:00:00.000Z',
    })
    createWorkflowRow(db.connection, {
      id: 'wf-2',
      teamId: 'team-2',
      name: 'B',
      steps: makeSteps(),
      at: '2026-01-01T00:00:00.000Z',
    })
    expect(listWorkflowRows(db.connection, 'team-1')).toHaveLength(1)
    expect(listWorkflowRows(db.connection, 'team-2')).toHaveLength(1)
  })
})

// ── updateWorkflowRow ──────────────────────────────────────────────────────

describe('updateWorkflowRow', () => {
  it('renames a workflow', () => {
    const db = makeDatabase()
    createWorkflowRow(db.connection, {
      id: 'wf-1',
      teamId: 'team-1',
      name: 'Old Name',
      steps: makeSteps(),
      at: '2026-01-01T00:00:00.000Z',
    })
    const updated = updateWorkflowRow(db.connection, {
      workflowId: 'wf-1',
      name: 'New Name',
      at: '2026-01-02T00:00:00.000Z',
    })
    expect(updated.name).toBe('New Name')
    expect(updated.updatedAt).toBe('2026-01-02T00:00:00.000Z')
  })

  it('replaces steps and repositions', () => {
    const db = makeDatabase()
    createWorkflowRow(db.connection, {
      id: 'wf-1',
      teamId: 'team-1',
      name: 'Workflow',
      steps: makeSteps(),
      at: '2026-01-01T00:00:00.000Z',
    })
    const newSteps = normalizeWorkflowSteps([
      { kind: 'approval', instruction: 'New approval' },
      { kind: 'teammate', teammateId: 'tm-3', instruction: 'New teammate step' },
    ])
    const updated = updateWorkflowRow(db.connection, {
      workflowId: 'wf-1',
      steps: newSteps,
      at: '2026-01-02T00:00:00.000Z',
    })
    expect(updated.steps).toHaveLength(2)
    expect(updated.steps[0].kind).toBe('approval')
    expect(updated.steps[0].instruction).toBe('New approval')
    expect(updated.steps[0].position).toBe(0)
    expect(updated.steps[1].kind).toBe('teammate')
    expect(updated.steps[1].teammateId).toBe('tm-3')
    expect(updated.steps[1].position).toBe(1)
  })

  it('rejects update on missing workflow', () => {
    const db = makeDatabase()
    expectTeamError(
      () =>
        updateWorkflowRow(db.connection, {
          workflowId: 'missing',
          name: 'New',
          at: '2026-01-01T00:00:00.000Z',
        }),
      'workflowNotFound',
    )
  })

  it('rejects invalid name on update', () => {
    const db = makeDatabase()
    createWorkflowRow(db.connection, {
      id: 'wf-1',
      teamId: 'team-1',
      name: 'Name',
      steps: makeSteps(),
      at: '2026-01-01T00:00:00.000Z',
    })
    expectTeamError(
      () =>
        updateWorkflowRow(db.connection, {
          workflowId: 'wf-1',
          name: '',
          at: '2026-01-02T00:00:00.000Z',
        }),
      'invalidWorkflowName',
    )
  })
})

// ── setWorkflowStateRow ────────────────────────────────────────────────────

describe('setWorkflowStateRow', () => {
  it('pauses an active workflow', () => {
    const db = makeDatabase()
    createWorkflowRow(db.connection, {
      id: 'wf-1',
      teamId: 'team-1',
      name: 'WF',
      steps: makeSteps(),
      at: '2026-01-01T00:00:00.000Z',
    })
    const paused = setWorkflowStateRow(db.connection, {
      workflowId: 'wf-1',
      state: 'paused',
      at: '2026-01-02T00:00:00.000Z',
    })
    expect(paused.state).toBe('paused')
  })

  it('resumes a paused workflow', () => {
    const db = makeDatabase()
    createWorkflowRow(db.connection, {
      id: 'wf-1',
      teamId: 'team-1',
      name: 'WF',
      steps: makeSteps(),
      at: '2026-01-01T00:00:00.000Z',
    })
    setWorkflowStateRow(db.connection, {
      workflowId: 'wf-1',
      state: 'paused',
      at: '2026-01-02T00:00:00.000Z',
    })
    const active = setWorkflowStateRow(db.connection, {
      workflowId: 'wf-1',
      state: 'active',
      at: '2026-01-03T00:00:00.000Z',
    })
    expect(active.state).toBe('active')
  })

  it('rejects on missing workflow', () => {
    const db = makeDatabase()
    expectTeamError(
      () =>
        setWorkflowStateRow(db.connection, {
          workflowId: 'missing',
          state: 'paused',
          at: '2026-01-01T00:00:00.000Z',
        }),
      'workflowNotFound',
    )
  })
})

// ── deleteWorkflowRow ──────────────────────────────────────────────────────

describe('deleteWorkflowRow', () => {
  it('deletes a workflow and its steps', () => {
    const db = makeDatabase()
    createWorkflowRow(db.connection, {
      id: 'wf-1',
      teamId: 'team-1',
      name: 'WF',
      steps: makeSteps(),
      at: '2026-01-01T00:00:00.000Z',
    })
    const result = deleteWorkflowRow(db.connection, 'wf-1')
    expect(result).toBe(true)
    expect(getWorkflowRow(db.connection, 'wf-1')).toBeNull()
    // Steps should be cascade-deleted
    const steps = db.connection
      .prepare('SELECT COUNT(*) AS count FROM workflow_steps WHERE workflow_id = ?')
      .get('wf-1') as { count: number }
    expect(steps.count).toBe(0)
  })

  it('rejects on missing workflow', () => {
    const db = makeDatabase()
    expectTeamError(() => deleteWorkflowRow(db.connection, 'missing'), 'workflowNotFound')
  })
})

// ── 持久化恢复 ──────────────────────────────────────────────────────────────

describe('persistence', () => {
  it('survives database close and reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spacecode-workflow-persist-'))
    tempDirs.push(dir)
    const db1 = openTeamDatabase({ userDataDir: dir })
    createWorkflowRow(db1.connection, {
      id: 'wf-1',
      teamId: 'team-1',
      name: 'Persisted',
      steps: makeSteps(),
      at: '2026-01-01T00:00:00.000Z',
    })
    db1.close()

    const db2 = openTeamDatabase({ userDataDir: dir })
    openDatabases.push(db2)
    const workflow = getWorkflowRow(db2.connection, 'wf-1')
    expect(workflow).not.toBeNull()
    expect(workflow!.name).toBe('Persisted')
    expect(workflow!.steps).toHaveLength(3)
    expect(workflow!.steps[0].kind).toBe('teammate')
    expect(workflow!.steps[0].teammateId).toBe('tm-1')
  })
})

// ── isWorkflowIdValue ───────────────────────────────────────────────────────

describe('isWorkflowIdValue', () => {
  it('accepts a valid id', () => {
    expect(isWorkflowIdValue('wf-1')).toBe(true)
  })

  it('rejects empty string', () => {
    expect(isWorkflowIdValue('')).toBe(false)
  })

  it('rejects non-string', () => {
    expect(isWorkflowIdValue(42)).toBe(false)
    expect(isWorkflowIdValue(null)).toBe(false)
  })

  it('rejects too long id', () => {
    expect(isWorkflowIdValue('x'.repeat(129))).toBe(false)
  })
})

// ── normalizeWorkflowState ───────────────────────────────────────────────

describe('normalizeWorkflowState', () => {
  it('accepts active', () => {
    expect(normalizeWorkflowState('active')).toBe('active')
  })

  it('accepts paused', () => {
    expect(normalizeWorkflowState('paused')).toBe('paused')
  })

  it('rejects invalid state', () => {
    expectTeamError(() => normalizeWorkflowState('running'), 'invalidWorkflowState')
    expectTeamError(() => normalizeWorkflowState(null), 'invalidWorkflowState')
  })
})
