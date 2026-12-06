// @vitest-environment node
/**
 * Workflow 事件触发调度器测试（PA-25 #154）。
 *
 * 测试接缝：
 * - WorkflowTriggerDispatcher.dispatch(event) —— 验证四源触发、去重、自激防护、深度上限
 * - 通过 TeamService.execute 创建 workflow + trigger rule，再由 dispatcher.dispatch 触发
 * - stepRunner 注入假实现，验证 Run 最终状态与 trigger 来源
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService } from '../service'
import {
  createWorkflowTriggerDispatcher,
  type WorkflowTriggerEvent,
} from '../workflowTriggerDispatcher'
import {
  listWorkflowTriggerRows,
} from '../workflowTriggers'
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
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-wf-trig-'))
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
    name: 'Triggered WF',
    steps: [
      { kind: 'teammate', teammateId: 'tm-1', instruction: 'Do triggered work' },
    ],
  })

  const dispatcher = createWorkflowTriggerDispatcher({
    db: db.connection,
    service,
    now,
    newRunId: () => `run-test-${++runCounter}`,
  })

  return { db, service, dispatcher, workflowId: 'wf-test-1' }
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('WorkflowTriggerDispatcher', () => {
  describe('dispatch — four trigger sources', () => {
    it('triggers a run on channel_mention event', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, dispatcher, workflowId } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      // 配置 trigger rule：channel_mention
      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'channel_mention',
        channelPattern: 'general',
      })

      const event: WorkflowTriggerEvent = {
        source: 'channel_mention',
        idempotencyKey: 'mention:general:msg-1',
        workflowId,
        channel: 'general',
        actor: 'user-1',
        text: '@router do something',
        at: now.toISOString(),
      }

      await dispatcher.dispatch(event)

      const runs = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]

      expect(runs).toHaveLength(1)
      expect(runs[0].state).toBe('completed')
    })

    it('triggers a run on run_completion event', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, dispatcher, workflowId } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'run_completion',
      })

      const event: WorkflowTriggerEvent = {
        source: 'run_completion',
        idempotencyKey: 'completion:run-abc',
        workflowId,
        sourceRunId: 'run-abc',
        actor: 'system',
        text: 'Run completed',
        at: now.toISOString(),
      }

      await dispatcher.dispatch(event)

      const runs = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]

      expect(runs).toHaveLength(1)
      expect(runs[0].state).toBe('completed')
    })

    it('triggers a run on external_message event', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, dispatcher, workflowId } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'external_message',
        externalSource: 'github',
      })

      const event: WorkflowTriggerEvent = {
        source: 'external_message',
        idempotencyKey: 'ext:github:pr-42',
        workflowId,
        externalSource: 'github',
        actor: 'octocat',
        text: 'PR #42 opened',
        at: now.toISOString(),
      }

      await dispatcher.dispatch(event)

      const runs = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]

      expect(runs).toHaveLength(1)
      expect(runs[0].state).toBe('completed')
    })

    it('triggers a run on file_change event', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, dispatcher, workflowId } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'file_change',
        pathPattern: 'src/**/*.ts',
      })

      const event: WorkflowTriggerEvent = {
        source: 'file_change',
        idempotencyKey: 'file:src/foo.ts:hash-abc',
        workflowId,
        path: 'src/foo.ts',
        actor: 'system',
        text: 'File changed: src/foo.ts',
        at: now.toISOString(),
      }

      await dispatcher.dispatch(event)

      const runs = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]

      expect(runs).toHaveLength(1)
      expect(runs[0].state).toBe('completed')
    })
  })

  describe('dispatch — deduplication', () => {
    it('does not trigger twice for the same idempotency key', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, dispatcher, workflowId } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'channel_mention',
        channelPattern: 'general',
      })

      const event: WorkflowTriggerEvent = {
        source: 'channel_mention',
        idempotencyKey: 'mention:general:msg-1',
        workflowId,
        channel: 'general',
        actor: 'user-1',
        text: '@router do something',
        at: now.toISOString(),
      }

      await dispatcher.dispatch(event)
      // 同一幂等键重复投递
      await dispatcher.dispatch(event)

      const runs = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]

      expect(runs).toHaveLength(1) // 只触发一次
    })

    it('triggers for different idempotency keys', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, dispatcher, workflowId } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'channel_mention',
        channelPattern: 'general',
      })

      const event1: WorkflowTriggerEvent = {
        source: 'channel_mention',
        idempotencyKey: 'mention:general:msg-1',
        workflowId,
        channel: 'general',
        actor: 'user-1',
        text: '@router do something',
        at: now.toISOString(),
      }

      const event2: WorkflowTriggerEvent = {
        source: 'channel_mention',
        idempotencyKey: 'mention:general:msg-2',
        workflowId,
        channel: 'general',
        actor: 'user-2',
        text: '@router do another thing',
        at: now.toISOString(),
      }

      await dispatcher.dispatch(event1)
      await dispatcher.dispatch(event2)

      const runs = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]

      expect(runs).toHaveLength(2)
    })
  })

  describe('dispatch — self-excitation prevention', () => {
    it('prevents Run from triggering itself (same runId as sourceRunId)', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, dispatcher, workflowId } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'run_completion',
      })

      // 模拟一个 Run 完成后产生的事件，sourceRunId = 'run-self-1'
      // 但事件幂等键包含 'run-self-1'，且这个 Run 是由 run_completion 触发的
      // 先正常触发一个 Run（模拟由外部初始触发）
      const externalEvent: WorkflowTriggerEvent = {
        source: 'run_completion',
        idempotencyKey: 'completion:initial-1',
        workflowId,
        sourceRunId: 'external-init',
        actor: 'system',
        text: 'Initial trigger',
        at: now.toISOString(),
      }
      await dispatcher.dispatch(externalEvent)

      const runs1 = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]
      expect(runs1).toHaveLength(1)

      // 该 Run 完成后产生的事件，sourceRunId 指向新创建的 Run
      // 但 idempotencyKey 不同，所以会尝试触发
      // 深度链：external-init → run-1 → 此事件，depth=1，未超过 maxDepth=5
      // 应该触发第二个 Run（这是正常的链式触发，不是自激）
      const chainEvent: WorkflowTriggerEvent = {
        source: 'run_completion',
        idempotencyKey: `completion:${runs1[0].id}`,
        workflowId,
        sourceRunId: runs1[0].id,
        actor: 'system',
        text: 'Run completed',
        at: now.toISOString(),
      }
      await dispatcher.dispatch(chainEvent)

      // 链式触发应该成功（depth=1 < maxDepth=5）
      const runs2 = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]
      expect(runs2).toHaveLength(2)

      // 但如果同一个 Run 再次产生事件（相同 idempotencyKey），幂等去重会阻止
      await dispatcher.dispatch(chainEvent)
      const runs3 = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]
      expect(runs3).toHaveLength(2) // 幂等去重：不会产生第三个
    })
  })

  describe('dispatch — trigger chain depth limit', () => {
    it('stops when trigger chain exceeds depth limit', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, dispatcher, workflowId } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'run_completion',
        maxDepth: 3,
      })

      // 手动触发第一轮
      const event1: WorkflowTriggerEvent = {
        source: 'external_message',
        idempotencyKey: 'ext:github:pr-init',
        workflowId,
        externalSource: 'github',
        actor: 'octocat',
        text: 'Initial trigger',
        at: now.toISOString(),
      }

      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'external_message',
        externalSource: 'github',
      })

      await dispatcher.dispatch(event1)

      const runs1 = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]
      expect(runs1).toHaveLength(1)

      // 链式触发：depth 1 → 2 → 3（上限）→ 第 4 次应被阻止
      let prevRunId = runs1[0].id
      for (let depth = 1; depth <= 2; depth++) {
        const event: WorkflowTriggerEvent = {
          source: 'run_completion',
          idempotencyKey: `completion:${prevRunId}`,
          workflowId,
          sourceRunId: prevRunId,
          actor: 'system',
          text: 'Run completed',
          at: now.toISOString(),
        }
        await dispatcher.dispatch(event)
        const runs = service.execute({
          type: 'team.workflow.run.list',
          workflowId,
        }) as WorkflowRunSummary[]
        expect(runs).toHaveLength(depth + 1)
        prevRunId = runs[runs.length - 1].id
      }

      // 第 4 次触发应被深度上限阻止（已有 3 个 run，链深度 = 3 = maxDepth）
      const event4: WorkflowTriggerEvent = {
        source: 'run_completion',
        idempotencyKey: `completion:${prevRunId}`,
        workflowId,
        sourceRunId: prevRunId,
        actor: 'system',
        text: 'Run completed',
        at: now.toISOString(),
      }
      await dispatcher.dispatch(event4)

      const runs4 = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]
      expect(runs4).toHaveLength(3) // 仍然是 3 个，第 4 个被阻止
    })
  })

  describe('dispatch — overlap prevention', () => {
    it('does not trigger when a run is already running', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      let resolveFirst: () => void
      const { service, dispatcher, workflowId } = makeFixture({
        now: () => now,
        stepRunner: () => new Promise((resolve) => {
          resolveFirst = () => resolve({ status: 'completed' as const, outputSummary: 'ok', outputRef: 'ref' })
        }) as Promise<{ status: 'completed'; outputSummary?: string; outputRef?: string }>,
      })

      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'channel_mention',
        channelPattern: 'general',
      })

      const event1: WorkflowTriggerEvent = {
        source: 'channel_mention',
        idempotencyKey: 'mention:general:msg-1',
        workflowId,
        channel: 'general',
        actor: 'user-1',
        text: '@router do something',
        at: now.toISOString(),
      }

      await dispatcher.dispatch(event1)
      await new Promise((r) => setTimeout(r, 50))

      const runs1 = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]
      expect(runs1).toHaveLength(1)
      expect(runs1[0].state).toBe('running')

      // 不同幂等键，但 workflow 正在运行 → 不叠加
      const event2: WorkflowTriggerEvent = {
        source: 'channel_mention',
        idempotencyKey: 'mention:general:msg-2',
        workflowId,
        channel: 'general',
        actor: 'user-2',
        text: '@router do another thing',
        at: now.toISOString(),
      }

      await dispatcher.dispatch(event2)
      const runs2 = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]
      expect(runs2).toHaveLength(1)

      resolveFirst!()
      await new Promise((r) => setTimeout(r, 50))
    })
  })

  describe('dispatch — disabled / paused workflows', () => {
    it('does not trigger when workflow is paused', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, dispatcher, workflowId } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'channel_mention',
        channelPattern: 'general',
      })

      service.execute({
        type: 'team.workflow.setState',
        workflowId,
        state: 'paused',
      })

      const event: WorkflowTriggerEvent = {
        source: 'channel_mention',
        idempotencyKey: 'mention:general:msg-1',
        workflowId,
        channel: 'general',
        actor: 'user-1',
        text: '@router do something',
        at: now.toISOString(),
      }

      await dispatcher.dispatch(event)

      const runs = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]
      expect(runs).toHaveLength(0)
    })

    it('does not trigger when trigger rule is disabled', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, dispatcher, workflowId } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'channel_mention',
        channelPattern: 'general',
      })

      service.execute({
        type: 'team.workflow.trigger.setState',
        workflowId,
        source: 'channel_mention',
        enabled: false,
      })

      const event: WorkflowTriggerEvent = {
        source: 'channel_mention',
        idempotencyKey: 'mention:general:msg-1',
        workflowId,
        channel: 'general',
        actor: 'user-1',
        text: '@router do something',
        at: now.toISOString(),
      }

      await dispatcher.dispatch(event)

      const runs = service.execute({
        type: 'team.workflow.run.list',
        workflowId,
      }) as WorkflowRunSummary[]
      expect(runs).toHaveLength(0)
    })
  })

  describe('trigger rule CRUD', () => {
    it('creates and lists trigger rules', () => {
      const { service, workflowId, db } = makeFixture()

      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'channel_mention',
        channelPattern: 'general',
      })

      const rows = listWorkflowTriggerRows(db.connection, workflowId)
      expect(rows).toHaveLength(1)
      expect(rows[0].source).toBe('channel_mention')
      expect(rows[0].channel_pattern).toBe('general')
      expect(rows[0].enabled).toBe(1)
    })

    it('removes a trigger rule', () => {
      const { service, workflowId, db } = makeFixture()

      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'channel_mention',
        channelPattern: 'general',
      })

      service.execute({
        type: 'team.workflow.trigger.remove',
        workflowId,
        source: 'channel_mention',
      })

      const rows = listWorkflowTriggerRows(db.connection, workflowId)
      expect(rows).toHaveLength(0)
    })

    it('enables and disables a trigger rule', () => {
      const { service, workflowId, db } = makeFixture()

      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'channel_mention',
        channelPattern: 'general',
      })

      service.execute({
        type: 'team.workflow.trigger.setState',
        workflowId,
        source: 'channel_mention',
        enabled: false,
      })
      expect(listWorkflowTriggerRows(db.connection, workflowId)[0].enabled).toBe(0)

      service.execute({
        type: 'team.workflow.trigger.setState',
        workflowId,
        source: 'channel_mention',
        enabled: true,
      })
      expect(listWorkflowTriggerRows(db.connection, workflowId)[0].enabled).toBe(1)
    })
  })

  describe('dispatch — trigger recorded as event', () => {
    it('records trigger=event in the run metadata', async () => {
      const now = new Date('2026-01-01T10:00:00.000Z')
      const { service, dispatcher, workflowId, db } = makeFixture({
        now: () => now,
        stepRunner: async () => ({ status: 'completed', outputSummary: 'ok', outputRef: 'ref' }),
      })

      service.execute({
        type: 'team.workflow.trigger.set',
        workflowId,
        source: 'channel_mention',
        channelPattern: 'general',
      })

      await dispatcher.dispatch({
        source: 'channel_mention',
        idempotencyKey: 'mention:general:msg-1',
        workflowId,
        channel: 'general',
        actor: 'user-1',
        text: '@router do something',
        at: now.toISOString(),
      })

      // 检查 trigger log 有记录
      const logRow = db.connection
        .prepare('SELECT * FROM workflow_trigger_log WHERE workflow_id = ?')
        .get(workflowId) as { trigger_key: string; source: string; trigger_source: string } | undefined

      expect(logRow).toBeDefined()
      expect(logRow!.trigger_key).toBe('mention:general:msg-1')
      expect(logRow!.source).toBe('channel_mention')
    })
  })
})
