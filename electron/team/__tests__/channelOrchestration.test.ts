// @vitest-environment node
/**
 * 频道编排服务（#164）。
 *
 * 这里用真实 SQLite + 真实仓储，只把引擎执行器换成假实现：
 * 状态落库、并发闸门、额度和审批挂起都必须经得起重启与重试。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3'
import DatabaseConstructor from 'better-sqlite3'
import { TEAM_MIGRATIONS } from '../schema'
import { createChannelRow, loadChannelMessagesRow, sendChannelMessageRow } from '../channels'
import { TEAM_CHANNEL_PARALLEL_LIMIT, type ChannelTaskSummary } from '@/shared/channels/team'
import { listChannelSummariesRow } from '../channelSummaries'
import {
  CHANNEL_CONTEXT_BUDGET_CHARS,
  CHANNEL_CONTEXT_MESSAGE_TRUNCATE_CHARS,
} from '../channelContextPackage'
import {
  createChannelOrchestrator,
  type ChannelContext,
  type ChannelExecutionHooks,
  type ChannelExecutionOutcome,
  type ChannelExecutor,
} from '../channelOrchestration'
import { TeamDomainError } from '../errors'
import { listChannelApprovalRows } from '../channelTaskApprovals'

let db: Database.Database
let messageSeq = 0

beforeEach(() => {
  db = new DatabaseConstructor(':memory:')
  for (const migration of TEAM_MIGRATIONS) {
    migration.up(db)
  }
  db.prepare('INSERT INTO teams(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)').run(
    'team-1',
    'Test Team',
    '2026-12-01T00:00:00.000Z',
    '2026-12-01T00:00:00.000Z',
  )
  createChannelRow(db, {
    id: 'ch-1',
    teamId: 'team-1',
    name: 'general',
    purpose: '协同',
    directories: [],
    coordinatorId: 'tm-a',
    at: '2026-12-01T00:00:00.000Z',
  })
  messageSeq = 0
})

interface FakeExecutor extends ChannelExecutor {
  dispatched: string[]
  stopped: string[]
  routed: string[]
  approvals: { sessionId: string; requestId: string; decision: 'allow' | 'deny' }[]
  /** 每次 dispatch 收到的上下文包 prompt（#165）。 */
  prompts: (string | undefined)[]
  /** 摘要请求次数。 */
  summarized: number
  finish(taskId: string, outcome: ChannelExecutionOutcome): void
  requestApproval(taskId: string, requestId?: string): void
  setRouteResponse(text: string): void
  setSummarizeResponse(text: string): void
}

function createFakeExecutor(): FakeExecutor {
  const dispatched: string[] = []
  const stopped: string[] = []
  const routed: string[] = []
  const prompts: (string | undefined)[] = []
  const approvals: FakeExecutor['approvals'] = []
  let routeResponse = '{}'
  let summarizeResponse = 'SUMMARY_FAKE 频道已形成的决定'
  let summarized = 0
  const pending = new Map<
    string,
    {
      sessionId: string
      hooks: ChannelExecutionHooks
      resolve: (outcome: ChannelExecutionOutcome) => void
    }
  >()

  return {
    dispatched,
    stopped,
    routed,
    approvals,
    prompts,
    get summarized() {
      return summarized
    },
    setRouteResponse(text) {
      routeResponse = text
    },
    setSummarizeResponse(text) {
      summarizeResponse = text
    },
    dispatch(task, hooks) {
      dispatched.push(task.id)
      prompts.push(task.prompt)
      return new Promise<ChannelExecutionOutcome>((resolve) => {
        pending.set(task.id, { sessionId: task.executionSessionId, hooks, resolve })
      })
    },
    async stop(sessionId) {
      stopped.push(sessionId)
      for (const [taskId, entry] of pending) {
        if (entry.sessionId !== sessionId) continue
        pending.delete(taskId)
        entry.resolve({ state: 'failed', reason: 'stopped' })
      }
    },
    async resolveApproval(sessionId, requestId, decision) {
      approvals.push({ sessionId, requestId, decision })
    },
    async route() {
      routed.push('route')
      return routeResponse
    },
    async summarize() {
      summarized += 1
      return summarizeResponse
    },
    finish(taskId, outcome) {
      const entry = pending.get(taskId)
      pending.delete(taskId)
      entry?.resolve(outcome)
    },
    requestApproval(taskId, requestId = 'req-1') {
      const entry = pending.get(taskId)
      entry?.hooks.onApproval({
        sessionId: entry.sessionId,
        requestId,
        toolUseId: 'tool-1',
        toolName: 'Bash',
        input: { command: 'npm test' },
      })
    },
  }
}

function context(memberIds: string[], coordinatorId = 'tm-a'): ChannelContext {
  return {
    id: 'ch-1',
    name: 'general',
    purpose: '协同',
    instructions: '',
    coordinatorId,
    members: memberIds.map((id) => ({
      id,
      role: 'agent' as const,
      name: id === 'tm-a' ? 'Alice' : id === 'tm-b' ? 'Bob' : id === 'tm-c' ? 'Carol' : id,
      title: '',
      instructions: `instructions for ${id}`,
      archivedAt: null,
    })),
    recentMessages: [],
  }
}

let taskCounter = 0

function makeOrchestrator(
  executor: ChannelExecutor,
  channelContext: ChannelContext,
  events: {
    tasks: ChannelTaskSummary[]
    messages: { authorId: string; body: string }[]
  },
) {
  return createChannelOrchestrator({
    db,
    now: () => new Date('2026-12-05T10:00:00.000Z'),
    newTaskId: () => `task-${++taskCounter}`,
    newApprovalId: () => `approval-${taskCounter}`,
    executor,
    loadChannel: () => channelContext,
    loadMessageBody: () => '请回答这个问题',
    appendMessage: (input) => {
      events.messages.push({ authorId: input.authorId, body: input.body })
      return `msg-out-${++messageSeq}`
    },
    emitTask: (task) => events.tasks.push(task),
  })
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function readTask(id: string): ChannelTaskSummary {
  const row = db.prepare('SELECT * FROM channel_tasks WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined
  if (!row) throw new Error(`task not found: ${id}`)
  return {
    id: row.id as string,
    channelId: row.channel_id as string,
    title: row.title as string,
    body: row.body as string,
    assignerId: row.assigner_id as string,
    assigneeId: row.assignee_id as string,
    state: row.state as ChannelTaskSummary['state'],
    path: row.path as ChannelTaskSummary['path'],
    ticketId: row.ticket_id as string | null,
    requestMessageId: row.request_message_id as string | null,
    parentTaskId: row.parent_task_id as string | null,
    rootTaskId: row.root_task_id as string,
    revision: row.revision as number,
    assignmentCount: row.assignment_count as number,
    executionSessionId: row.execution_session_id as string | null,
    resultMessageId: row.result_message_id as string | null,
    archivedAt: row.archived_at as string | null,
    queuedPosition: null,
    createdAt: row.created_at as string,
    updatedAt: row.updated_at as string,
  }
}

describe('respond', () => {
  it('dispatches only the mentioned member', async () => {
    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a', 'tm-b']), events)

    const result = await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@Bob 看下这个问题',
      authorId: 'local-user',
    })

    expect(result.tasks).toHaveLength(1)
    expect(result.tasks[0].assigneeId).toBe('tm-b')
    expect(result.tasks[0].state).toBe('running')
    expect(executor.dispatched).toHaveLength(1)
    expect(events.messages).toHaveLength(0)
  })

  it('dispatches every active member for @everyone', async () => {
    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a', 'tm-b', 'tm-c']), events)

    const result = await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@everyone 各自给个方案',
      authorId: 'local-user',
    })

    expect(result.tasks.map((task) => task.assigneeId).sort()).toEqual(['tm-a', 'tm-b', 'tm-c'])
  })

  it('routes once through the coordinator when nobody is mentioned', async () => {
    const executor = createFakeExecutor()
    executor.setRouteResponse(
      JSON.stringify({
        assignments: [{ teammateId: 'tm-b', title: '排查', task: '排查这个问题' }],
        reply: '我让 Bob 看一下',
      }),
    )
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a', 'tm-b']), events)

    const result = await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '这个怎么处理？',
      authorId: 'local-user',
    })

    expect(executor.routed).toHaveLength(1)
    expect(result.coordinatorReply).toEqual({ authorId: 'tm-a', body: '我让 Bob 看一下' })
    expect(result.tasks).toHaveLength(1)
    expect(result.tasks[0].assigneeId).toBe('tm-b')
    expect(events.messages).toEqual([{ authorId: 'tm-a', body: '我让 Bob 看一下' }])
  })

  it('queues the third concurrent task with a visible position', async () => {
    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a', 'tm-b', 'tm-c']), events)

    const result = await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@everyone 各自回答',
      authorId: 'local-user',
    })

    const states = result.tasks.map((task) => task.state).sort()
    expect(states).toEqual(['queued', 'running', 'running'])
    const queued = result.tasks.find((task) => task.state === 'queued')!
    expect(queued.queuedPosition).toBe(1)
    expect(executor.dispatched).toHaveLength(TEAM_CHANNEL_PARALLEL_LIMIT)
    expect(result.queuedCount).toBe(1)
  })

  it('is idempotent for the same request message', async () => {
    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a']), events)

    const first = await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@Alice hi',
      authorId: 'local-user',
    })
    const second = await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@Alice hi',
      authorId: 'local-user',
    })

    expect(second.tasks.map((task) => task.id)).toEqual(first.tasks.map((task) => task.id))
    expect(executor.dispatched).toHaveLength(1)
  })
})

describe('lifecycle', () => {
  it('stops only the selected task', async () => {
    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a', 'tm-b']), events)
    const result = await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@Alice @Bob 各自处理',
      authorId: 'local-user',
    })
    const [first, second] = result.tasks

    const stopped = await orchestrator.lifecycle({
      channelId: 'ch-1',
      taskId: first.id,
      action: 'stop',
    })

    expect(stopped.state).toBe('paused')
    expect(stopped.revision).toBe(1)
    expect(readTask(second.id).state).toBe('running')
    expect(executor.stopped).toEqual([first.executionSessionId])
  })

  it('resumes from the original instruction', async () => {
    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a']), events)
    const result = await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@Alice 修复登录',
      authorId: 'local-user',
    })
    const task = result.tasks[0]

    await orchestrator.lifecycle({ channelId: 'ch-1', taskId: task.id, action: 'stop' })
    const resumed = await orchestrator.lifecycle({ channelId: 'ch-1', taskId: task.id, action: 'resume' })

    expect(resumed.state).toBe('running')
    expect(resumed.body).toBe('@Alice 修复登录')
    expect(executor.dispatched).toHaveLength(2)
  })

  it('reassigns to a new owner with a new revision', async () => {
    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a', 'tm-b']), events)
    const result = await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@Alice 处理',
      authorId: 'local-user',
    })
    const task = result.tasks[0]

    const reassigned = await orchestrator.lifecycle({
      channelId: 'ch-1',
      taskId: task.id,
      action: 'reassign',
      assigneeId: 'tm-b',
    })

    expect(reassigned.assigneeId).toBe('tm-b')
    expect(reassigned.revision).toBe(1)
    expect(reassigned.state).toBe('running')
    expect(reassigned.executionSessionId).not.toBe(task.executionSessionId)
  })

  it('rejects the 9th automatic assignment with a stable code', async () => {
    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a', 'tm-b']), events)
    const result = await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@Alice 处理',
      authorId: 'local-user',
    })
    const taskId = result.tasks[0].id

    // 根任务初始算第 1 次指派；再改派 7 次正好用满 8 次额度。
    for (let index = 0; index < 7; index += 1) {
      const reassigned = await orchestrator.lifecycle({
        channelId: 'ch-1',
        taskId,
        action: 'reassign',
        assigneeId: 'tm-b',
      })
      expect(reassigned.assignmentCount).toBe(index + 2)
    }

    try {
      await orchestrator.lifecycle({
        channelId: 'ch-1',
        taskId,
        action: 'reassign',
        assigneeId: 'tm-b',
      })
      throw new Error('expected channelAssignmentLimit')
    } catch (err) {
      expect(err).toBeInstanceOf(TeamDomainError)
      expect((err as TeamDomainError).code).toBe('channelAssignmentLimit')
    }
  })

  it('replays an operation receipt without repeating side effects', async () => {
    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a']), events)
    const result = await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@Alice 处理',
      authorId: 'local-user',
    })

    const first = await orchestrator.lifecycle({
      channelId: 'ch-1',
      taskId: result.tasks[0].id,
      action: 'stop',
      operationId: 'op-1',
    })
    const second = await orchestrator.lifecycle({
      channelId: 'ch-1',
      taskId: result.tasks[0].id,
      action: 'stop',
      operationId: 'op-1',
    })

    expect(second).toEqual(first)
    expect(executor.stopped).toHaveLength(1)
  })

  it('refuses to archive a running task', async () => {
    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a']), events)
    const result = await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@Alice 处理',
      authorId: 'local-user',
    })

    await expect(
      orchestrator.lifecycle({ channelId: 'ch-1', taskId: result.tasks[0].id, action: 'archive' }),
    ).rejects.toBeInstanceOf(TeamDomainError)
  })
})

describe('channel approvals', () => {
  it('persists a permission request and lets the engine continue after answering', async () => {
    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const approvals: string[] = []
    const orchestrator = createChannelOrchestrator({
      db,
      now: () => new Date('2026-12-05T10:00:00.000Z'),
      newTaskId: () => `task-${++taskCounter}`,
      newApprovalId: () => `approval-${taskCounter}`,
      executor,
      loadChannel: () => context(['tm-a']),
      loadMessageBody: () => '跑一下测试',
      appendMessage: (input) => {
        events.messages.push({ authorId: input.authorId, body: input.body })
        return `msg-out-${++messageSeq}`
      },
      emitApproval: (approval) => approvals.push(approval.id),
    })

    const result = await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@Alice 跑测试',
      authorId: 'local-user',
    })
    const task = result.tasks[0]
    executor.requestApproval(task.id, 'req-1')
    await settle()

    expect(readTask(task.id).state).toBe('waiting')
    const pending = listChannelApprovalRows(db, 'ch-1', 'pending')
    expect(pending).toHaveLength(1)
    expect(pending[0].toolName).toBe('Bash')

    const answered = await orchestrator.respondApproval({
      channelId: 'ch-1',
      approvalId: pending[0].id,
      decision: 'allow',
    })
    expect(answered.state).toBe('allowed')
    expect(executor.approvals).toEqual([
      { sessionId: task.executionSessionId, requestId: 'req-1', decision: 'allow' },
    ])
    expect(approvals).toHaveLength(2)
    expect(readTask(task.id).state).toBe('running')

    executor.finish(task.id, { state: 'completed', body: '跑完了' })
    await settle()

    expect(readTask(task.id).state).toBe('completed')
    expect(events.messages).toEqual([{ authorId: 'tm-a', body: '跑完了' }])
    expect(readTask(task.id).resultMessageId).toBe('msg-out-1')
  })
})

describe('channel context package (#165)', () => {
  let seeded = 0

  function seedMessage(
    body: string,
    options: { authorId?: string; authorKind?: 'human' | 'agent' | 'coordinator' } = {},
  ) {
    seeded += 1
    return sendChannelMessageRow(db, {
      channelId: 'ch-1',
      messageId: `seed-${seeded}`,
      authorId: options.authorId ?? 'tm-b',
      authorKind: options.authorKind ?? 'agent',
      body,
      replyToMessageId: null,
      at: '2026-12-05T09:00:00.000Z',
    })
  }

  it('交给执行器的是带任务与最近消息的上下文包', async () => {
    seedMessage('第一版设计已经确认')
    seedMessage('第二版设计需要复核')

    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a', 'tm-b']), events)

    await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@Alice 复核设计',
      authorId: 'local-user',
    })

    const prompt = executor.prompts[0] ?? ''
    expect(prompt).toContain('## 当前任务')
    expect(prompt).toContain('复核设计')
    expect(prompt).toContain('## 最近消息')
    expect(prompt).toContain('第二版设计需要复核')
    expect(prompt.length).toBeLessThanOrEqual(CHANNEL_CONTEXT_BUDGET_CHARS)
  })

  it('成员自己的上一条回复不重复注入', async () => {
    seedMessage('OWN_LAST_REPLY 我已经看完', { authorId: 'tm-a' })
    seedMessage('别人的新消息')

    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a', 'tm-b']), events)

    await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@Alice 继续',
      authorId: 'local-user',
    })

    const prompt = executor.prompts[0] ?? ''
    expect(prompt).not.toContain('OWN_LAST_REPLY')
    expect(prompt).toContain('别人的新消息')
  })

  it('超长消息按 messageId + offset 引用，可回读到原文', async () => {
    const longBody = 'L'.repeat(CHANNEL_CONTEXT_MESSAGE_TRUNCATE_CHARS + 3_000)
    const seededMessage = seedMessage(longBody)

    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a']), events)

    await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@Alice 看看这条',
      authorId: 'local-user',
    })

    const prompt = executor.prompts[0] ?? ''
    expect(prompt).toContain(`messageId=${seededMessage.id}`)
    expect(prompt).toContain(`offset=${CHANNEL_CONTEXT_MESSAGE_TRUNCATE_CHARS}`)

    const page = loadChannelMessagesRow(db, {
      channelId: 'ch-1',
      beforeSeq: seededMessage.seq + 1,
      limit: 1,
    })
    expect(page.messages[0].body).toBe(longBody)
  })

  it('转录溢出时后台生成摘要，下一轮摘要与转录不重复', async () => {
    const firstBody = `FIRST_${'x'.repeat(4_990)}`
    seedMessage(firstBody)
    for (let index = 0; index < 39; index += 1) {
      seedMessage(`后续消息 ${index} ${'y'.repeat(4_990)}`)
    }

    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a']), events)

    const first = await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@Alice 汇总一下',
      authorId: 'local-user',
    })
    await settle()

    expect(executor.summarized).toBe(1)
    const summaries = listChannelSummariesRow(db, 'ch-1')
    expect(summaries).toHaveLength(1)
    expect(summaries[0].throughSeq).toBeGreaterThanOrEqual(1)

    executor.finish(first.tasks[0].id, { state: 'completed', body: '第一轮完成' })
    await settle()

    await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-2',
      body: '@Alice 继续跟进',
      authorId: 'local-user',
    })

    const secondPrompt = executor.prompts[1] ?? ''
    expect(secondPrompt).toContain('SUMMARY_FAKE')
    expect(secondPrompt).not.toContain('FIRST_')
  })

  it('500 条消息的频道：上下文不超预算，最新 10 条与任务指派都在', async () => {
    const bodies: string[] = []
    for (let index = 0; index < 500; index += 1) {
      const body = `消息 ${index} ${'z'.repeat(180)}`
      bodies.push(body)
      seedMessage(body)
    }

    const executor = createFakeExecutor()
    const events = { tasks: [] as ChannelTaskSummary[], messages: [] as { authorId: string; body: string }[] }
    const orchestrator = makeOrchestrator(executor, context(['tm-a']), events)

    await orchestrator.respond({
      channelId: 'ch-1',
      messageId: 'msg-1',
      body: '@Alice 给个结论',
      authorId: 'local-user',
    })

    const prompt = executor.prompts[0] ?? ''
    expect(prompt.length).toBeLessThanOrEqual(CHANNEL_CONTEXT_BUDGET_CHARS)
    expect(prompt).toContain('指派给：tm-a（Alice）')
    expect(prompt).toContain('给个结论')
    for (const body of bodies.slice(-10)) {
      expect(prompt).toContain(body)
    }
  })
})
