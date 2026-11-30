/**
 * Thread 订阅语义：owner fast path、交回/退订、attach、唤醒与 follows（从 domain.ts 拆出）。
 */
import { superAgentError } from '../errors'
import type { DomainCore } from './core'
import type { TicketCommands } from './tickets'
import type { LifecycleCommands } from './lifecycle'
import type { EvalCommands } from './evaluation'
import type {
  AttachTicketInput,
  AttachTicketResult,
  FollowForContextInput,
  FollowForContextResult,
  FollowThreadInput,
  FollowThreadResult,
  FollowsDoneEndedTicket,
  FollowsDoneInput,
  FollowsDoneResult,
  HandbackInputInput,
  HandbackInputResult,
  MarkUnrelatedInput,
  MarkUnrelatedResult,
  WakeTicketInput,
  WakeTicketResult,
} from './types'

export function createSubscriptionCommands(
  core: DomainCore,
  tickets: TicketCommands,
  lifecycle: LifecycleCommands,
  getEvals: () => EvalCommands,
) {
  const {
    state,
    atNow,
    nextOrdinal,
    requireTicket,
    ensureThread,
    recordWorkerAction,
    subscriptionTtlMs,
  } = core
  const { addInput } = tickets
  const { releaseHumanInput, endTicketInternal } = lifecycle
  // 续接闸门在 eval 命令簇；运行时才调用，构造期可前向引用。
  const revalidateTicket = (ticketId: string) => getEvals().revalidateTicket(ticketId)

  // ── T17 #87：订阅 fast path 与 owner 语义（§6.2） ──────────────────

  /** 当前仍可裁决这条人消息的工单：存活非 contextOnly 订阅 + 未交回、未认领的人消息输入。 */
  function followupOwners(triggerId: string): string[] {
    const trigger = state.triggers[triggerId]
    if (!trigger || !trigger.human) return []
    const owners = new Set<string>()
    for (const threadId of trigger.threadIds) {
      const thread = state.threads[threadId]
      if (!thread) continue
      for (const subscription of thread.subscriptions) {
        // context-only 订阅只提供上下文，不赋予 follow-up 所有权。
        if (subscription.contextOnly) continue
        const ticket = state.tickets[subscription.ticketId]
        if (!ticket || ticket.state !== 'open') continue
        const holds = ticket.inputIds.some((inputId) => {
          const record = state.inputs[inputId]
          return (
            record !== undefined &&
            record.triggerId === triggerId &&
            record.human &&
            !record.context &&
            record.releasedAt === null &&
            !ticket.answers.includes(inputId)
          )
        })
        if (holds) owners.add(ticket.ticketId)
      }
    }
    return [...owners]
  }

  /** Trigger 是否已被存活的可裁决订阅消费（fast path 生效，不进 Eval、不重复建单）。 */
  function fastPathConsumed(triggerId: string): boolean {
    const trigger = state.triggers[triggerId]
    if (!trigger) return false
    return trigger.threadIds.some((threadId) => {
      const thread = state.threads[threadId]
      if (!thread) return false
      return thread.subscriptions.some((subscription) => {
        if (subscription.contextOnly) return false
        const ticket = state.tickets[subscription.ticketId]
        if (!ticket || ticket.state !== 'open') return false
        return (
          trigger.disposition.ticketIds.includes(subscription.ticketId) ||
          trigger.disposition.contextTicketIds.includes(subscription.ticketId)
        )
      })
    })
  }

  function handbackInput(input: HandbackInputInput): HandbackInputResult {
    const target = state.inputs[input.inputId]
    if (!target) throw superAgentError('inputNotFound', { inputId: input.inputId })
    const ticket = requireTicket(input.ticketId)
    if (target.ticketId !== ticket.ticketId) {
      throw superAgentError('notHandbackable', {
        ticketId: input.ticketId,
        inputId: target.inputId,
      })
    }
    if (ticket.state === 'ended') {
      throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
    }
    // 只有 fan-out/attach 投递的、可裁决（非 context）人消息才能交回；
    // 已被 answers 认领的消息是 Worker 的回答义务，不能交回。
    if (!target.human || target.context || target.triggerId === null) {
      throw superAgentError('notHandbackable', { inputId: target.inputId })
    }
    if (target.releasedAt !== null) {
      throw superAgentError('handedBack', { inputId: target.inputId })
    }
    if (ticket.answers.includes(target.inputId)) {
      throw superAgentError('notHandbackable', { inputId: target.inputId })
    }

    const at = atNow(input.at)
    const requeued = releaseHumanInput(ticket, target, at)
    nextOrdinal()
    recordWorkerAction({
      kind: 'handback',
      ticketId: ticket.ticketId,
      at,
      triggerId: target.triggerId,
      inputId: target.inputId,
      threadId: null,
      reason: input.reason,
    })
    return { input: target, ownersRemaining: followupOwners(target.triggerId), requeued }
  }

  function markUnrelated(input: MarkUnrelatedInput): MarkUnrelatedResult {
    const ticket = requireTicket(input.ticketId)
    if (ticket.state === 'ended') {
      throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
    }
    // 来源 Thread 与工单自己 follow 的 Thread（如 PR）不允许退订。
    if (input.threadId === ticket.threadId || ticket.follows.includes(input.threadId)) {
      throw superAgentError('subscriptionProtected', {
        ticketId: ticket.ticketId,
        threadId: input.threadId,
      })
    }
    const thread = state.threads[input.threadId]
    if (!thread) throw superAgentError('threadNotFound', { threadId: input.threadId })
    const subIndex = thread.subscriptions.findIndex(
      (subscription) => subscription.ticketId === ticket.ticketId,
    )
    if (subIndex < 0) {
      throw superAgentError('notSubscribed', {
        ticketId: ticket.ticketId,
        threadId: input.threadId,
      })
    }
    // 只退自己的订阅：其他工单在同 Thread 的订阅不受影响。
    thread.subscriptions.splice(subIndex, 1)

    // 交回本工单从该 Thread 的 Trigger 派生、未裁决的人消息。
    const at = atNow(input.at)
    const releasedInputIds: string[] = []
    const requeuedInputIds: string[] = []
    for (const inputId of [...ticket.inputIds]) {
      const candidate = state.inputs[inputId]
      if (!candidate || !candidate.human || candidate.context || candidate.triggerId === null) {
        continue
      }
      if (candidate.releasedAt !== null) continue
      if (ticket.answers.includes(inputId)) continue
      const trigger = state.triggers[candidate.triggerId]
      if (!trigger || !trigger.threadIds.includes(input.threadId)) continue
      if (releaseHumanInput(ticket, candidate, at)) requeuedInputIds.push(inputId)
      releasedInputIds.push(inputId)
    }
    nextOrdinal()
    recordWorkerAction({
      kind: 'threadUnrelated',
      ticketId: ticket.ticketId,
      at,
      triggerId: null,
      inputId: null,
      threadId: thread.threadId,
      reason: input.reason,
    })
    return { ticket, thread, releasedInputIds, requeuedInputIds }
  }

  function followForContext(input: FollowForContextInput): FollowForContextResult {
    const ticket = requireTicket(input.ticketId)
    if (ticket.state === 'ended') {
      throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
    }
    // 协议只带 threadId：必须引用已存在的 Thread，宿主不替 Worker 凭空造一条。
    const thread = state.threads[input.threadId]
    if (!thread) throw superAgentError('threadNotFound', { threadId: input.threadId })

    const at = atNow(input.at)
    const existing = thread.subscriptions.find(
      (subscription) => subscription.ticketId === ticket.ticketId,
    )
    let subscriptionCreated = false
    if (!existing) {
      thread.subscriptions.push({
        ticketId: ticket.ticketId,
        attachedAt: at,
        contextOnly: true,
      })
      subscriptionCreated = true
    }
    // 已有可裁决订阅时不降级：Worker 本来就能看这条 Thread 的上下文。
    if (subscriptionCreated) {
      nextOrdinal()
      recordWorkerAction({
        kind: 'threadFollow',
        ticketId: ticket.ticketId,
        at,
        triggerId: null,
        inputId: null,
        threadId: thread.threadId,
        reason: input.reason,
      })
    }
    return { ticket, thread, subscriptionCreated }
  }

  function attachTicket(input: AttachTicketInput): AttachTicketResult {
    const ticket = requireTicket(input.ticketId)
    if (ticket.state === 'ended') {
      throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
    }
    const trigger = state.triggers[input.triggerId]
    if (!trigger) throw superAgentError('triggerNotFound', { triggerId: input.triggerId })

    const consumedBySelf =
      trigger.disposition.ticketIds.includes(ticket.ticketId) ||
      trigger.disposition.contextTicketIds.includes(ticket.ticketId)
    // attach 订阅整条 Thread：Trigger 的全部 threadIds 都补上可裁决订阅（幂等）。
    const at = atNow(input.at)
    const ensureSubscriptions = (): void => {
      for (const threadId of trigger.threadIds) {
        const thread = ensureThread(threadId, trigger.source)
        if (!thread.subscriptions.some((subscription) => subscription.ticketId === ticket.ticketId)) {
          thread.subscriptions.push({
            ticketId: ticket.ticketId,
            attachedAt: at,
            contextOnly: false,
          })
        }
      }
    }

    if (consumedBySelf) {
      // 已消费过（含建单来源）：只补齐订阅，不重复投递；带回既有输入（若有）。
      ensureSubscriptions()
      const existing =
        ticket.inputIds
          .map((inputId) => state.inputs[inputId])
          .find((record) => record !== undefined && record.triggerId === trigger.triggerId) ?? null
      return { ticket, trigger, input: existing, duplicate: true }
    }

    // 已被该工单交回的消息不得再 attach 回原工单（handback 回流 Eval 语义）。
    const handedBackHere =
      ticket.inputIds
        .map((inputId) => state.inputs[inputId])
        .find(
          (record) =>
            record !== undefined &&
            record.triggerId === trigger.triggerId &&
            record.releasedAt !== null,
        ) ?? null
    if (handedBackHere) {
      throw superAgentError('handedBack', { inputId: handedBackHere.inputId })
    }

    // 人消息归存活 owner 期间，Router 只能 stop —— attach 被代码拒绝
    // （显式引用的语义判断在 Router，域层拦机械约束）。
    const owners = followupOwners(trigger.triggerId)
    if (owners.length > 0) {
      throw superAgentError('workerDecides', { triggerId: trigger.triggerId })
    }

    ensureSubscriptions()
    const added = addInput({
      ticketId: ticket.ticketId,
      requestId: `attach:${trigger.triggerId}:${ticket.ticketId}`,
      kind: 'trigger',
      human: trigger.human,
      context: !trigger.human,
      text: trigger.text,
      triggerId: trigger.triggerId,
      at,
    })
    return { ticket, trigger, input: added.input, duplicate: added.duplicate }
  }

  /**
   * T25 #98：已结束（非人工停止）工单被人消息唤醒。只把工单状态回 open 并落
   * `resumed` Input —— 不新建 Eval / Assignment，投递仍走 addInput 既有闸门。
   * 以下情况不唤醒：已停止（含 stopped）、非人消息、原 Mandate 已失效、
   * 该工单已消费或交回过这条消息。
   */
  function wakeTicket(input: WakeTicketInput): WakeTicketResult {
    const ticket = requireTicket(input.ticketId)
    const trigger = state.triggers[input.triggerId]
    if (!trigger) throw superAgentError('triggerNotFound', { triggerId: input.triggerId })

    if (ticket.state === 'open') {
      return { woken: false, reason: 'open', ticket, input: null, duplicate: false }
    }
    if (ticket.ended?.outcome === 'stopped') {
      return { woken: false, reason: 'stopped', ticket, input: null, duplicate: false }
    }
    // bot / CI 消息永不恢复已结束工单，只能进 Eval 候选。
    if (!trigger.human) {
      return { woken: false, reason: 'not-human', ticket, input: null, duplicate: false }
    }
    // 恢复不重复消费该工单已交回（或已消费）的消息。
    const previous =
      ticket.inputIds
        .map((inputId) => state.inputs[inputId])
        .find((record) => record !== undefined && record.triggerId === trigger.triggerId) ?? null
    if (previous) {
      return {
        woken: false,
        reason: previous.releasedAt !== null ? 'handedBack' : 'consumed',
        ticket,
        input: null,
        duplicate: true,
      }
    }
    const check = revalidateTicket(ticket.ticketId)
    if (!check.valid) {
      return {
        woken: false,
        reason: check.reason ?? 'revoked',
        ticket,
        input: null,
        duplicate: false,
      }
    }

    const previousEnd = ticket.ended
    const at = atNow(input.at)
    ticket.state = 'open'
    ticket.ended = null
    try {
      const added = addInput({
        ticketId: ticket.ticketId,
        requestId: input.requestId,
        kind: 'resumed',
        human: true,
        context: false,
        text: trigger.text,
        triggerId: trigger.triggerId,
        at,
      })
      return { woken: true, reason: null, ticket, input: added.input, duplicate: added.duplicate }
    } catch (err) {
      // addInput 落库失败时保持「已结束」，避免工单悬空。
      ticket.state = 'ended'
      ticket.ended = previousEnd
      throw err
    }
  }

  function pruneExpiredSubscriptions(input: { at?: string } = {}): string[] {
    const at = atNow(input.at)
    const pruned: string[] = []
    for (const thread of Object.values(state.threads)) {
      const alive = thread.subscriptions.filter((subscription) => {
        const ticket = state.tickets[subscription.ticketId]
        if (!ticket) return false
        if (ticket.state === 'open' || ticket.ended === null) return true
        // 人工停止的 Ticket 不再接收自动输入：订阅立即失效。
        if (ticket.ended.outcome === 'stopped') return false
        // 其余结束态：最多保留订阅寿命（缺省两周），期满停止轮询。
        return Date.parse(at) - Date.parse(ticket.ended.at) <= subscriptionTtlMs
      })
      if (alive.length !== thread.subscriptions.length) {
        for (const subscription of thread.subscriptions) {
          if (!alive.includes(subscription)) pruned.push(`${thread.threadId}:${subscription.ticketId}`)
        }
        thread.subscriptions = alive
      }
    }
    if (pruned.length > 0) nextOrdinal()
    return pruned
  }

  // ── T25 #97：显式 PR 引用建立 follows 订阅 ────────────────────────────

  /**
   * 工单跟随外部 Thread：记录 follows（终止信号按它结束工单）并加入可裁决
   * 订阅（后续评审/评论经 Ingestor fan-out 唤醒）。幂等：重复引用只补缺，
   * 不重复追加、不重复递增序号。
   */
  function followThread(input: FollowThreadInput): FollowThreadResult {
    const ticket = requireTicket(input.ticketId)
    if (ticket.state === 'ended') {
      throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
    }
    const at = atNow(input.at)
    const thread = ensureThread(input.threadId, input.source)
    let changed = false
    if (!ticket.follows.includes(input.threadId)) {
      ticket.follows.push(input.threadId)
      changed = true
    }
    if (!thread.subscriptions.some((subscription) => subscription.ticketId === ticket.ticketId)) {
      thread.subscriptions.push({
        ticketId: ticket.ticketId,
        attachedAt: at,
        contextOnly: false,
      })
      changed = true
    }
    if (changed) nextOrdinal()
    return { ticket, thread }
  }

  // ── T19 #89：PR 合并/关闭按 Thread 结束（followsDone） ────────────────

  /**
   * Thread 终止：结束来源或 follows 该 Thread 的开放工单，outcome 落
   * merged/closed（自然结束：Mandate 不撤回、订阅保留至寿命，follows
   * 保留审计）；与其它结束出口共用收尾（释放人消息、撤回 Attention、
   * 在途 Assignment 一并收尾）。
   */
  function followsDone(input: FollowsDoneInput): FollowsDoneResult {
    const at = atNow(input.at)
    const endedTickets: FollowsDoneEndedTicket[] = []
    for (const ticket of Object.values(state.tickets)) {
      if (ticket.state === 'ended') continue
      if (ticket.threadId !== input.threadId && !ticket.follows.includes(input.threadId)) continue
      const result = endTicketInternal(ticket, {
        outcome: input.outcome,
        by: input.by ?? 'user',
        reason: input.reason ?? (input.outcome === 'merged' ? 'pr-merged' : 'pr-closed'),
        at,
      })
      endedTickets.push({
        ticket: result.ticket,
        releasedInputIds: result.releasedInputIds,
        withdrawnAttentionIds: result.withdrawnAttentionIds,
      })
    }
    if (endedTickets.length > 0) nextOrdinal()
    return { threadId: input.threadId, outcome: input.outcome, endedTickets }
  }

  return {
    followupOwners,
    fastPathConsumed,
    handbackInput,
    markUnrelated,
    followForContext,
    attachTicket,
    wakeTicket,
    pruneExpiredSubscriptions,
    followThread,
    followsDone,
    revalidateTicket,
  }
}

export type SubscriptionCommands = ReturnType<typeof createSubscriptionCommands>
