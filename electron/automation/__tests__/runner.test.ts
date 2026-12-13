// @vitest-environment node
/**
 * 脚本回合执行器（#168）。
 *
 * 钉住的行为：
 *  - 发消息 = 持久投递 + 一次真实引擎回合（人格/模型/目录来自队友档案）；
 *  - 幂等：同一 clientMessageId 重放不产生第二条投递、不重复起会话；
 *  - 工具审批挂成 pending，脚本应答后原回合继续；
 *  - owner-only 项脚本应答得到 owner_only 明确错误，引擎不被调用；
 *  - 等待超时只停止等待，工作继续（迟到的 result 仍把投递收口）；
 *  - routine 投递把 workflow run 的收口映射回投递状态。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { openTeamDatabase, type TeamDatabase } from '../../team/database'
import {
  findAutomationDelivery,
  listAutomationPending,
} from '../store'
import { createAutomationRunner, type AutomationRunnerDeps } from '../runner'
import type { EngineSessionConfig } from '../../engine/engines/types'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-automation-runner-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return db
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

interface FakeEngine {
  deps: AutomationRunnerDeps
  listeners: Set<(sessionId: string, eventType: string, data: unknown) => void>
  emit: (sessionId: string, eventType: string, data: unknown) => void
  started: Array<{ sessionId: string; config: EngineSessionConfig }>
  sent: Array<{ sessionId: string; content: string }>
  stopped: string[]
  respondPermission: ReturnType<typeof vi.fn>
  submitToolAnswer: ReturnType<typeof vi.fn>
}

function makeRunner(_db: TeamDatabase): { fake: FakeEngine } {
  const listeners = new Set<(sessionId: string, eventType: string, data: unknown) => void>()
  const started: Array<{ sessionId: string; config: EngineSessionConfig }> = []
  const sent: Array<{ sessionId: string; content: string }> = []
  const stopped: string[] = []
  const respondPermission = vi.fn(async (..._args: unknown[]) => {})
  const submitToolAnswer = vi.fn(async (..._args: unknown[]) => {})

  const fake: FakeEngine = {
    listeners,
    started,
    sent,
    stopped,
    respondPermission,
    submitToolAnswer,
    emit: (sessionId, eventType, data) => {
      for (const listener of listeners) listener(sessionId, eventType, data)
    },
    deps: {
      loadConfig: () => ({
        cwd: 'C:/work',
        provider: 'anthropic',
        apiKey: 'k',
        model: 'claude',
        engineType: 'claude-code',
        permissionMode: 'default',
      }) as EngineSessionConfig,
      resolveModelAlias: (model) => model,
      startSession: async (sessionId, config) => {
        started.push({ sessionId, config })
        return null
      },
      sendMessage: async (sessionId, content) => {
        sent.push({ sessionId, content })
      },
      stop: async (sessionId) => {
        stopped.push(sessionId)
      },
      respondPermission: async (sessionId, requestId, decision) => {
        respondPermission(sessionId, requestId, decision)
      },
      submitToolAnswer: async (sessionId, toolCallId, answers) => {
        submitToolAnswer(sessionId, toolCallId, answers)
      },
      onRouteEvent: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      loadTeammate: (teammateId) =>
        teammateId === 'agent-a'
          ? {
              id: 'agent-a',
              teamId: 'team',
              name: 'A',
              instructions: 'you are A',
              provider: 'anthropic',
              model: 'claude',
              permissionProfile: 'default',
              directoryBindings: ['C:/work'],
            }
          : null,
      fallbackCwd: () => 'C:/fallback',
      now: () => new Date('2026-01-01T00:00:00.000Z'),
      newDeliveryId: () => `delivery-${Math.random().toString(36).slice(2, 10)}`,
      newSessionId: (deliveryId: string) => `automation-${deliveryId}`,
      startWorkflowRun: async () => ({ runId: 'run-1' }),
    } as AutomationRunnerDeps,
  }

  return { fake }
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('automation runner', () => {
  let db: TeamDatabase
  beforeEach(() => {
    db = makeDatabase()
  })

  it('发消息起一个真实回合，result 收口成答案；同 clientMessageId 重放不重复起会话', async () => {
    const { fake } = makeRunner(db)
    const runner = createAutomationRunner({ db: db.connection, ...fake.deps })

    const first = runner.sendMessage({
      teamId: 'team',
      teammateId: 'agent-a',
      clientMessageId: 'm-1',
      content: 'hello',
    })
    await flush()
    expect(first.created).toBe(true)
    expect(fake.started).toHaveLength(1)
    const sessionId = fake.started[0].sessionId
    expect(fake.started[0].config.systemPrompt).toBe('you are A')
    expect(fake.started[0].config.teamAgentTeammateId).toBe('agent-a')
    expect(fake.sent[0]).toEqual({ sessionId, content: 'hello' })

    fake.emit(sessionId, 'result', { result: 'answer text' })
    await flush()

    const delivery = findAutomationDelivery(db.connection, {
      teamId: 'team',
      teammateId: 'agent-a',
      id: first.delivery.id,
    })
    expect(delivery?.status).toBe('completed')
    expect(delivery?.answer).toBe('answer text')
    expect(fake.stopped).toContain(sessionId)

    const replay = runner.sendMessage({
      teamId: 'team',
      teammateId: 'agent-a',
      clientMessageId: 'm-1',
      content: 'hello again',
    })
    await flush()
    expect(replay.created).toBe(false)
    expect(replay.delivery.id).toBe(first.delivery.id)
    expect(fake.started).toHaveLength(1)
  })

  it('工具审批挂成 pending，脚本应答后引擎继续；owner-only 项拒绝脚本代答', async () => {
    const { fake } = makeRunner(db)
    const runner = createAutomationRunner({ db: db.connection, ...fake.deps })

    const { delivery } = runner.sendMessage({
      teamId: 'team',
      teammateId: 'agent-a',
      clientMessageId: 'm-2',
      content: 'run ls',
    })
    await flush()
    const sessionId = fake.started[0].sessionId

    fake.emit(sessionId, 'permission_request', {
      requestId: 'req-1',
      toolName: 'Bash',
      input: { command: 'ls' },
    })
    await flush()
    const pending = listAutomationPending(db.connection, 'agent-a')
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({ requestId: 'req-1', kind: 'approval', ownerOnly: false })
    expect(findAutomationDelivery(db.connection, {
      teamId: 'team',
      teammateId: 'agent-a',
      id: delivery.id,
    })?.status).toBe('waiting')

    await runner.respondApproval({
      teamId: 'team',
      teammateId: 'agent-a',
      requestId: 'req-1',
      decision: 'allow',
    })
    expect(fake.respondPermission).toHaveBeenCalledWith(
      sessionId,
      'req-1',
      expect.objectContaining({ behavior: 'allow' }),
    )
    expect(listAutomationPending(db.connection, 'agent-a')).toHaveLength(0)

    // owner-only（计划批准）：脚本应答被明确拒绝，引擎不被调用
    fake.emit(sessionId, 'permission_request', {
      requestId: 'req-2',
      toolName: 'ExitPlanMode',
      input: {},
    })
    await flush()
    await expect(runner.respondApproval({
      teamId: 'team',
      teammateId: 'agent-a',
      requestId: 'req-2',
      decision: 'allow',
    })).rejects.toMatchObject({ code: 'owner_only' })
    expect(fake.respondPermission).toHaveBeenCalledTimes(1)
  })

  it('提问（AskUserQuestion）走 submitToolAnswer，而不是权限审批', async () => {
    const { fake } = makeRunner(db)
    const runner = createAutomationRunner({ db: db.connection, ...fake.deps })
    runner.sendMessage({
      teamId: 'team',
      teammateId: 'agent-a',
      clientMessageId: 'm-3',
      content: 'ask me',
    })
    await flush()
    const sessionId = fake.started[0].sessionId

    fake.emit(sessionId, 'permission_request', {
      requestId: 'req-q',
      toolName: 'AskUserQuestion',
      toolUseId: 'tool-1',
      input: { questions: [] },
    })
    await flush()
    expect(listAutomationPending(db.connection, 'agent-a')[0].kind).toBe('prompt')

    await runner.answerPrompt({
      teamId: 'team',
      teammateId: 'agent-a',
      requestId: 'req-q',
      answers: { q1: 'A' },
    })
    expect(fake.submitToolAnswer).toHaveBeenCalledWith(sessionId, 'tool-1', { q1: 'A' })
    expect(listAutomationPending(db.connection, 'agent-a')).toHaveLength(0)
  })

  it('等待超时只停止等待：投递仍在跑，迟到的 result 仍收口', async () => {
    const { fake } = makeRunner(db)
    const runner = createAutomationRunner({ db: db.connection, ...fake.deps })
    const { delivery } = runner.sendMessage({
      teamId: 'team',
      teammateId: 'agent-a',
      clientMessageId: 'm-4',
      content: 'slow',
    })
    await flush()
    const sessionId = fake.started[0].sessionId

    const waited = await runner.waitForDelivery({
      deliveryId: delivery.id,
      timeoutMs: 5,
    })
    expect(waited.delivery.status).toBe('running')
    expect(fake.stopped).toHaveLength(0)

    fake.emit(sessionId, 'result', { result: 'late answer' })
    await flush()
    expect(findAutomationDelivery(db.connection, {
      teamId: 'team',
      teammateId: 'agent-a',
      id: delivery.id,
    })).toMatchObject({ status: 'completed', answer: 'late answer' })
  })

  it('引擎 error 把投递收口为 failed 并清掉挂起项', async () => {
    const { fake } = makeRunner(db)
    const runner = createAutomationRunner({ db: db.connection, ...fake.deps })
    const { delivery } = runner.sendMessage({
      teamId: 'team',
      teammateId: 'agent-a',
      clientMessageId: 'm-5',
      content: 'boom',
    })
    await flush()
    const sessionId = fake.started[0].sessionId
    fake.emit(sessionId, 'permission_request', { requestId: 'req-x', toolName: 'Bash', input: {} })
    await flush()

    fake.emit(sessionId, 'error', { message: 'engine failed' })
    await flush()
    const stored = findAutomationDelivery(db.connection, {
      teamId: 'team',
      teammateId: 'agent-a',
      id: delivery.id,
    })
    expect(stored?.status).toBe('failed')
    // 原始引擎错误不进投影：脚本只看到稳定 code
    expect(stored?.error).toBe('engine_unavailable')
    expect(listAutomationPending(db.connection, 'agent-a')).toHaveLength(0)
  })

  it('routine 投递把 workflow run 收口映射回投递状态（含 payload）', async () => {
    const { fake } = fakeRunner(db, async (workflowId, payload) => {
      expect(workflowId).toBe('wf-1')
      expect(payload).toBe('payload body')
      return { runId: 'run-9' }
    })
    const runner = createAutomationRunner({ db: db.connection, ...fake.deps })
    const { delivery } = runner.runRoutine({
      teamId: 'team',
      teammateId: 'agent-a',
      routineId: 'wf-1',
      payload: 'payload body',
    })
    await flush()

    const stored = findAutomationDelivery(db.connection, {
      teamId: 'team',
      teammateId: 'agent-a',
      id: delivery.id,
    })
    expect(stored).toMatchObject({ kind: 'routine', status: 'completed', runId: 'run-9' })
  })
})

function fakeRunner(
  db: TeamDatabase,
  startWorkflowRun: (workflowId: string, payload: string | null) => Promise<{ runId: string }>,
): { fake: FakeEngine } {
  const made = makeRunner(db)
  made.fake.deps.startWorkflowRun = startWorkflowRun
  return made
}
