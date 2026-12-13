// @vitest-environment node
/**
 * Workflow 命令门面集成测试（PA-21 #150）。
 *
 * 测试通过 TeamService.execute 发送 workflow 命令，验证端到端行为：
 * 创建、列表、详情、更新、启停、删除，以及错误码。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService } from '../service'
import { TeamDomainError } from '../errors'
import type { WorkflowSummary } from '@/shared/channels/team'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeService() {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-wf-svc-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return createTeamService({
    db,
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    newWorkflowId: () => 'wf-test-1',
  })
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

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('workflow commands through TeamService', () => {
  it('creates and reads a graph workflow over the team command interface', () => {
    const service = makeService()
    const workflow = service.execute({
      type: 'team.workflow.create',
      name: 'Graph pipeline',
      graph: {
        nodes: [
          { id: 'agent', kind: 'agent', at: { x: 120, y: 80 }, fields: { agentId: 'tm-1', task: 'Review' } },
        ],
        edges: [],
        strokes: [],
      },
    }) as WorkflowSummary

    expect(workflow.graph.nodes[0].kind).toBe('agent')
    expect(workflow.graph.nodes[0].fields.task).toBe('Review')
    const listed = service.execute({ type: 'team.workflow.list' }) as WorkflowSummary[]
    expect(listed[0].graph).toEqual(workflow.graph)
    expect(listed[0].steps[0].teammateId).toBe('tm-1')
  })

  it('creates a workflow via execute command', () => {
    const service = makeService()
    const result = service.execute({
      type: 'team.workflow.create',
      name: 'Deploy Pipeline',
      steps: [
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'Build the project' },
        { kind: 'approval', instruction: 'Approve deployment' },
        { kind: 'teammate', teammateId: 'tm-2', modelOverride: 'claude-sonnet-4-20250514', instruction: 'Deploy to prod' },
      ],
    }) as WorkflowSummary

    expect(result.id).toBe('wf-test-1')
    expect(result.name).toBe('Deploy Pipeline')
    expect(result.state).toBe('active')
    expect(result.steps).toHaveLength(3)
    expect(result.steps[0].kind).toBe('teammate')
    expect(result.steps[0].teammateId).toBe('tm-1')
    expect(result.steps[1].kind).toBe('approval')
    expect(result.steps[2].modelOverride).toBe('claude-sonnet-4-20250514')
  })

  it('lists workflows via execute command', () => {
    const service = makeService()
    service.execute({
      type: 'team.workflow.create',
      name: 'WF A',
      steps: [{ kind: 'approval', instruction: 'Step 1' }],
    })
    const list = service.execute({ type: 'team.workflow.list' }) as WorkflowSummary[]
    expect(list).toHaveLength(1)
    expect(list[0].name).toBe('WF A')
  })

  it('returns empty list for a team with no workflows', () => {
    const service = makeService()
    const list = service.execute({ type: 'team.workflow.list' }) as WorkflowSummary[]
    expect(list).toEqual([])
  })

  it('reads detail via execute command', () => {
    const service = makeService()
    const created = service.execute({
      type: 'team.workflow.create',
      name: 'Detail Test',
      steps: [{ kind: 'approval', instruction: 'Approve' }],
    }) as WorkflowSummary
    const detail = service.execute({
      type: 'team.workflow.detail',
      workflowId: created.id,
    }) as WorkflowSummary
    expect(detail.name).toBe('Detail Test')
    expect(detail.steps).toHaveLength(1)
  })

  it('updates workflow name via execute command', () => {
    const service = makeService()
    const created = service.execute({
      type: 'team.workflow.create',
      name: 'Old',
      steps: [{ kind: 'approval', instruction: 'Step' }],
    }) as WorkflowSummary
    const updated = service.execute({
      type: 'team.workflow.update',
      workflowId: created.id,
      name: 'New Name',
    }) as WorkflowSummary
    expect(updated.name).toBe('New Name')
  })

  it('replaces steps via update command', () => {
    const service = makeService()
    const created = service.execute({
      type: 'team.workflow.create',
      name: 'WF',
      steps: [{ kind: 'approval', instruction: 'Old step' }],
    }) as WorkflowSummary
    const updated = service.execute({
      type: 'team.workflow.update',
      workflowId: created.id,
      steps: [
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'New step 1' },
        { kind: 'teammate', teammateId: 'tm-2', instruction: 'New step 2' },
      ],
    }) as WorkflowSummary
    expect(updated.steps).toHaveLength(2)
    expect(updated.steps[0].teammateId).toBe('tm-1')
    expect(updated.steps[1].teammateId).toBe('tm-2')
  })

  it('pauses and resumes via setState command', () => {
    const service = makeService()
    const created = service.execute({
      type: 'team.workflow.create',
      name: 'WF',
      steps: [{ kind: 'approval', instruction: 'Step' }],
    }) as WorkflowSummary
    const paused = service.execute({
      type: 'team.workflow.setState',
      workflowId: created.id,
      state: 'paused',
    }) as WorkflowSummary
    expect(paused.state).toBe('paused')
    const resumed = service.execute({
      type: 'team.workflow.setState',
      workflowId: created.id,
      state: 'active',
    }) as WorkflowSummary
    expect(resumed.state).toBe('active')
  })

  it('deletes via execute command', () => {
    const service = makeService()
    const created = service.execute({
      type: 'team.workflow.create',
      name: 'To Delete',
      steps: [{ kind: 'approval', instruction: 'Step' }],
    }) as WorkflowSummary
    const result = service.execute({
      type: 'team.workflow.delete',
      workflowId: created.id,
    }) as { deleted: boolean }
    expect(result.deleted).toBe(true)
    // Detail should now fail
    expectTeamError(
      () => service.execute({ type: 'team.workflow.detail', workflowId: created.id }),
      'workflowNotFound',
    )
  })

  it('rejects create with empty steps', () => {
    const service = makeService()
    expectTeamError(
      () =>
        service.execute({
          type: 'team.workflow.create',
          name: 'Bad',
          steps: [],
        }),
      'invalidWorkflowStep',
    )
  })

  it('rejects create with invalid name', () => {
    const service = makeService()
    expectTeamError(
      () =>
        service.execute({
          type: 'team.workflow.create',
          name: '',
          steps: [{ kind: 'approval', instruction: 'Step' }],
        }),
      'invalidWorkflowName',
    )
  })

  it('rejects detail on missing workflow', () => {
    const service = makeService()
    expectTeamError(
      () => service.execute({ type: 'team.workflow.detail', workflowId: 'missing' }),
      'workflowNotFound',
    )
  })

  it('rejects update on missing workflow', () => {
    const service = makeService()
    expectTeamError(
      () =>
        service.execute({
          type: 'team.workflow.update',
          workflowId: 'missing',
          name: 'New',
        }),
      'workflowNotFound',
    )
  })

  it('rejects delete on missing workflow', () => {
    const service = makeService()
    expectTeamError(
      () => service.execute({ type: 'team.workflow.delete', workflowId: 'missing' }),
      'workflowNotFound',
    )
  })

  it('rejects setState on missing workflow', () => {
    const service = makeService()
    expectTeamError(
      () =>
        service.execute({
          type: 'team.workflow.setState',
          workflowId: 'missing',
          state: 'paused',
        }),
      'workflowNotFound',
    )
  })

  it('rejects invalid workflowId format', () => {
    const service = makeService()
    expectTeamError(
      () => service.execute({ type: 'team.workflow.detail', workflowId: '' }),
      'invalidWorkflowId',
    )
  })

  it('rejects invalid state value', () => {
    const service = makeService()
    const created = service.execute({
      type: 'team.workflow.create',
      name: 'WF',
      steps: [{ kind: 'approval', instruction: 'Step' }],
    }) as WorkflowSummary
    expectTeamError(
      () =>
        service.execute({
          type: 'team.workflow.setState',
          workflowId: created.id,
          state: 'running',
        }),
      'invalidWorkflowState',
    )
  })

  it('broadcasts projection after create', () => {
    const service = makeService()
    const events: number[] = []
    service.subscribe(() => events.push(0))
    const initialCount = events.length
    service.execute({
      type: 'team.workflow.create',
      name: 'Broadcast Test',
      steps: [{ kind: 'approval', instruction: 'Step' }],
    })
    expect(events.length).toBeGreaterThan(initialCount)
  })
})
