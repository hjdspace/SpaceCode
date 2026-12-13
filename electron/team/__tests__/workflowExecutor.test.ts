// @vitest-environment node
/**
 * Workflow Executor 测试（PA-22 #151）。
 *
 * 测试接缝：WorkflowExecutor 的公开行为 —— 通过注入假 StepRunner 和假时钟，
 * 验证顺序推进、摘要与引用传递、审批无限等待、Run 快照、停止与重试。
 * 不打真实数据库或引擎进程。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import {
  createWorkflowRow,
  normalizeWorkflowSteps,
  type NormalizedWorkflowStep,
} from '../workflows'
import {
  createWorkflowRunRow,
  getWorkflowRunRow,
} from '../workflowRuns'
import {
  createWorkflowExecutor,
  type StepRunResult,
  type WorkflowExecutorHooks,
} from '../workflowExecutor'
import { TeamDomainError } from '../errors'
import type { WorkflowGraph } from '@/shared/channels/team'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-wf-exec-test-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return db
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

// ── 假 StepRunner ─────────────────────────────────────────────────────────

/**
 * 假 StepRunner：按步骤 position 返回预设结果。
 * 记录每步收到的上下文（用于验证摘要与引用传递）。
 */
interface FakeStepRunner {
  calls: Array<{
    runId: string
    stepPosition: number
    teammateId: string | null
    instruction: string
    previousSummary: string | null
    previousRef: string | null
  }>
  results: Map<number, StepRunResult>
}

function makeFakeStepRunner(
  resultsByPosition: Record<number, StepRunResult>,
): FakeStepRunner & WorkflowExecutorHooks['runStep'] {
  const calls: FakeStepRunner['calls'] = []
  const results = new Map<number, StepRunResult>(
    Object.entries(resultsByPosition).map(([k, v]) => [Number(k), v]),
  )
  const fn = async (params: {
    runId: string
    stepPosition: number
    teammateId: string | null
    instruction: string
    previousSummary: string | null
    previousRef: string | null
  }): Promise<StepRunResult> => {
    calls.push(params)
    const result = results.get(params.stepPosition)
    if (!result) throw new Error(`no fake result for step ${params.stepPosition}`)
    return result
  }
  return Object.assign(fn, { calls, results }) as FakeStepRunner & WorkflowExecutorHooks['runStep']
}

function makeSuccessResult(summary: string, ref = 'ref://output'): StepRunResult {
  return { status: 'completed', outputSummary: summary, outputRef: ref }
}

function makeFailedResult(reason: string): StepRunResult {
  return { status: 'failed', failReason: reason }
}

// ── 辅助 ──────────────────────────────────────────────────────────────────

function setupThreeStepWorkflow(db: TeamDatabase): string {
  const steps = normalizeWorkflowSteps([
    { kind: 'teammate', teammateId: 'tm-1', instruction: 'Build the project' },
    { kind: 'approval', instruction: 'Review the work' },
    { kind: 'teammate', teammateId: 'tm-2', instruction: 'Deploy to production' },
  ])
  return createWorkflowRow(db.connection, {
    id: 'wf-1',
    teamId: 'team-1',
    name: 'Release Pipeline',
    steps,
    at: '2026-01-01T00:00:00.000Z',
  }).id
}

function startRun(db: TeamDatabase, wfId: string, runId = 'run-1'): string {
  const steps: NormalizedWorkflowStep[] = normalizeWorkflowSteps([
    { kind: 'teammate', teammateId: 'tm-1', instruction: 'Build the project' },
    { kind: 'approval', instruction: 'Review the work' },
    { kind: 'teammate', teammateId: 'tm-2', instruction: 'Deploy to production' },
  ])
  createWorkflowRunRow(db.connection, {
    id: runId,
    teamId: 'team-1',
    workflowId: wfId,
    snapshotJson: JSON.stringify({ name: 'Release Pipeline' }),
    steps,
    at: '2026-01-01T10:00:00.000Z',
  })
  return runId
}

// ── 顺序推进 ──────────────────────────────────────────────────────────────

describe('WorkflowExecutor - sequential execution', () => {
  it('runs three teammate steps in order and completes', async () => {
    const db = makeDatabase()
    const wfId = createWorkflowRow(db.connection, {
      id: 'wf-1', teamId: 'team-1', name: 'Three Steps',
      steps: normalizeWorkflowSteps([
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'Step 1' },
        { kind: 'teammate', teammateId: 'tm-2', instruction: 'Step 2' },
        { kind: 'teammate', teammateId: 'tm-3', instruction: 'Step 3' },
      ]),
      at: '2026-01-01T00:00:00.000Z',
    }).id

    const runId = 'run-1'
    const steps = normalizeWorkflowSteps([
      { kind: 'teammate', teammateId: 'tm-1', instruction: 'Step 1' },
      { kind: 'teammate', teammateId: 'tm-2', instruction: 'Step 2' },
      { kind: 'teammate', teammateId: 'tm-3', instruction: 'Step 3' },
    ])
    createWorkflowRunRow(db.connection, {
      id: runId, teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}', steps, at: '2026-01-01T10:00:00.000Z',
    })

    const fakeRunner = makeFakeStepRunner({
      0: makeSuccessResult('Built successfully', 'ref://build'),
      1: makeSuccessResult('Tested successfully', 'ref://test'),
      2: makeSuccessResult('Deployed successfully', 'ref://deploy'),
    })

    const executor = createWorkflowExecutor({
      db: db.connection,
      now: () => new Date('2026-01-01T10:00:00.000Z'),
      hooks: { runStep: fakeRunner },
    })

    await executor.start(runId)

    const run = getWorkflowRunRow(db.connection, runId)!
    expect(run.state).toBe('completed')
    expect(run.currentStep).toBe(2) // last step position
    expect(run.steps[0].state).toBe('completed')
    expect(run.steps[0].outputSummary).toBe('Built successfully')
    expect(run.steps[1].state).toBe('completed')
    expect(run.steps[1].outputSummary).toBe('Tested successfully')
    expect(run.steps[2].state).toBe('completed')
    expect(run.steps[2].outputSummary).toBe('Deployed successfully')
  })

  it('passes previous step summary and reference to next step', async () => {
    const db = makeDatabase()
    const wfId = createWorkflowRow(db.connection, {
      id: 'wf-1', teamId: 'team-1', name: 'Two Steps',
      steps: normalizeWorkflowSteps([
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'First' },
        { kind: 'teammate', teammateId: 'tm-2', instruction: 'Second' },
      ]),
      at: '2026-01-01T00:00:00.000Z',
    }).id

    const runId = 'run-1'
    const steps = normalizeWorkflowSteps([
      { kind: 'teammate', teammateId: 'tm-1', instruction: 'First' },
      { kind: 'teammate', teammateId: 'tm-2', instruction: 'Second' },
    ])
    createWorkflowRunRow(db.connection, {
      id: runId, teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}', steps, at: '2026-01-01T10:00:00.000Z',
    })

    const fakeRunner = makeFakeStepRunner({
      0: makeSuccessResult('First summary', 'ref://first'),
      1: makeSuccessResult('Second summary', 'ref://second'),
    })

    const executor = createWorkflowExecutor({
      db: db.connection,
      now: () => new Date('2026-01-01T10:00:00.000Z'),
      hooks: { runStep: fakeRunner },
    })

    await executor.start(runId)

    // 第一步不应收到前一步摘要
    expect(fakeRunner.calls[0].previousSummary).toBeNull()
    expect(fakeRunner.calls[0].previousRef).toBeNull()
    // 第二步应收到第一步的摘要与引用
    expect(fakeRunner.calls[1].previousSummary).toBe('First summary')
    expect(fakeRunner.calls[1].previousRef).toBe('ref://first')
  })

  it('stops on first failed step', async () => {
    const db = makeDatabase()
    const wfId = createWorkflowRow(db.connection, {
      id: 'wf-1', teamId: 'team-1', name: 'Fail Early',
      steps: normalizeWorkflowSteps([
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'Fail' },
        { kind: 'teammate', teammateId: 'tm-2', instruction: 'Never runs' },
      ]),
      at: '2026-01-01T00:00:00.000Z',
    }).id

    const runId = 'run-1'
    const steps = normalizeWorkflowSteps([
      { kind: 'teammate', teammateId: 'tm-1', instruction: 'Fail' },
      { kind: 'teammate', teammateId: 'tm-2', instruction: 'Never runs' },
    ])
    createWorkflowRunRow(db.connection, {
      id: runId, teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}', steps, at: '2026-01-01T10:00:00.000Z',
    })

    const fakeRunner = makeFakeStepRunner({
      0: makeFailedResult('engine crashed'),
    })

    const executor = createWorkflowExecutor({
      db: db.connection,
      now: () => new Date('2026-01-01T10:00:00.000Z'),
      hooks: { runStep: fakeRunner },
    })

    await executor.start(runId)

    const run = getWorkflowRunRow(db.connection, runId)!
    expect(run.state).toBe('failed')
    expect(run.failReason).toBe('engine crashed')
    expect(run.steps[0].state).toBe('failed')
    expect(run.steps[0].failReason).toBe('engine crashed')
    expect(run.steps[1].state).toBe('pending') // never started
  })
})

// ── 审批暂停 ──────────────────────────────────────────────────────────────

describe('WorkflowExecutor - approval pause', () => {
  it('pauses at approval step and waits for approval', async () => {
    const db = makeDatabase()
    const wfId = setupThreeStepWorkflow(db)
    const runId = startRun(db, wfId)

    const fakeRunner = makeFakeStepRunner({
      0: makeSuccessResult('Built OK', 'ref://build'),
    })

    const executor = createWorkflowExecutor({
      db: db.connection,
      now: () => new Date('2026-01-01T10:00:00.000Z'),
      hooks: { runStep: fakeRunner },
    })

    await executor.start(runId)

    const run = getWorkflowRunRow(db.connection, runId)!
    expect(run.state).toBe('awaiting_approval')
    expect(run.currentStep).toBe(1) // approval step is at position 1
    expect(run.steps[0].state).toBe('completed')
    expect(run.steps[1].state).toBe('awaiting_approval')
    expect(run.steps[2].state).toBe('pending')
  })

  it('resumes after approval and completes', async () => {
    const db = makeDatabase()
    const wfId = setupThreeStepWorkflow(db)
    const runId = startRun(db, wfId)

    let step2Called = false
    const fakeRunner = makeFakeStepRunner({
      0: makeSuccessResult('Built OK', 'ref://build'),
      2: makeSuccessResult('Deployed', 'ref://deploy'),
    })

    const executor = createWorkflowExecutor({
      db: db.connection,
      now: () => new Date('2026-01-01T10:00:00.000Z'),
      hooks: {
        runStep: async (params) => {
          if (params.stepPosition === 2) step2Called = true
          return fakeRunner(params)
        },
      },
    })

    // Start: runs step 0, pauses at approval step 1
    await executor.start(runId)
    expect(getWorkflowRunRow(db.connection, runId)!.state).toBe('awaiting_approval')

    // Approve: should resume and run step 2
    await executor.approve(runId, 'approved', 'LGTM')

    const run = getWorkflowRunRow(db.connection, runId)!
    expect(run.state).toBe('completed')
    expect(run.steps[1].state).toBe('approved')
    expect(run.steps[1].approvalResponse).toBe('LGTM')
    expect(run.steps[2].state).toBe('completed')
    expect(step2Called).toBe(true)

    // Step 2 should have received step 0's summary (not step 1's, since step 1 is approval)
    expect(fakeRunner.calls[1].previousSummary).toBe('Built OK')
    expect(fakeRunner.calls[1].previousRef).toBe('ref://build')
  })

  it('stops after rejection', async () => {
    const db = makeDatabase()
    const wfId = setupThreeStepWorkflow(db)
    const runId = startRun(db, wfId)

    const fakeRunner = makeFakeStepRunner({
      0: makeSuccessResult('Built OK', 'ref://build'),
    })

    const executor = createWorkflowExecutor({
      db: db.connection,
      now: () => new Date('2026-01-01T10:00:00.000Z'),
      hooks: { runStep: fakeRunner },
    })

    await executor.start(runId)
    await executor.approve(runId, 'rejected', 'Not good enough')

    const run = getWorkflowRunRow(db.connection, runId)!
    expect(run.state).toBe('stopped')
    expect(run.failReason).toBe('approval rejected')
    expect(run.steps[1].state).toBe('rejected')
    expect(run.steps[1].approvalResponse).toBe('Not good enough')
    expect(run.steps[2].state).toBe('skipped')
  })
})

// ── 停止 ──────────────────────────────────────────────────────────────────

describe('WorkflowExecutor - stop', () => {
  it('stops a running workflow', async () => {
    const db = makeDatabase()
    const wfId = createWorkflowRow(db.connection, {
      id: 'wf-1', teamId: 'team-1', name: 'Long',
      steps: normalizeWorkflowSteps([
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'Work' },
      ]),
      at: '2026-01-01T00:00:00.000Z',
    }).id

    const runId = 'run-1'
    const steps = normalizeWorkflowSteps([
      { kind: 'teammate', teammateId: 'tm-1', instruction: 'Work' },
    ])
    createWorkflowRunRow(db.connection, {
      id: runId, teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}', steps, at: '2026-01-01T10:00:00.000Z',
    })

    // Step runner that resolves after stop is called (via abort signal)
    const executor = createWorkflowExecutor({
      db: db.connection,
      now: () => new Date('2026-01-01T10:00:00.000Z'),
      hooks: {
        runStep: (params) =>
          new Promise<StepRunResult>((resolve) => {
            // If the run gets stopped, resolve as failed
            const checkStopped = () => {
              const r = getWorkflowRunRow(db.connection, params.runId)
              if (r?.state === 'stopped') {
                resolve({ status: 'failed', failReason: 'stopped' })
              } else {
                setTimeout(checkStopped, 10)
              }
            }
            checkStopped()
          }),
      },
    })

    // Start in background
    const startPromise = executor.start(runId)
    // Give it a moment to start
    await new Promise((r) => setTimeout(r, 30))

    // Stop while running
    await executor.stop(runId, 'user stopped')

    // The start promise should resolve (not hang)
    await startPromise

    const run = getWorkflowRunRow(db.connection, runId)!
    expect(run.state).toBe('stopped')
    expect(run.failReason).toBe('user stopped')
  })
})

// ── 重试 ──────────────────────────────────────────────────────────────────

describe('WorkflowExecutor - retry', () => {
  it('retries from the failed step', async () => {
    const db = makeDatabase()
    const wfId = createWorkflowRow(db.connection, {
      id: 'wf-1', teamId: 'team-1', name: 'Retry',
      steps: normalizeWorkflowSteps([
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'Step 1' },
        { kind: 'teammate', teammateId: 'tm-2', instruction: 'Step 2' },
      ]),
      at: '2026-01-01T00:00:00.000Z',
    }).id

    const runId = 'run-1'
    const steps = normalizeWorkflowSteps([
      { kind: 'teammate', teammateId: 'tm-1', instruction: 'Step 1' },
      { kind: 'teammate', teammateId: 'tm-2', instruction: 'Step 2' },
    ])
    createWorkflowRunRow(db.connection, {
      id: runId, teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}', steps, at: '2026-01-01T10:00:00.000Z',
    })

    let callCount = 0
    const executor = createWorkflowExecutor({
      db: db.connection,
      now: () => new Date('2026-01-01T10:00:00.000Z'),
      hooks: {
        runStep: async () => {
          callCount++
          if (callCount === 1) return makeFailedResult('first attempt failed')
          return makeSuccessResult('succeeded on retry', 'ref://retry')
        },
      },
    })

    // First attempt fails
    await executor.start(runId)
    expect(getWorkflowRunRow(db.connection, runId)!.state).toBe('failed')

    // Retry should succeed
    await executor.retry(runId)
    const run = getWorkflowRunRow(db.connection, runId)!
    expect(run.state).toBe('completed')
    expect(run.steps[0].state).toBe('completed')
    expect(run.steps[0].outputSummary).toBe('succeeded on retry')
    expect(run.steps[1].state).toBe('completed')
  })

  it('retries from approval step when rejected', async () => {
    const db = makeDatabase()
    const wfId = setupThreeStepWorkflow(db)
    const runId = startRun(db, wfId)

    let step2CallCount = 0
    const executor = createWorkflowExecutor({
      db: db.connection,
      now: () => new Date('2026-01-01T10:00:00.000Z'),
      hooks: {
        runStep: async (params) => {
          if (params.stepPosition === 0) return makeSuccessResult('Built OK', 'ref://build')
          if (params.stepPosition === 2) {
            step2CallCount++
            return makeSuccessResult('Deployed', 'ref://deploy')
          }
          throw new Error('unexpected step')
        },
      },
    })

    // Start and reject
    await executor.start(runId)
    await executor.approve(runId, 'rejected', 'Not good')
    expect(getWorkflowRunRow(db.connection, runId)!.state).toBe('stopped')

    // Retry from the approval step
    await executor.retry(runId)

    const run = getWorkflowRunRow(db.connection, runId)!
    expect(run.state).toBe('awaiting_approval')
    expect(run.steps[1].state).toBe('awaiting_approval')
    expect(step2CallCount).toBe(0) // step 2 not run yet

    // Approve this time
    await executor.approve(runId, 'approved', 'LGTM now')
    const finalRun = getWorkflowRunRow(db.connection, runId)!
    expect(finalRun.state).toBe('completed')
    expect(step2CallCount).toBe(1)
  })

  it('rejects retry on a completed run', async () => {
    const db = makeDatabase()
    const wfId = createWorkflowRow(db.connection, {
      id: 'wf-1', teamId: 'team-1', name: 'Done',
      steps: normalizeWorkflowSteps([
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'Work' },
      ]),
      at: '2026-01-01T00:00:00.000Z',
    }).id

    const runId = 'run-1'
    createWorkflowRunRow(db.connection, {
      id: runId, teamId: 'team-1', workflowId: wfId,
      snapshotJson: '{}',
      steps: normalizeWorkflowSteps([{ kind: 'teammate', teammateId: 'tm-1', instruction: 'Work' }]),
      at: '2026-01-01T10:00:00.000Z',
    })

    const executor = createWorkflowExecutor({
      db: db.connection,
      now: () => new Date('2026-01-01T10:00:00.000Z'),
      hooks: {
        runStep: async () => makeSuccessResult('done'),
      },
    })

    await executor.start(runId)
    expect(getWorkflowRunRow(db.connection, runId)!.state).toBe('completed')

    await expect(executor.retry(runId)).rejects.toThrow(TeamDomainError)
  })
})

// ── Run 快照 ──────────────────────────────────────────────────────────────

describe('WorkflowExecutor - definition snapshot', () => {
  it('run uses snapshot from start time, not current definition', async () => {
    const db = makeDatabase()
    const wfId = createWorkflowRow(db.connection, {
      id: 'wf-1', teamId: 'team-1', name: 'Original',
      steps: normalizeWorkflowSteps([
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'Original instruction' },
      ]),
      at: '2026-01-01T00:00:00.000Z',
    }).id

    const runId = 'run-1'
    const originalSteps = normalizeWorkflowSteps([
      { kind: 'teammate', teammateId: 'tm-1', instruction: 'Original instruction' },
    ])
    createWorkflowRunRow(db.connection, {
      id: runId, teamId: 'team-1', workflowId: wfId,
      snapshotJson: JSON.stringify({ name: 'Original', steps: [{ kind: 'teammate', teammateId: 'tm-1', instruction: 'Original instruction' }] }),
      steps: originalSteps,
      at: '2026-01-01T10:00:00.000Z',
    })

    // Now update the workflow definition
    createWorkflowRow(db.connection, {
      id: 'wf-2', teamId: 'team-1', name: 'Updated',
      steps: normalizeWorkflowSteps([
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'Updated instruction' },
      ]),
      at: '2026-01-02T00:00:00.000Z',
    })

    const fakeRunner = makeFakeStepRunner({
      0: makeSuccessResult('done'),
    })

    const executor = createWorkflowExecutor({
      db: db.connection,
      now: () => new Date('2026-01-01T10:00:00.000Z'),
      hooks: { runStep: fakeRunner },
    })

    await executor.start(runId)

    // The run should use the original instruction, not any updated version
    expect(fakeRunner.calls[0].instruction).toBe('Original instruction')
  })

  it('executes graph nodes topologically and skips the unmatched condition branch', async () => {
    const db = makeDatabase()
    const graph: WorkflowGraph = {
      nodes: [
        { id: 'input', kind: 'prompt', at: { x: 0, y: 0 }, fields: { text: 'Check the value' } },
        { id: 'check', kind: 'condition', at: { x: 400, y: 0 }, fields: { rule: 'value is below limit' } },
        { id: 'yes', kind: 'output', at: { x: 800, y: -100 }, fields: { target: 'notify' } },
        { id: 'no', kind: 'output', at: { x: 800, y: 100 }, fields: { target: 'notify' } },
      ],
      edges: [
        { id: 'input-check', from: 'input', to: 'check', type: 'text' },
        { id: 'check-yes', from: 'check', to: 'yes', type: 'text', branch: 'yes' },
        { id: 'check-no', from: 'check', to: 'no', type: 'text', branch: 'no' },
      ],
      strokes: [],
    }
    const workflow = createWorkflowRow(db.connection, {
      id: 'wf-graph-run', teamId: 'team-1', name: 'Graph conditions', steps: [], graph,
      at: '2026-01-01T00:00:00.000Z',
    })
    const calls: string[] = []
    const runId = 'graph-run-1'
    createWorkflowRunRow(db.connection, {
      id: runId,
      teamId: 'team-1',
      workflowId: workflow.id,
      snapshotJson: JSON.stringify({ graph, graphRuntime: true, steps: [] }),
      steps: [],
      at: '2026-01-01T10:00:00.000Z',
    })
    const executor = createWorkflowExecutor({
      db: db.connection,
      hooks: {
        runStep: async () => makeSuccessResult('unused'),
        runNode: async ({ node }) => {
          calls.push(node.id)
          return { status: 'completed', outputSummary: node.kind === 'condition' ? 'no' : node.id }
        },
      },
    })

    await executor.start(runId)
    const run = getWorkflowRunRow(db.connection, runId)!
    expect(run.state).toBe('completed')
    expect(calls).toEqual(['check', 'no'])
    expect(run.graphNodes.find((node) => node.nodeId === 'yes')?.state).toBe('skipped')
    expect(run.graphNodes.find((node) => node.nodeId === 'no')?.state).toBe('completed')
  })
})
