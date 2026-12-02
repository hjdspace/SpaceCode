/**
 * 工单生命周期：收尾、接受/停止/追问/重试/恢复、暂停与执行策略（从 domain.ts 拆出）。
 */
import { superAgentError } from '../errors'
import { canRetryTicket, latestAssignmentOf } from '../stage'
import { resolveExecutionPolicy, type DomainCore } from './core'
import type { TicketCommands } from './tickets'
import type { EvalCommands } from './evaluation'
import type {
  AddInputResult,
  EndTicketCommand,
  EndTicketResult,
  MarkInputReadInput,
  MarkReviewRemindedInput,
  RetryTicketInput,
  RetryTicketResult,
  SetExecutionPolicyInput,
  SetExecutionPolicyResult,
  TicketAcceptInput,
  TicketMessageInput,
  TicketRecoveryInput,
  TicketStopInput,
} from './types'
import type {
  SuperAgentDomainState,
  SuperAgentEndedBy,
  SuperAgentInput,
  SuperAgentTicket,
  SuperAgentTicketOutcome,
} from '../model'

export function createLifecycleCommands(
  core: DomainCore,
  tickets: TicketCommands,
  getEvals: () => EvalCommands,
) {
  const { state, atNow, nextOrdinal, requireTicket, factsOf, stageOf } = core
  const { addInput, endAssignment, newAssignmentForTicket } = tickets
  // 续接闸门在 eval 命令簇；运行时才调用，构造期可前向引用。
  const assertMandateAdmitsContinuation = (ticketId: string) =>
    getEvals().assertMandateAdmitsContinuation(ticketId)

  /**
   * T18 #88：Attention 被替换/清除时，未发出的 attention 回复从 Outbox 撤回
   * （回写为 withdrawn），保证「同一问题只提醒一次」且不外发已失效的问题。
   */
  function withdrawPendingAttentionReplies(ticketId: string, at: string): void {
    for (const message of Object.values(state.outbox)) {
      if (
        message.status === 'pending' &&
        message.ticketId === ticketId &&
        message.payload.kind === 'reply' &&
        message.payload.replyType === 'attention'
      ) {
        message.status = 'withdrawn'
        message.withdrawnAt = at
      }
    }
  }

  function withdrawOpenAttentions(
    ticket: SuperAgentTicket,
    at: string,
  ): string[] {
    const withdrawn: string[] = []
    for (const attention of Object.values(state.attentions)) {
      if (attention.ticketId === ticket.ticketId && attention.status === 'open') {
        attention.status = 'withdrawn'
        withdrawn.push(attention.attentionId)
      }
    }
    ticket.attentionId = null
    withdrawPendingAttentionReplies(ticket.ticketId, at)
    return withdrawn
  }

  /**
   * T17 #87：释放一条人消息的归属 —— 从 Trigger 消费方移除本工单；无其他
   * 消费方时回流 Eval 恰一次（pending 重排 + handbacks 落库）。工单结束收尾
   * 与 Worker handback 共用此路径，保证「回流恰一次」语义单一出处。
   * 返回是否已回流 Eval。
   */
  function releaseHumanInput(ticket: SuperAgentTicket, input: SuperAgentInput, at: string): boolean {
    input.releasedAt = at

    // 非 Trigger 派生的人消息没有其他 owner，直接回流 Eval；Trigger 消息要等最后一个
    // 工单/上下文订阅释放后才回流，否则会重复触发 Eval。
    let handedBackToEval = input.triggerId === null
    if (input.triggerId) {
      const trigger = state.triggers[input.triggerId]
      if (trigger) {
        trigger.disposition.ticketIds = trigger.disposition.ticketIds.filter(
          (ticketId) => ticketId !== ticket.ticketId,
        )
        trigger.disposition.contextTicketIds = trigger.disposition.contextTicketIds.filter(
          (ticketId) => ticketId !== ticket.ticketId,
        )
        const hasOtherOwner =
          trigger.disposition.ticketIds.length > 0 ||
          trigger.disposition.contextTicketIds.length > 0
        if (!hasOtherOwner) {
          handedBackToEval = true
          trigger.disposition.handedBack = true
          const threadId = trigger.threadIds[0]
          const thread = threadId ? state.threads[threadId] : undefined
          if (thread && !thread.pendingTriggerIds.includes(trigger.triggerId)) {
            thread.pendingTriggerIds.push(trigger.triggerId)
          }
        }
      }
    }
    if (handedBackToEval && !state.handbacks.includes(input.inputId)) {
      state.handbacks.push(input.inputId)
    }
    return handedBackToEval
  }

  function endTicketInternal(
    ticket: SuperAgentTicket,
    command: { outcome: SuperAgentTicketOutcome; by: SuperAgentEndedBy; reason: string; at: string },
  ): EndTicketResult {
    if (ticket.state === 'ended') throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })

    ticket.state = 'ended'
    ticket.ended = {
      at: command.at,
      by: command.by,
      outcome: command.outcome,
      reason: command.reason,
    }

    // T14 #84：工单收尾时最新代次一并收尾（endAssignment 对已收尾代次幂等）。
    // 否则 completed 工单的 Worker 只读镜像永远显示 running —— 正是
    // 「不出现『进程已退出但 Assignment 仍 running』」要杜绝的脏状态。
    const latestAssignmentId = ticket.execution?.assignmentId
    if (latestAssignmentId && state.assignments[latestAssignmentId]) {
      endAssignment({
        assignmentId: latestAssignmentId,
        reason: command.outcome === 'stopped' ? 'stopped' : 'completed',
        at: command.at,
      })
    }

    const withdrawnAttentionIds = withdrawOpenAttentions(ticket, command.at)
    ticket.delivery = null

    const releasedInputIds: string[] = []
    for (const inputId of ticket.inputIds) {
      const input = state.inputs[inputId]
      if (!input || !input.human) continue
      // 未读、未确认、未回答、未交回的人消息才回流；已 read 或已被 answers 认领的不动。
      if (input.readAt !== null) continue
      if (ticket.answers.includes(inputId)) continue
      if (input.releasedAt !== null) continue

      releaseHumanInput(ticket, input, command.at)
      releasedInputIds.push(inputId)
    }

    ticket.undelivered = []
    return { ticket, releasedInputIds, withdrawnAttentionIds }
  }

  function endTicket(command: EndTicketCommand): EndTicketResult {
    const ticket = requireTicket(command.ticketId)
    return endTicketInternal(ticket, {
      outcome: command.outcome,
      by: command.by,
      reason: command.reason,
      at: atNow(command.at),
    })
  }

  /** T10 #80：接受验收 —— 只有 person/review 的工单可完成；结束前未读人消息照常回流。 */
  function ticketAccept(input: TicketAcceptInput): EndTicketResult {
    const ticket = requireTicket(input.ticketId)
    if (ticket.state === 'ended') throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
    if (stageOf(ticket.ticketId) !== 'person/review') {
      throw superAgentError('notReady', { ticketId: ticket.ticketId })
    }
    return endTicketInternal(ticket, {
      outcome: 'completed',
      by: 'user',
      reason: 'ticket-accept',
      at: atNow(input.at),
    })
  }

  /** T10 #80：停止出口 —— 撤回 Mandate、在途 Assignment 以 stopped 收尾、工单 stopped。 */
  function ticketStop(input: TicketStopInput): EndTicketResult {
    const ticket = requireTicket(input.ticketId)
    if (ticket.state === 'ended') throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })

    const at = atNow(input.at)
    const mandate = state.mandates[ticket.mandateId]
    if (mandate) mandate.revokedAt = at

    const latest = latestAssignmentOf(ticket.assignmentIds.map((id) => state.assignments[id]))
    if (latest && (latest.state === 'pending' || latest.state === 'running')) {
      endAssignment({ assignmentId: latest.assignmentId, reason: 'stopped', at })
    }

    return endTicketInternal(ticket, {
      outcome: 'stopped',
      by: 'user',
      reason: input.reason ?? 'ticket-stop',
      at,
    })
  }

  /** T10 #80：继续追问 —— review 的人消息复用原 Assignment 回到 working（不换代次）。 */
  function ticketMessage(input: TicketMessageInput): AddInputResult {
    if (typeof input.text !== 'string' || input.text.trim() === '') {
      throw superAgentError('invalidTicketMessage', { ticketId: input.ticketId })
    }
    // T16 #86：续接前 revalidate —— Policy 已不再承认该 Mandate 的来源授权时拒绝续接。
    assertMandateAdmitsContinuation(input.ticketId)
    return addInput({
      ticketId: input.ticketId,
      requestId: input.requestId,
      kind: 'text',
      human: true,
      text: input.text,
      at: input.at,
    })
  }

  /** T10 #80：人工重试 —— 只对投递失败/受阻/失败开放，新建 generation+1 的 pending Assignment。 */
  function retryTicket(input: RetryTicketInput): RetryTicketResult {
    const ticket = requireTicket(input.ticketId)
    if (ticket.state === 'ended') throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
    if (!canRetryTicket(factsOf(ticket))) {
      throw superAgentError('notRetryable', { ticketId: ticket.ticketId })
    }
    // T16 #86：人工续接（重试）前 revalidate。
    assertMandateAdmitsContinuation(input.ticketId)

    const at = atNow(input.at)
    const latest = latestAssignmentOf(ticket.assignmentIds.map((id) => state.assignments[id]))
    if (latest && (latest.state === 'pending' || latest.state === 'running')) {
      // 人工重试取代旧代次：旧 Assignment 以 stopped 收尾，不再悬挂 running。
      endAssignment({ assignmentId: latest.assignmentId, reason: 'stopped', at })
    }
    // 永久投递失败随重试清除：新代次从 working/queued 重新开始。
    ticket.delivery = null
    ticket.undelivered = []

    const assignment = newAssignmentForTicket(ticket, at, 'pending')
    return { ticket, assignment }
  }

  /** T10 #80：review 超时提醒水位 —— 只前进，离开 review 或已结束拒绝（幂等安全）。 */
  function markReviewReminded(input: MarkReviewRemindedInput): SuperAgentTicket {
    const ticket = requireTicket(input.ticketId)
    if (ticket.state === 'ended') throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
    if (stageOf(ticket.ticketId) !== 'person/review') {
      throw superAgentError('notReady', { ticketId: ticket.ticketId })
    }
    const at = atNow(input.at)
    if (ticket.reviewRemindedAt === null || at > ticket.reviewRemindedAt) {
      ticket.reviewRemindedAt = at
      nextOrdinal()
    }
    return ticket
  }

  /** T11 #81：步取走对账游标 —— 已投递输入标已读；已读幂等，未投递拒绝。 */
  function markInputRead(input: MarkInputReadInput): SuperAgentInput {
    const record = state.inputs[input.inputId]
    if (!record) throw superAgentError('inputNotFound', { inputId: input.inputId })
    if (record.status === 'read') return record
    if (record.status !== 'delivered') {
      throw superAgentError('conflict', { inputId: input.inputId, status: record.status })
    }
    record.status = 'read'
    record.readAt = atNow(input.at)
    nextOrdinal()
    return record
  }

  /**
   * T11 #81：重启恢复 —— 仅最新代次为 interrupted 的工单可建 generation+1
   * 的 pending 恢复代次（busy 判定由 recovery 模块负责）。不复制旧代次状态：
   * 恢复代次从 working 语义重新开始，历史输入经对账回队首。
   */
  function recoverTicket(input: TicketRecoveryInput): RetryTicketResult {
    const ticket = requireTicket(input.ticketId)
    if (ticket.state === 'ended') throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
    const latest = latestAssignmentOf(ticket.assignmentIds.map((id) => state.assignments[id]))
    if (!latest || latest.state !== 'interrupted') {
      throw superAgentError('notRetryable', { ticketId: ticket.ticketId })
    }
    // T16 #86：人工续接（恢复）前 revalidate。
    assertMandateAdmitsContinuation(input.ticketId)
    const assignment = newAssignmentForTicket(ticket, atNow(input.at), 'pending')
    return { ticket, assignment }
  }

  /** T11 #81：项目暂停（幂等）—— 持久领域事实，阻止新 launch/delivery。 */
  function pauseProject(input: { at?: string } = {}): SuperAgentDomainState {
    if (!state.paused) {
      state.paused = true
      state.pausedAt = atNow(input.at)
      nextOrdinal()
    }
    return state
  }

  /** T11 #81：恢复暂停（幂等）—— 后续 launch/delivery 由上层续跑。 */
  function resumeProject(input: { at?: string } = {}): SuperAgentDomainState {
    if (state.paused) {
      const resumedAt = atNow(input.at)
      // T16 #86：恢复时把运行中 Eval 的 deadline 顺延一个暂停时长 ——
      // 暂停期间不计时，等于把暂停窗口原样补回评估时限。
      const pausedAt = state.pausedAt
      if (pausedAt !== null) {
        const pauseMs = Date.parse(resumedAt) - Date.parse(pausedAt)
        for (const evalRecord of Object.values(state.evals)) {
          if (evalRecord.state === 'delivered' && evalRecord.deadlineAt !== null) {
            evalRecord.deadlineAt = new Date(
              Date.parse(evalRecord.deadlineAt) + pauseMs,
            ).toISOString()
          }
        }
      }
      state.paused = false
      state.pausedAt = null
      nextOrdinal()
    }
    return state
  }

  /**
   * T12 #82：执行策略变更。worktree 由 mode 派生（并行强制 per-ticket，
   * 串行共享根目录），上限 serial=1、parallel=2–设置上限（默认 10）；相同策略幂等不推进 seq。
   */
  function setExecutionPolicy(input: SetExecutionPolicyInput): SetExecutionPolicyResult {
    const next = resolveExecutionPolicy(input, core.parallelMaxWorkersCap())
    const changed =
      state.executionPolicy.mode !== next.mode ||
      state.executionPolicy.maxWorkers !== next.maxWorkers ||
      state.executionPolicy.worktree !== next.worktree
    if (changed) {
      state.executionPolicy = next
      nextOrdinal()
    }
    return { policy: state.executionPolicy, changed }
  }

  return {
    endTicketInternal,
    withdrawOpenAttentions,
    releaseHumanInput,
    endTicket,
    ticketAccept,
    ticketStop,
    ticketMessage,
    retryTicket,
    markReviewReminded,
    markInputRead,
    recoverTicket,
    pauseProject,
    resumeProject,
    setExecutionPolicy,
    assertMandateAdmitsContinuation,
  }
}

export type LifecycleCommands = ReturnType<typeof createLifecycleCommands>
