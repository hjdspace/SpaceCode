// @vitest-environment node
/**
 * Workflow Run 命令门面集成测试（PA-22 #151）。
 *
 * 测试通过 TeamService.executeAsync 发送 workflow run 命令，验证端到端行为：
 * 启动运行、暂停审批、回答审批、停止、重试、列表、详情，以及错误码。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService } from '../service'
import { TeamDomainError } from '../errors'
import type { WorkflowRunSummary } from '@/shared/channels/team'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeService(stepRunner?: (params: {
  runId: string
  stepPosition: number
  teammateId: string
  instruction: string
  previousSummary: string | null
  previousRef: string | null
}) => Promise<{ status: 'completed' | 'failed'; outputSummary?: string; outputRef?: string; failReason?: string }>) {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-wf-run-svc-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return createTeamService({
    db,
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    newWorkflowId: () => 'wf-test-1',
    newWorkflowRunId: () => 'run-test-1',
    stepRunner,
  })
}

function expectTeamError(promiseOrFn: (() => unknown) | Promise<unknown>, code: string): Promise<void> {
  if (typeof promiseOrFn === 'function') {
    try {
      promiseOrFn()
    } catch (err) {
      expect(err).toBeInstanceOf(TeamDomainError)
      expect((err as TeamDomainError).code).toBe(code)
      return Promise.resolve()
    }
    throw new Error(`expected TeamDomainError(${code})`)
  }
  return promiseOrFn.then(
    () => { throw new Error(`expected TeamDomainError(${code})`) },
    (err) => {
      expect(err).toBeInstanceOf(TeamDomainError)
      expect((err as TeamDomainError).code).toBe(code)
    },
  )
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('workflow run commands through TeamService', () => {
  it('starts a workflow run and it completes when stepRunner is injected', async () => {
    const service = makeService(async () => ({
      status: 'completed' as const,
      outputSummary: 'done',
      outputRef: 'ref://output',
    }))

    // Create a workflow first
    service.execute({
      type: 'team.workflow.create',
      name: 'Test WF',
      steps: [
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'Do work' },
      ],
    })

    const run = await service.executeAsync({
      type: 'team.workflow.run',
      workflowId: 'wf-test-1',
    }) as WorkflowRunSummary

    expect(run.id).toBe('run-test-1')
    expect(run.workflowId).toBe('wf-test-1')
    expect(run.state).toBe('completed')
    expect(run.steps).toHaveLength(1)
    expect(run.steps[0].state).toBe('completed')
    expect(run.steps[0].outputSummary).toBe('done')
  })

  it('pauses at approval step and resumes after approval', async () => {
    const service = makeService(async () => ({
      status: 'completed' as const,
      outputSummary: 'built',
      outputRef: 'ref://build',
    }))

    service.execute({
      type: 'team.workflow.create',
      name: 'Approval WF',
      steps: [
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'Build' },
        { kind: 'approval', instruction: 'Approve?' },
        { kind: 'teammate', teammateId: 'tm-2', instruction: 'Deploy' },
      ],
    })

    // Start run - should pause at approval
    const run = await service.executeAsync({
      type: 'team.workflow.run',
      workflowId: 'wf-test-1',
    }) as WorkflowRunSummary

    expect(run.state).toBe('awaiting_approval')
    expect(run.currentStep).toBe(1)
    expect(run.steps[0].state).toBe('completed')
    expect(run.steps[1].state).toBe('awaiting_approval')

    // Approve - should complete
    const approved = await service.executeAsync({
      type: 'team.workflow.run.approve',
      runId: 'run-test-1',
      response: 'approved',
      note: 'LGTM',
    }) as WorkflowRunSummary

    expect(approved.state).toBe('completed')
    expect(approved.steps[1].state).toBe('approved')
    expect(approved.steps[1].approvalResponse).toBe('LGTM')
    expect(approved.steps[2].state).toBe('completed')
  })

  it('stops after rejection', async () => {
    const service = makeService(async () => ({
      status: 'completed' as const,
      outputSummary: 'built',
      outputRef: 'ref://build',
    }))

    service.execute({
      type: 'team.workflow.create',
      name: 'Reject WF',
      steps: [
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'Build' },
        { kind: 'approval', instruction: 'Approve?' },
        { kind: 'teammate', teammateId: 'tm-2', instruction: 'Deploy' },
      ],
    })

    await service.executeAsync({
      type: 'team.workflow.run',
      workflowId: 'wf-test-1',
    })

    const rejected = await service.executeAsync({
      type: 'team.workflow.run.approve',
      runId: 'run-test-1',
      response: 'rejected',
      note: 'Not good',
    }) as WorkflowRunSummary

    expect(rejected.state).toBe('stopped')
    expect(rejected.failReason).toBe('approval rejected')
    expect(rejected.steps[1].state).toBe('rejected')
    expect(rejected.steps[2].state).toBe('skipped')
  })

  it('retries from failed step', async () => {
    let callCount = 0
    const service = makeService(async () => {
      callCount++
      if (callCount <= 1) return { status: 'failed' as const, failReason: 'first attempt' }
      return { status: 'completed' as const, outputSummary: 'ok', outputRef: 'ref' }
    })

    service.execute({
      type: 'team.workflow.create',
      name: 'Retry WF',
      steps: [
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'Work' },
      ],
    })

    const run1 = await service.executeAsync({
      type: 'team.workflow.run',
      workflowId: 'wf-test-1',
    }) as WorkflowRunSummary
    expect(run1.state).toBe('failed')

    const run2 = await service.executeAsync({
      type: 'team.workflow.run.retry',
      runId: 'run-test-1',
    }) as WorkflowRunSummary
    expect(run2.state).toBe('completed')
  })

  it('lists runs via execute command', async () => {
    const service = makeService(async () => ({
      status: 'completed' as const,
      outputSummary: 'done',
      outputRef: 'ref',
    }))

    service.execute({
      type: 'team.workflow.create',
      name: 'List WF',
      steps: [{ kind: 'teammate', teammateId: 'tm-1', instruction: 'Work' }],
    })

    await service.executeAsync({
      type: 'team.workflow.run',
      workflowId: 'wf-test-1',
    })

    const runs = service.execute({
      type: 'team.workflow.run.list',
      workflowId: 'wf-test-1',
    }) as WorkflowRunSummary[]

    expect(runs).toHaveLength(1)
    expect(runs[0].state).toBe('completed')
  })

  it('reads run detail via execute command', async () => {
    const service = makeService(async () => ({
      status: 'completed' as const,
      outputSummary: 'done',
      outputRef: 'ref',
    }))

    service.execute({
      type: 'team.workflow.create',
      name: 'Detail WF',
      steps: [{ kind: 'teammate', teammateId: 'tm-1', instruction: 'Work' }],
    })

    await service.executeAsync({
      type: 'team.workflow.run',
      workflowId: 'wf-test-1',
    })

    const detail = service.execute({
      type: 'team.workflow.run.detail',
      runId: 'run-test-1',
    }) as WorkflowRunSummary

    expect(detail.id).toBe('run-test-1')
    expect(detail.state).toBe('completed')
  })

  it('rejects run on missing workflow', async () => {
    const service = makeService()
    await expectTeamError(
      service.executeAsync({ type: 'team.workflow.run', workflowId: 'missing' }),
      'workflowNotFound',
    )
  })

  it('rejects approve on non-awaiting run', async () => {
    const service = makeService(async () => ({
      status: 'completed' as const,
      outputSummary: 'done',
      outputRef: 'ref',
    }))

    service.execute({
      type: 'team.workflow.create',
      name: 'WF',
      steps: [{ kind: 'teammate', teammateId: 'tm-1', instruction: 'Work' }],
    })

    await service.executeAsync({ type: 'team.workflow.run', workflowId: 'wf-test-1' })

    await expectTeamError(
      service.executeAsync({
        type: 'team.workflow.run.approve',
        runId: 'run-test-1',
        response: 'approved',
      }),
      'invalidWorkflowRunState',
    )
  })

  it('rejects invalid approval response', async () => {
    const service = makeService(async () => ({
      status: 'completed' as const,
      outputSummary: 'built',
      outputRef: 'ref',
    }))

    service.execute({
      type: 'team.workflow.create',
      name: 'WF',
      steps: [
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'Build' },
        { kind: 'approval', instruction: 'Approve?' },
      ],
    })

    await service.executeAsync({ type: 'team.workflow.run', workflowId: 'wf-test-1' })

    await expectTeamError(
      service.executeAsync({
        type: 'team.workflow.run.approve',
        runId: 'run-test-1',
        response: 'maybe',
      }),
      'invalidApprovalResponse',
    )
  })

  it('creates run record without executing when no stepRunner', async () => {
    const service = makeService() // no stepRunner

    service.execute({
      type: 'team.workflow.create',
      name: 'No Runner',
      steps: [{ kind: 'teammate', teammateId: 'tm-1', instruction: 'Work' }],
    })

    const run = await service.executeAsync({
      type: 'team.workflow.run',
      workflowId: 'wf-test-1',
    }) as WorkflowRunSummary

    expect(run.id).toBe('run-test-1')
    expect(run.state).toBe('pending') // not executed, stays pending
    expect(run.steps[0].state).toBe('pending')
  })

  it('broadcasts projection after run', async () => {
    const service = makeService(async () => ({
      status: 'completed' as const,
      outputSummary: 'done',
      outputRef: 'ref',
    }))

    const events: number[] = []
    service.subscribe(() => events.push(0))
    const initialCount = events.length

    service.execute({
      type: 'team.workflow.create',
      name: 'Broadcast WF',
      steps: [{ kind: 'teammate', teammateId: 'tm-1', instruction: 'Work' }],
    })

    await service.executeAsync({ type: 'team.workflow.run', workflowId: 'wf-test-1' })

    expect(events.length).toBeGreaterThan(initialCount)
  })
})
