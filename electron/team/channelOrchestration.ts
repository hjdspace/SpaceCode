/**
 * 频道编排服务（#164）：主进程是频道任务的唯一权威。
 *
 * 一条频道消息进来后：
 *   1. 确定性选主（@ 提及 / @everyone）优先；
 *   2. 没有提及时把请求交给协调者做「一次」模型路由，解析它的 JSON 计划；
 *   3. 为每个选中成员建根任务，按频道并发闸门投递到各自的执行会话；
 *   4. 生命周期命令（stop / resume / reassign / archive / restore / cancel）
 *      带 operation receipt，重复调用安全；
 *   5. 频道回合里的 permission_request 落库成审批卡，原地回答后引擎继续。
 *
 * 所有引擎能力由 `ChannelExecutor` 注入：生产走 engineGateway，
 * 测试注入假实现，因此状态机与并发闸门可以脱离真实进程验证。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import {
  TEAM_CHANNEL_PARALLEL_LIMIT,
  type ChannelApprovalSummary,
  type ChannelDispatchResult,
  type ChannelTaskAction,
  type ChannelTaskState,
  type ChannelTaskSummary,
} from '@/shared/channels/team'
import {
  assertAssignmentLimit,
  assignmentsForChannelMembers,
  parseCoordinatorPlan,
  resolveMentionedOwners,
  type CoordinatorAssignment,
} from './channelDispatch'
import {
  countRootRequestAssignments,
  createChannelTaskRow,
  findChannelTaskRow,
  listChannelTaskRows,
  listTasksByRequestMessage,
  requeueInterruptedChannelTasks,
  updateChannelTaskRow,
  type UpdateChannelTaskPatch,
} from './channelTasks'
import {
  findChannelApprovalRow,
  insertChannelApprovalRow,
  resolveChannelApprovalRow,
  resolvePendingApprovalsForSession,
} from './channelTaskApprovals'
import { findChannelTaskReceipt, saveChannelTaskReceipt } from './channelTaskReceipts'
import { assertChannelTaskTransition } from './channelTaskState'
import { randomUUID } from 'crypto'
import { teamError } from './errors'
import {
  countChannelMessagesInRangeRow,
  getChannelReadThroughSeqRow,
  listChannelMessagesInRangeRow,
  listRecentChannelMessagesRow,
} from './channels'
import {
  CHANNEL_CONTEXT_SUMMARY_MAX_SOURCE_MESSAGES,
  CHANNEL_CONTEXT_SUMMARY_MIN_MESSAGES,
  CHANNEL_CONTEXT_WINDOW_MESSAGES,
  buildChannelContextPackage,
  type ChannelContextFacts,
  type ChannelContextSummaryRange,
} from './channelContextPackage'
import {
  buildChannelSummaryPrompt,
  getChannelContextFactsFingerprintRow,
  insertChannelSummaryRow,
  latestChannelSummaryRow,
  listChannelSummariesRow,
  saveChannelContextFactsFingerprintRow,
} from './channelSummaries'

// ── 注入接缝 ─────────────────────────────────────────────────────────

/** 频道成员（主进程从团队库补好展示与人格字段）。 */
export interface ChannelContextMember {
  id: string
  role: 'human' | 'agent'
  name: string
  title: string
  instructions: string
  archivedAt: string | null
}

/** 编排需要的频道上下文。 */
export interface ChannelContext {
  id: string
  name: string
  purpose: string
  instructions: string
  coordinatorId: string | null
  members: ChannelContextMember[]
  /** 最近若干条消息，供协调者路由参考。 */
  recentMessages: { authorId: string; body: string }[]
}

/** 投递给执行器的任务快照（不依赖仓储类型）。 */
export interface ChannelExecutorTask {
  id: string
  channelId: string
  title: string
  body: string
  assigneeId: string
  executionSessionId: string
  revision: number
  requestMessageId: string | null
  /** 编排层构建好的上下文包 prompt；缺省时执行器退回最小任务提示词。 */
  prompt?: string
}

/** 引擎挂住的工具审批。 */
export interface ChannelApprovalRequest {
  sessionId: string
  requestId: string
  toolUseId: string | null
  toolName: string
  input: Record<string, unknown>
}

export interface ChannelExecutionHooks {
  onApproval: (request: ChannelApprovalRequest) => void
}

/** 一次执行回合的收口。 */
export type ChannelExecutionOutcome =
  | { state: 'completed'; body: string }
  | { state: 'failed'; reason: string }

/** 引擎执行器：生产由 `createChannelTaskRunner` 实现。 */
export interface ChannelExecutor {
  dispatch(task: ChannelExecutorTask, hooks: ChannelExecutionHooks): Promise<ChannelExecutionOutcome>
  stop(sessionId: string): Promise<void>
  resolveApproval(
    sessionId: string,
    requestId: string,
    decision: 'allow' | 'deny',
    input: Record<string, unknown>,
  ): Promise<void>
  /** 协调者路由：单次只读回合，返回原始文本。 */
  route(input: { channelId: string; sessionId: string; prompt: string }): Promise<string>
  /** 频道摘要：单次只读回合，返回摘要文本；不可用时返回空串。 */
  summarize(input: { channelId: string; sessionId: string; prompt: string }): Promise<string>
}

export interface ChannelOrchestratorDeps {
  db: DatabaseType
  now?: () => Date
  newTaskId?: () => string
  newApprovalId?: () => string
  executor: ChannelExecutor | null
  /** 读取频道上下文；频道不存在返回 null。 */
  loadChannel: (channelId: string) => ChannelContext | null
  /** 按消息 id 读取正文（渲染层只发 messageId 时用）。 */
  loadMessageBody: (channelId: string, messageId: string) => string | null
  /** 把回答落回频道；返回消息 id。 */
  appendMessage: (input: {
    channelId: string
    authorId: string
    authorKind: 'agent' | 'coordinator'
    body: string
    replyToMessageId: string | null
  }) => string
  emitTask?: (task: ChannelTaskSummary) => void
  emitApproval?: (approval: ChannelApprovalSummary) => void
}

export interface ChannelOrchestrator {
  respond(input: {
    channelId: string
    messageId: string
    body?: string
    authorId?: string
  }): Promise<ChannelDispatchResult>
  lifecycle(input: {
    channelId: string
    taskId: string
    action: ChannelTaskAction
    assigneeId?: string
    operationId?: string
  }): Promise<ChannelTaskSummary>
  respondApproval(input: {
    channelId: string
    approvalId: string
    decision: 'allow' | 'deny'
    operationId?: string
  }): Promise<ChannelApprovalSummary>
  /** 启动恢复：把崩溃时卡在 running/waiting 的任务折回队列并重新调度。 */
  recover(): Promise<ChannelTaskSummary[]>
  /** 为频道补齐并发槽位（生命周期命令之后调用）。 */
  pump(channelId: string): void
}

/** 任务独占的执行会话 id：重派（revision>0）换新会话，避免串上下文。 */
export function channelTaskSessionId(taskId: string, revision: number): string {
  return revision === 0 ? `channel-task-${taskId}` : `channel-task-${taskId}-r${revision}`
}

/** 协调者路由的会话 id：一条频道一条路由会话。 */
export function channelCoordinatorSessionId(channelId: string): string {
  return `channel-coordinator-${channelId}`
}

/** 频道摘要生成的会话 id：一条频道一条摘要会话，按区间隔离避免并发串话。 */
export function channelSummarySessionId(
  channelId: string,
  fromSeq: number,
  toSeq: number,
): string {
  return `channel-summary-${channelId}-${fromSeq}-${toSeq}`
}

/** 协调者提示词：一次只读路由，不允许提问。 */
export function buildChannelCoordinatorPrompt(input: {
  channelName: string
  purpose: string
  instructions: string
  members: ChannelContextMember[]
  request: string
  history: { authorId: string; body: string }[]
}): string {
  const roster = input.members
    .filter((member) => member.role === 'agent' && member.archivedAt === null)
    .map(({ id, name, title, instructions }) => ({ id, name, title, instructions }))
  const history = input.history.map((message) => `${message.authorId}: ${message.body}`).join('\n')
  return [
    'You coordinate requests in a shared channel. Decide which members have expertise that materially helps with this request.',
    'Return only JSON with this shape: {"assignments":[{"teammateId":"...","title":"...","task":"..."}],"reply":"..."}.',
    'Assign only members whose expertise is relevant. Do not assign everyone by default. If the user explicitly asks every member to answer, assign every other member.',
    'For a greeting, an unclear request, or a request you can answer yourself, leave assignments empty and answer in reply. Do not answer on behalf of assigned members.',
    'Use only teammate IDs from the roster. Keep each task focused on that member’s contribution.',
    'Do not ask questions back. Make a decision with the information you have.',
    `Channel: ${input.channelName}`,
    `Purpose: ${input.purpose || '(none)'}`,
    input.instructions ? `Channel instructions: ${input.instructions}` : '',
    `Roster: ${JSON.stringify(roster)}`,
    `Request: ${input.request}`,
    history ? `Recent channel messages:\n${history}` : '',
  ]
    .filter(Boolean)
    .join('\n\n')
}

const ACTIVE_STATES: readonly ChannelTaskState[] = ['running', 'waiting']
const MAX_HISTORY_MESSAGES = 20

/** @ 提及或协调者计划都要落成同一种指派。 */
function toAssignment(body: string, ownerId: string): CoordinatorAssignment {
  const firstLine = body.trim().split('\n')[0] ?? ''
  return {
    teammateId: ownerId,
    title: (firstLine || body).slice(0, 200),
    task: body,
  }
}

export function createChannelOrchestrator(
  deps: ChannelOrchestratorDeps,
): ChannelOrchestrator {
  const { db } = deps
  const now = deps.now ?? (() => new Date())
  const newTaskId = deps.newTaskId ?? (() => randomUUID())
  const newApprovalId = deps.newApprovalId ?? (() => randomUUID())
  const executor = deps.executor
  /** 正在后台生成摘要的区间键：同一区间只跑一次模型。 */
  const summarizing = new Set<string>()

  function emitTask(task: ChannelTaskSummary): void {
    deps.emitTask?.(task)
  }

  function emitApproval(approval: ChannelApprovalSummary): void {
    deps.emitApproval?.(approval)
  }

  function requireTask(channelId: string, taskId: string): ChannelTaskSummary {
    const task = findChannelTaskRow(db, channelId, taskId)
    if (!task) throw teamError('invalidChannelInput', { taskId })
    return task
  }

  function updateTask(
    task: ChannelTaskSummary,
    patch: UpdateChannelTaskPatch,
  ): ChannelTaskSummary {
    if (patch.state && patch.state !== task.state) {
      assertChannelTaskTransition(task.state, patch.state)
    }
    const updated = updateChannelTaskRow(db, {
      channelId: task.channelId,
      taskId: task.id,
      patch,
      at: now().toISOString(),
    })
    emitTask(updated)
    return updated
  }

  // ── 调度 ────────────────────────────────────────────────────────────

  /** 为频道补齐并发槽位：running/waiting 占位，queued 按创建顺序补上。 */
  function pump(channelId: string): void {
    if (!executor) return
    const tasks = listChannelTaskRows(db, channelId)
    const active = tasks.filter((task) => ACTIVE_STATES.includes(task.state) && task.archivedAt === null)
    const queued = tasks.filter((task) => task.state === 'queued' && task.archivedAt === null)
    let slots = TEAM_CHANNEL_PARALLEL_LIMIT - active.length
    for (const task of queued) {
      if (slots <= 0) break
      slots -= 1
      startTask(task)
    }
  }

  /**
   * 为一次任务准备上下文包（#165）。
   *
   * 成员的已读游标决定「哪些是新消息」；频道事实指纹按成员记住，
   * 事实没变时不重发事实块。返回 null 表示频道上下文不可用。
   */
  function prepareTaskContext(
    task: ChannelTaskSummary,
  ): { prompt: string; factsFingerprint: string } | null {
    const context = deps.loadChannel(task.channelId)
    if (!context) return null
    const facts: ChannelContextFacts = {
      id: context.id,
      name: context.name,
      purpose: context.purpose,
      instructions: context.instructions,
      coordinatorId: context.coordinatorId,
      members: context.members.map((member) => ({
        id: member.id,
        name: member.name,
        title: member.title,
        role: member.role,
        archivedAt: member.archivedAt,
      })),
    }
    const member = context.members.find((entry) => entry.id === task.assigneeId)
    const pkg = buildChannelContextPackage({
      facts,
      task: {
        id: task.id,
        title: task.title,
        body: task.body,
        assigneeId: task.assigneeId,
        requestMessageId: task.requestMessageId,
      },
      member: { id: task.assigneeId, name: member?.name ?? task.assigneeId },
      cursor: getChannelReadThroughSeqRow(db, task.channelId, task.assigneeId),
      messages: listRecentChannelMessagesRow(db, task.channelId, CHANNEL_CONTEXT_WINDOW_MESSAGES),
      summaries: listChannelSummariesRow(db, task.channelId),
      lastFactsFingerprint: getChannelContextFactsFingerprintRow(
        db,
        task.channelId,
        task.assigneeId,
      ),
    })
    scheduleChannelSummary(task.channelId, pkg.summaryRange)
    return { prompt: pkg.text, factsFingerprint: pkg.factsFingerprint }
  }

  /**
   * 后台补摘要（#165）：把转录之外的旧消息区间压缩成新版本。
   *
   * 不阻塞任务；失败只放弃这一版，下一次任务会重新触发。
   * 同一区间并发触发只跑一次，且已被更新摘要覆盖的区间不再重复生成。
   */
  function scheduleChannelSummary(
    channelId: string,
    range: ChannelContextSummaryRange | null,
  ): void {
    if (!executor || !range) return
    const latest = latestChannelSummaryRow(db, channelId)
    if (latest && latest.throughSeq >= range.toSeq) return
    const key = `${channelId}:${range.fromSeq}:${range.toSeq}`
    if (summarizing.has(key)) return
    const uncovered = countChannelMessagesInRangeRow(db, {
      channelId,
      fromSeq: range.fromSeq,
      toSeq: range.toSeq,
    })
    if (uncovered < CHANNEL_CONTEXT_SUMMARY_MIN_MESSAGES) return
    summarizing.add(key)
    void generateChannelSummary(channelId, range)
      .catch(() => {})
      .finally(() => summarizing.delete(key))
  }

  async function generateChannelSummary(
    channelId: string,
    range: ChannelContextSummaryRange,
  ): Promise<void> {
    if (!executor) return
    const context = deps.loadChannel(channelId)
    if (!context) return
    const messages = listChannelMessagesInRangeRow(db, {
      channelId,
      fromSeq: range.fromSeq,
      toSeq: range.toSeq,
      limit: CHANNEL_CONTEXT_SUMMARY_MAX_SOURCE_MESSAGES,
    })
    if (messages.length === 0) return
    const text = await executor.summarize({
      channelId,
      sessionId: channelSummarySessionId(channelId, range.fromSeq, range.toSeq),
      prompt: buildChannelSummaryPrompt({
        channelName: context.name,
        purpose: context.purpose,
        previous: latestChannelSummaryRow(db, channelId),
        messages,
      }),
    })
    const summary = text.trim()
    if (!summary) return
    // 摘要期间可能已有更新的版本覆盖同一区间，避免重复落库。
    const latest = latestChannelSummaryRow(db, channelId)
    if (latest && latest.throughSeq >= range.toSeq) return
    insertChannelSummaryRow(db, {
      channelId,
      throughSeq: messages[messages.length - 1].seq,
      sourceMessageIds: messages.map((message) => message.id),
      summary,
      at: now().toISOString(),
    })
  }

  function startTask(task: ChannelTaskSummary): void {
    if (!executor) return
    const sessionId = channelTaskSessionId(task.id, task.revision)
    const running = updateTask(task, {
      state: 'running',
      executionSessionId: sessionId,
      // 每次真正开跑都算一次指派；resume 之后从 0 重新计。
      assignmentCount: Math.max(task.assignmentCount, 1),
    })
    void executeTask(running)
  }

  async function executeTask(task: ChannelTaskSummary): Promise<void> {
    if (!executor) return
    const sessionId = task.executionSessionId ?? channelTaskSessionId(task.id, task.revision)

    // 上下文包构建失败不能拖垮任务：退回执行器的最小提示词。
    let context: { prompt: string; factsFingerprint: string } | null = null
    try {
      context = prepareTaskContext(task)
    } catch {
      context = null
    }

    const outcome = await executor
      .dispatch(
        {
          id: task.id,
          channelId: task.channelId,
          title: task.title,
          body: task.body,
          assigneeId: task.assigneeId,
          executionSessionId: sessionId,
          revision: task.revision,
          requestMessageId: task.requestMessageId,
          prompt: context?.prompt,
        },
        {
          onApproval: (request) => {
            handleApprovalRequest(task, sessionId, request)
          },
        },
      )
      .catch((err: unknown): ChannelExecutionOutcome => ({
        state: 'failed',
        reason: err instanceof Error ? err.message : String(err),
      }))

    // 事实块确实随回合下发后才记账：构建成功但派发失败时下一轮仍会重发。
    if (context) {
      try {
        saveChannelContextFactsFingerprintRow(db, {
          channelId: task.channelId,
          memberId: task.assigneeId,
          fingerprint: context.factsFingerprint,
          at: now().toISOString(),
        })
      } catch {
        // 指纹只是「是否重发事实块」的优化，写失败不影响任务收口。
      }
    }

    // 停止 / 取消 / 改派已经把状态改掉了：迟到的回合结果不得覆盖人的操作。
    const latest = findChannelTaskRow(db, task.channelId, task.id)
    if (!latest || latest.revision !== task.revision) {
      pump(task.channelId)
      return
    }
    if (latest.state !== 'running' && latest.state !== 'waiting') {
      pump(task.channelId)
      return
    }

    for (const approval of resolvePendingApprovalsForSession(
      db,
      sessionId,
      'denied',
      now().toISOString(),
    )) {
      emitApproval(approval)
    }

    if (outcome.state === 'completed') {
      const messageId = deps.appendMessage({
        channelId: task.channelId,
        authorId: task.assigneeId,
        authorKind: 'agent',
        body: outcome.body,
        replyToMessageId: task.requestMessageId,
      })
      updateTask(latest, { state: 'completed', resultMessageId: messageId })
    } else {
      updateTask(latest, { state: 'failed' })
    }
    pump(task.channelId)
  }

  function handleApprovalRequest(
    task: ChannelTaskSummary,
    sessionId: string,
    request: ChannelApprovalRequest,
  ): void {
    const latest = findChannelTaskRow(db, task.channelId, task.id)
    if (!latest || latest.revision !== task.revision) return
    if (latest.state !== 'running' && latest.state !== 'waiting') return

    const approval = insertChannelApprovalRow(db, {
      id: newApprovalId(),
      channelId: task.channelId,
      taskId: task.id,
      sessionId,
      requestId: request.requestId,
      toolUseId: request.toolUseId,
      toolName: request.toolName,
      input: request.input,
      at: now().toISOString(),
    })
    emitApproval(approval)
    if (latest.state === 'running') {
      updateTask(latest, { state: 'waiting' })
    }
  }

  // ── 响应一条频道消息 ────────────────────────────────────────────────

  async function respond(input: {
    channelId: string
    messageId: string
    body?: string
    authorId?: string
  }): Promise<ChannelDispatchResult> {
    const { channelId, messageId } = input
    const existing = listTasksByRequestMessage(db, channelId, messageId)
    if (existing.length > 0) {
      return {
        channelId,
        requestMessageId: messageId,
        coordinatorReply: null,
        tasks: existing,
        queuedCount: existing.filter((task) => task.state === 'queued').length,
      }
    }

    const context = deps.loadChannel(channelId)
    const body = input.body ?? deps.loadMessageBody(channelId, messageId) ?? ''
    const empty: ChannelDispatchResult = {
      channelId,
      requestMessageId: messageId,
      coordinatorReply: null,
      tasks: [],
      queuedCount: 0,
    }
    if (!context) return empty
    const agents = context.members.filter(
      (member) => member.role === 'agent' && member.archivedAt === null,
    )
    if (agents.length === 0) return empty

    const assigned: CoordinatorAssignment[] = []
    let coordinatorReply: ChannelDispatchResult['coordinatorReply'] = null

    const mentioned = resolveMentionedOwners(body, agents)
    if (mentioned.length > 0) {
      for (const ownerId of mentioned) assigned.push(toAssignment(body, ownerId))
    } else {
      const coordinator =
        agents.find((member) => member.id === context.coordinatorId) ?? agents[0]
      if (!executor) return empty
      const response = await executor.route({
        channelId,
        sessionId: channelCoordinatorSessionId(channelId),
        prompt: buildChannelCoordinatorPrompt({
          channelName: context.name,
          purpose: context.purpose,
          instructions: context.instructions,
          members: context.members,
          request: body,
          history: context.recentMessages.slice(-MAX_HISTORY_MESSAGES),
        }),
      })
      const plan = parseCoordinatorPlan(
        response,
        new Set(agents.map((member) => member.id)),
      )
      if (plan) {
        assigned.push(
          ...assignmentsForChannelMembers(agents, coordinator.id, plan.assignments),
        )
        if (plan.reply.trim()) {
          const replyBody = plan.reply.trim()
          deps.appendMessage({
            channelId,
            authorId: coordinator.id,
            authorKind: 'coordinator',
            body: replyBody,
            replyToMessageId: messageId,
          })
          coordinatorReply = {
            authorId: coordinator.id,
            body: replyBody,
          }
        }
      } else if (response.trim()) {
        const replyBody = response.trim()
        deps.appendMessage({
          channelId,
          authorId: coordinator.id,
          authorKind: 'coordinator',
          body: replyBody,
          replyToMessageId: messageId,
        })
        coordinatorReply = { authorId: coordinator.id, body: replyBody }
      }
    }

    if (assigned.length === 0) {
      return { ...empty, coordinatorReply }
    }

    const at = now().toISOString()
    for (const assignment of assigned) {
      const id = newTaskId()
      createChannelTaskRow(db, {
        id,
        channelId,
        title: assignment.title.slice(0, 200),
        body: assignment.task,
        assignerId: input.authorId ?? 'local-user',
        assigneeId: assignment.teammateId,
        state: 'queued',
        path: 'lightweight',
        ticketId: null,
        requestMessageId: messageId,
        rootTaskId: id,
        assignmentCount: 1,
        executionSessionId: null,
        at,
      })
    }
    pump(channelId)

    const tasks = listTasksByRequestMessage(db, channelId, messageId)
    return {
      channelId,
      requestMessageId: messageId,
      coordinatorReply,
      tasks,
      queuedCount: tasks.filter((task) => task.state === 'queued').length,
    }
  }

  // ── 生命周期 ────────────────────────────────────────────────────────

  async function lifecycle(input: {
    channelId: string
    taskId: string
    action: ChannelTaskAction
    assigneeId?: string
    operationId?: string
  }): Promise<ChannelTaskSummary> {
    const receipt = input.operationId
      ? findChannelTaskReceipt(db, input.operationId)
      : undefined
    if (receipt) return receipt.result as ChannelTaskSummary

    const task = requireTask(input.channelId, input.taskId)
    const at = now().toISOString()
    let result: ChannelTaskSummary

    switch (input.action) {
      case 'stop': {
        if (task.state === 'completed' || task.state === 'failed' || task.state === 'cancelled') {
          result = task
          break
        }
        if (task.state === 'paused') {
          result = task
          break
        }
        if (ACTIVE_STATES.includes(task.state) && task.executionSessionId) {
          await executor?.stop(task.executionSessionId).catch(() => {})
          for (const approval of resolvePendingApprovalsForSession(
            db,
            task.executionSessionId,
            'denied',
            at,
          )) {
            emitApproval(approval)
          }
        }
        result = updateTask(task, {
          state: 'paused',
          revision: task.revision + 1,
          executionSessionId: null,
        })
        break
      }
      case 'resume': {
        if (task.state === 'queued' || ACTIVE_STATES.includes(task.state)) {
          result = task
          break
        }
        if (task.state !== 'paused' && task.state !== 'failed') {
          throw teamError('invalidChannelInput', { action: 'resume', state: task.state })
        }
        result = updateTask(task, {
          state: 'queued',
          executionSessionId: null,
          assignmentCount: 0,
        })
        pump(input.channelId)
        result = findChannelTaskRow(db, input.channelId, task.id) ?? result
        break
      }
      case 'reassign': {
        if (input.assigneeId === undefined) {
          throw teamError('invalidChannelInput', { action: 'reassign' })
        }
        if (task.state === 'completed' || task.state === 'cancelled') {
          throw teamError('invalidChannelInput', { action: 'reassign', state: task.state })
        }
        const context = deps.loadChannel(input.channelId)
        const target = context?.members.find(
          (member) =>
            member.id === input.assigneeId &&
            member.role === 'agent' &&
            member.archivedAt === null,
        )
        if (!target) throw teamError('teammateNotFound', { teammateId: input.assigneeId })
        if (target.id === context?.coordinatorId && context.members.length > 1) {
          throw teamError('invalidChannelInput', { action: 'reassign' })
        }
        assertAssignmentLimit(countRootRequestAssignments(db, task.rootTaskId), 1)
        let base = task
        const revision = task.revision + 1
        if (ACTIVE_STATES.includes(task.state)) {
          await executor?.stop(task.executionSessionId ?? '').catch(() => {})
          for (const approval of resolvePendingApprovalsForSession(
            db,
            task.executionSessionId ?? '',
            'denied',
            at,
          )) {
            emitApproval(approval)
          }
          // 改派 = 先停下原执行，再换新会话重新排队；revision 只 +1 一次。
          base = updateTask(task, {
            state: 'paused',
            revision,
            executionSessionId: null,
          })
        }
        result = updateTask(base, {
          state: 'queued',
          assigneeId: target.id,
          revision,
          executionSessionId: null,
          assignmentCount: base.assignmentCount + 1,
        })
        pump(input.channelId)
        result = findChannelTaskRow(db, input.channelId, task.id) ?? result
        break
      }
      case 'cancel': {
        if (task.state === 'cancelled' || task.state === 'completed') {
          result = task
          break
        }
        if (ACTIVE_STATES.includes(task.state) && task.executionSessionId) {
          await executor?.stop(task.executionSessionId).catch(() => {})
          for (const approval of resolvePendingApprovalsForSession(
            db,
            task.executionSessionId,
            'denied',
            at,
          )) {
            emitApproval(approval)
          }
        }
        result = updateTask(task, {
          state: 'cancelled',
          revision: task.revision + 1,
          executionSessionId: null,
        })
        break
      }
      case 'archive': {
        if (ACTIVE_STATES.includes(task.state)) {
          throw teamError('invalidChannelInput', { action: 'archive', state: task.state })
        }
        result = updateTask(task, { archivedAt: at })
        break
      }
      case 'restore': {
        result = updateTask(task, { archivedAt: null })
        break
      }
      default:
        throw teamError('invalidCommand', { action: String(input.action) })
    }

    if (result.state === 'queued') pump(input.channelId)
    if (input.operationId) {
      saveChannelTaskReceipt(db, {
        operationId: input.operationId,
        channelId: input.channelId,
        command: input.action,
        result,
        at,
      })
    }
    return result
  }

  // ── 审批 ────────────────────────────────────────────────────────────

  async function respondApproval(input: {
    channelId: string
    approvalId: string
    decision: 'allow' | 'deny'
    operationId?: string
  }): Promise<ChannelApprovalSummary> {
    const receipt = input.operationId
      ? findChannelTaskReceipt(db, input.operationId)
      : undefined
    if (receipt) return receipt.result as ChannelApprovalSummary

    const approval = findChannelApprovalRow(db, input.channelId, input.approvalId)
    if (!approval) throw teamError('invalidChannelInput', { approvalId: input.approvalId })
    if (approval.state !== 'pending') return approval

    const at = now().toISOString()
    const resolved = resolveChannelApprovalRow(db, {
      channelId: input.channelId,
      approvalId: input.approvalId,
      state: input.decision === 'allow' ? 'allowed' : 'denied',
      at,
    })
    emitApproval(resolved)

    await executor
      ?.resolveApproval(approval.sessionId, approval.requestId, input.decision, approval.input)
      .catch(() => {})

    const task = findChannelTaskRow(db, input.channelId, approval.taskId)
    if (task && task.state === 'waiting') {
      updateTask(task, { state: 'running' })
    }

    if (input.operationId) {
      saveChannelTaskReceipt(db, {
        operationId: input.operationId,
        channelId: input.channelId,
        command: 'approval.respond',
        result: resolved,
        at,
      })
    }
    return resolved
  }

  // ── 启动恢复 ────────────────────────────────────────────────────────

  async function recover(): Promise<ChannelTaskSummary[]> {
    const requeued = requeueInterruptedChannelTasks(db, now().toISOString())
    const channels = new Set(requeued.map((task) => task.channelId))
    for (const channelId of channels) pump(channelId)
    return requeued
  }

  return { respond, lifecycle, respondApproval, recover, pump }
}
