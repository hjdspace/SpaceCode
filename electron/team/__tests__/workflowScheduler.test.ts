// @vitest-environment node
/**
 * Workflow 定时触发测试（PA-24 #153）。
 *
 * 测试接缝：
 * - WorkflowScheduler.tick(now) —— 假时钟推进，验证触发、重叠防护、错过策略
 * - 通过 TeamService.execute 创建 workflow + schedule，再由 scheduler.tick 触发
 * - stepRunner 注入假实现，验证 Run 最终状态与 trigger 来源
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService } from '../service'
import { createWorkflowScheduler } from '../workflowScheduler'
import { listWorkflowScheduleRows } from '../workflowSchedule'
import type { WorkflowRunSummary } from '@/shared/channels/team'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeFixture(opts?: {
  now?: () => Date
  stepRunner?: (params: {
    runId: string
    stepPosition: number
    teammateId: string
    instruction: string
    previousSummary: string | null
    previousRef: string | null
  }) => Promise<{ status: 'completed' | 'failed'; outputSummary?: string; outputRef?: string; failReason?: string }>
}) {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-wf-sched-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)

  let runCounter = 0
  const now = opts?.now ?? (() => new Date('2026-01-01T00:00:00.000Z'))
  const service = createTeamService({
    db,
    now,
    newWorkflowId: () => 'wf-test-1',
    newWorkflowRunId: () => `run-test-${++runCounter}`,
    stepRunner: opts?.stepRunner,
  })

  // 创建 workflow + 一个 teammate 步骤
  service.execute({
    type: 'team.workflow.create',
    name: 'Scheduled WF',
    steps: [
      { kind: 'teammate', teammateId: 'tm-1', instruction: 'Do scheduled work' },
    ],
  })

  const scheduler = createWorkflowScheduler({
    db: db.connection,
    service,
    now,
    newRunId: () => `run-test-${++runCounter}`,
  })

  return { db, service, scheduler, workflowId: 'wf-test-1' }
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('WorkflowScheduler', () => {
  describe('tick — scheduled trigger', () => {
    it('triggers a run when the schedule is due', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, scheduler, workflowId, db } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.schedule.set',
        workflowId,
        cron: '* * * * *',
        timezone: 'UTC',
        missedPolicy: 'skip',
      })

      await scheduler.tick(new Date('2026-01-01T10:01:00.000Z'))

      const runs = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]

      expect(runs).toHaveLength(1)
      expect(runs[0].state).toBe('completed')

      // trigger 来源记录在 schedule 的 lastTrigger 字段
      const schedules = listWorkflowScheduleRows(db.connection, workflowId)
      expect(schedules).toHaveLength(1)
      expect(schedules[0].last_trigger).toBe('schedule')
    })

    it('uses the definition snapshot at trigger time', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, scheduler, workflowId } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.schedule.set',
        workflowId,
        cron: '* * * * *',
        timezone: 'UTC',
        missedPolicy: 'skip',
      })

      await scheduler.tick(new Date('2026-01-01T10:01:00.000Z'))

      const runs = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]

      const snapshot = JSON.parse(runs[0].snapshotJson)
      expect(snapshot.name).toBe('Scheduled WF')
      expect(snapshot.steps).toHaveLength(1)
      expect(snapshot.steps[0].instruction).toBe('Do scheduled work')
    })
  })

  describe('tick — overlap prevention', () => {
    it('does not start a second run when the previous one is still running', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      // stepRunner 返回一个延迟 resolve 的 promise，使 Run 停在 running
      let resolveFirst: () => void
      const { service, scheduler, workflowId } = makeFixture({
        now: () => now,
        stepRunner: () => new Promise((resolve) => {
          resolveFirst = () => resolve({ status: 'completed' as const, outputSummary: 'ok', outputRef: 'ref' })
        }) as Promise<{ status: 'completed'; outputSummary?: string; outputRef?: string }>,
      })

      service.execute({
        type: 'team.workflow.schedule.set',
        workflowId,
        cron: '* * * * *',
        timezone: 'UTC',
        missedPolicy: 'skip',
      })

      // 第一次触发：启动 Run（running）
      await scheduler.tick(new Date('2026-01-01T10:01:00.000Z'))
      // 等一下让异步执行器启动
      await new Promise((r) => setTimeout(r, 50))
      const runsAfterFirst = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]
      expect(runsAfterFirst).toHaveLength(1)
      expect(runsAfterFirst[0].state).toBe('running')

      // 第二次触发：不应叠加
      await scheduler.tick(new Date('2026-01-01T10:02:00.000Z'))
      const runsAfterSecond = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]
      expect(runsAfterSecond).toHaveLength(1) // 仍然只有一个 Run

      // 清理：让第一个 Run 完成
      resolveFirst!()
      await new Promise((r) => setTimeout(r, 50))
    })
  })

  describe('tick — missed policy', () => {
    it('skips missed occurrences with skip policy and records them', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, scheduler, workflowId, db } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.schedule.set',
        workflowId,
        cron: '* * * * *',
        timezone: 'UTC',
        missedPolicy: 'skip',
      })

      // 手动设置 lastFiredAt 模拟上次触发时间
      const schedules = listWorkflowScheduleRows(db.connection, workflowId)
      expect(schedules).toHaveLength(1)
      db.connection
        .prepare('UPDATE workflow_schedules SET last_fired_at = ? WHERE id = ?')
        .run('2026-01-01T10:01:00.000Z', schedules[0].id)

      // tick at 10:05 — 中间错过了 10:02, 10:03, 10:04 三个点
      await scheduler.tick(new Date('2026-01-01T10:05:00.000Z'))

      // 应只触发一个 Run（skip 策略只跑当前到点的，不补跑）
      const runs = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]
      expect(runs).toHaveLength(1)
      expect(runs[0].state).toBe('completed')

      // 应记录 missed count (10:02, 10:03, 10:04 = 3 个错过的，当前 10:05 正常触发)
      const updatedSchedules = listWorkflowScheduleRows(db.connection, workflowId)
      expect(updatedSchedules[0].missed_count).toBe(3)
      expect(updatedSchedules[0].last_trigger).toBe('schedule')
    })

    it('runs once for missed occurrences with run-once policy', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, scheduler, workflowId, db } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.schedule.set',
        workflowId,
        cron: '* * * * *',
        timezone: 'UTC',
        missedPolicy: 'run-once',
      })

      const schedules = listWorkflowScheduleRows(db.connection, workflowId)
      db.connection
        .prepare('UPDATE workflow_schedules SET last_fired_at = ? WHERE id = ?')
        .run('2026-01-01T10:01:00.000Z', schedules[0].id)

      // tick at 10:05 — 应补跑一次
      await scheduler.tick(new Date('2026-01-01T10:05:00.000Z'))

      const runs = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]
      expect(runs).toHaveLength(1)
      expect(runs[0].state).toBe('completed')

      // missed count: 10:02, 10:03, 10:04 = 3 missed (当前 10:05 是补跑的那一次，不算 missed)
      const updatedSchedules = listWorkflowScheduleRows(db.connection, workflowId)
      expect(updatedSchedules[0].missed_count).toBe(3)
    })
  })

  describe('tick — disabled / paused workflows', () => {
    it('does not trigger when workflow is paused', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, scheduler, workflowId } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.schedule.set',
        workflowId,
        cron: '* * * * *',
        timezone: 'UTC',
        missedPolicy: 'skip',
      })

      service.execute({
        type: 'team.workflow.setState',
        workflowId,
        state: 'paused',
      })

      await scheduler.tick(new Date('2026-01-01T10:01:00.000Z'))

      const runs = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]
      expect(runs).toHaveLength(0)
    })

    it('does not trigger when schedule is disabled', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, scheduler, workflowId } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.schedule.set',
        workflowId,
        cron: '* * * * *',
        timezone: 'UTC',
        missedPolicy: 'skip',
      })

      service.execute({
        type: 'team.workflow.schedule.setState',
        workflowId,
        enabled: false,
      })

      await scheduler.tick(new Date('2026-01-01T10:01:00.000Z'))

      const runs = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]
      expect(runs).toHaveLength(0)
    })
  })

  describe('schedule CRUD', () => {
    it('creates and reads a schedule', () => {
      const { service, workflowId, db } = makeFixture()

      service.execute({
        type: 'team.workflow.schedule.set',
        workflowId,
        cron: '0 9 * * 1-5',
        timezone: 'Asia/Shanghai',
        missedPolicy: 'skip',
      })

      const schedules = listWorkflowScheduleRows(db.connection, workflowId)
      expect(schedules).toHaveLength(1)
      expect(schedules[0].cron).toBe('0 9 * * 1-5')
      expect(schedules[0].timezone).toBe('Asia/Shanghai')
      expect(schedules[0].missed_policy).toBe('skip')
      expect(schedules[0].enabled).toBe(1)
    })

    it('updates an existing schedule', () => {
      const { service, workflowId, db } = makeFixture()

      service.execute({
        type: 'team.workflow.schedule.set',
        workflowId,
        cron: '* * * * *',
        timezone: 'UTC',
        missedPolicy: 'skip',
      })

      service.execute({
        type: 'team.workflow.schedule.set',
        workflowId,
        cron: '0 9 * * 1-5',
        timezone: 'Asia/Shanghai',
        missedPolicy: 'run-once',
      })

      const schedules = listWorkflowScheduleRows(db.connection, workflowId)
      expect(schedules).toHaveLength(1)
      expect(schedules[0].cron).toBe('0 9 * * 1-5')
      expect(schedules[0].timezone).toBe('Asia/Shanghai')
      expect(schedules[0].missed_policy).toBe('run-once')
    })

    it('removes a schedule', () => {
      const { service, workflowId, db } = makeFixture()

      service.execute({
        type: 'team.workflow.schedule.set',
        workflowId,
        cron: '* * * * *',
        timezone: 'UTC',
        missedPolicy: 'skip',
      })

      service.execute({
        type: 'team.workflow.schedule.remove',
        workflowId,
      })

      const schedules = listWorkflowScheduleRows(db.connection, workflowId)
      expect(schedules).toHaveLength(0)
    })

    it('enables and disables a schedule', () => {
      const { service, workflowId, db } = makeFixture()

      service.execute({
        type: 'team.workflow.schedule.set',
        workflowId,
        cron: '* * * * *',
        timezone: 'UTC',
        missedPolicy: 'skip',
      })

      service.execute({
        type: 'team.workflow.schedule.setState',
        workflowId,
        enabled: false,
      })
      expect(listWorkflowScheduleRows(db.connection, workflowId)[0].enabled).toBe(0)

      service.execute({
        type: 'team.workflow.schedule.setState',
        workflowId,
        enabled: true,
      })
      expect(listWorkflowScheduleRows(db.connection, workflowId)[0].enabled).toBe(1)
    })
  })

  describe('tick — no schedule', () => {
    it('does nothing when no schedule exists', async () => {
      const { scheduler } = makeFixture({
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      await scheduler.tick(new Date('2026-01-01T10:01:00.000Z'))
      // 无 schedule，不应触发任何 Run（验证不抛异常即可）
    })
  })
})
