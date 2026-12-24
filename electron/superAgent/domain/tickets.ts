/**
 * Trigger 摄入、建单/派工、Assignment 与输入落库（从 domain.ts 拆出）。
 */
import { superAgentError } from '../errors'
import { idempotencyKey } from '../idempotency'
import { superAgentTicketWorkerSessionId } from '../sessionId'
import { latestAssignmentOf, waitsForPerson } from '../stage'
import { canonical, type DomainCore } from './core'

/**
 * PA-16 / #145：合法的建单来源。只有 Router 和桌面直接派工能建 Ticket。
 * 其他来源（如队友无人值守请求）必须升级给 Router，不能直接建单。
 */
const AUTHORIZED_CREATORS = new Set<'router' | 'desktop'>(['router', 'desktop'])

/**
 * PA-16 / #145：校验建单来源。非 router/desktop 的 creator 抛 unauthorizedTicketCreation。
 * 返回经校验后的 creator 值（缺省 'desktop'）。
 */
function validateCreator(creator: 'router' | 'desktop' | undefined): 'router' | 'desktop' {
  const resolved = creator ?? 'desktop'
  if (!AUTHORIZED_CREATORS.has(resolved)) {
    throw superAgentError('unauthorizedTicketCreation', { creator: String(creator) })
  }
  return resolved
}
import type {
  AddInputCommand,
  AddInputResult,
  CreateTicketInput,
  CreateTicketResult,
  DispatchInput,
  DispatchResult,
  EndAssignmentInput,
  LaunchAssignmentInput,
  StartAssignmentInput,
  TriggerDraft,
  TriggerIntakeResult,
} from './types'
import type {
  SuperAgentAssignment,
  SuperAgentDecision,
  SuperAgentInput,
  SuperAgentMandate,
  SuperAgentTicket,
  SuperAgentTrigger,
} from '../model'

export function createTicketCommands(core: DomainCore) {
  const {
    state,
    newId,
    atNow,
    nextOrdinal,
    ensureThread,
    requireTicket,
    factsOf,
    findByIdempotencyKey,
    assertSameFact,
  } = core

  function intakeTrigger(draft: TriggerDraft): TriggerIntakeResult {
    const key = idempotencyKey('event', draft.key)
    const fingerprint = canonical(draft)
    const existing = findByIdempotencyKey(key)
    if (existing) {
      // Source 负责事件去重：重复投递即使携带了不同快照文本，也返回原 Trigger。
      return { trigger: state.triggers[existing.id], duplicate: true }
    }

    const at = atNow(draft.at)
    const trigger: SuperAgentTrigger = {
      triggerId: newId('trigger'),
      key: draft.key,
      ordinal: nextOrdinal(),
      source: draft.source,
      threadIds: [...draft.threadIds],
      actor: draft.actor,
      human: draft.human,
      addressed: draft.addressed ?? null,
      channel: draft.channel ?? null,
      url: draft.url ?? null,
      text: draft.text,
      at,
      meta: draft.meta ?? {},
      disposition: {
        filtered: null,
        ticketIds: [],
        contextTicketIds: [],
        requeued: false,
        handedBack: false,
        ackedAt: null,
      },
    }

    for (const threadId of trigger.threadIds) {
      const thread = ensureThread(threadId, draft.source)
      thread.triggerIds.push(trigger.triggerId)
      thread.pendingTriggerIds.push(trigger.triggerId)
    }

    state.triggers[trigger.triggerId] = trigger
    state.idempotency[key] = { kind: 'trigger', id: trigger.triggerId, fingerprint }
    return { trigger, duplicate: false }
  }

  /** 依赖边校验：只能指向已存在的票，不能自依赖或重复。 */
  function assertDependenciesValid(ticketId: string, dependsOn: string[]): void {
    const seen = new Set<string>()
    for (const depId of dependsOn) {
      if (depId === ticketId || seen.has(depId)) {
        throw superAgentError('invalidDispatch', { field: 'dependsOn' })
      }
      seen.add(depId)
      if (!state.tickets[depId]) throw superAgentError('ticketNotFound', { ticketId: depId })
    }
  }

  /** 建单核心（无幂等登记）：createTicket 与 dispatch 共用，幂等由各命令自己负责。 */
  function createTicketUnchecked(
    input: CreateTicketInput,
    key: string | null,
    fingerprint: string,
  ): CreateTicketResult {
    // PA-16 / #145：越权建单在核心路径拦截 —— 队友不能直接建单，只能升级 Router。
    const creator = validateCreator(input.creator)
    const at = atNow(input.at)
    const ticketId = newId('ticket')
    assertDependenciesValid(ticketId, input.dependsOn ?? [])
    const threadId = input.trigger.threadIds[0] ?? newId('thread')
    const thread = ensureThread(threadId, input.trigger.source)
    thread.title = input.title

    const intake = intakeTrigger({
      ...input.trigger,
      threadIds: input.trigger.threadIds.length > 0 ? input.trigger.threadIds : [threadId],
      at,
    })
    const trigger = intake.trigger
    if (!trigger.disposition.ticketIds.includes(ticketId)) {
      trigger.disposition.ticketIds.push(ticketId)
    }
    const pendingIndex = thread.pendingTriggerIds.indexOf(trigger.triggerId)
    if (pendingIndex >= 0) thread.pendingTriggerIds.splice(pendingIndex, 1)

    const mandate: SuperAgentMandate = {
      mandateId: newId('mandate'),
      ticketId,
      policyVersion: input.policyVersion ?? 1,
      strength: input.strength ?? 'explicit',
      basis: input.basis ?? 'addressed',
      actor: input.trigger.actor,
      scope: { repoRoot: input.repoRoot, paths: input.scopePaths ?? [] },
      matchedRules: [],
      createdAt: at,
      revokedAt: null,
    }

    const ticket: SuperAgentTicket = {
      ticketId,
      title: input.title,
      state: 'open',
      createdAt: at,
      origin: { triggerId: trigger.triggerId, triggerIds: [trigger.triggerId] },
      mandateId: mandate.mandateId,
      threadId,
      assignmentIds: [],
      inputIds: [],
      answers: [],
      attentionId: null,
      execution: { name: 'main', directory: input.repoRoot, assignmentId: null },
      follows: [],
      dependsOn: [...(input.dependsOn ?? [])],
      planId: input.planId ?? null,
      planning: input.planning === true,
      plan: null,
      displayText: input.displayText?.trim() || null,
      delivery: null,
      undelivered: [],
      reviewRemindedAt: null,
      ended: null,
      creator,
    }

    thread.subscriptions.push({ ticketId, attachedAt: at, contextOnly: false })

    state.mandates[mandate.mandateId] = mandate
    state.tickets[ticketId] = ticket
    if (key !== null) state.idempotency[key] = { kind: 'ticket', id: ticketId, fingerprint }

    return { ticket, mandate, thread, duplicate: false }
  }

  function createTicket(input: CreateTicketInput): CreateTicketResult {
    const key = idempotencyKey('request', input.requestId)
    const fingerprint = canonical({
      title: input.title,
      repoRoot: input.repoRoot,
      trigger: input.trigger,
      scopePaths: input.scopePaths ?? [],
      policyVersion: input.policyVersion ?? 1,
      strength: input.strength ?? 'explicit',
      basis: input.basis ?? 'addressed',
      dependsOn: input.dependsOn ?? [],
      planId: input.planId ?? null,
      planning: input.planning === true,
    })
    const existing = findByIdempotencyKey(key)
    if (existing) {
      assertSameFact(existing, fingerprint)
      const ticket = state.tickets[existing.id]
      return {
        ticket,
        mandate: state.mandates[ticket.mandateId],
        thread: state.threads[ticket.threadId],
        duplicate: true,
      }
    }

    return createTicketUnchecked(input, key, fingerprint)
  }

  function newAssignmentForTicket(
    ticket: SuperAgentTicket,
    at: string,
    initialState: 'pending' | 'running',
  ): SuperAgentAssignment {
    const latest = latestAssignmentOf(ticket.assignmentIds.map((id) => state.assignments[id]))
    const assignment: SuperAgentAssignment = {
      assignmentId: newId('assignment'),
      ticketId: ticket.ticketId,
      generation: latest ? latest.generation + 1 : 1,
      state: initialState,
      createdAt: at,
      startedAt: initialState === 'running' ? at : null,
      endedAt: null,
      endedReason: null,
      createdOrdinal: nextOrdinal(),
      endedOrdinal: null,
      report: null,
      deliveredAt: null,
      idleAt: null,
    }
    state.assignments[assignment.assignmentId] = assignment
    ticket.assignmentIds.push(assignment.assignmentId)
    ticket.execution.assignmentId = assignment.assignmentId
    return assignment
  }

  function dispatch(input: DispatchInput): DispatchResult {
    if (input.title.trim() === '' || input.text.trim() === '') {
      throw superAgentError('invalidDispatch', { requestId: input.requestId })
    }

    const key = idempotencyKey('request', input.requestId)
    const fingerprint = canonical({
      kind: 'dispatch',
      ...(input.model ? { model: input.model } : {}),
      ...(input.resumeTicketId ? { resumeTicketId: input.resumeTicketId } : {}),
      title: input.title,
      repoRoot: input.repoRoot,
      text: input.text,
      contextPaths: input.contextPaths ?? [],
      attachments: input.attachments ?? [],
      policyVersion: input.policyVersion ?? 1,
      dependsOn: input.dependsOn ?? [],
      planId: input.planId ?? null,
      planning: input.planning === true,
      strength: input.strength ?? 'explicit',
      basis: input.basis ?? 'addressed',
    })
    const existing = findByIdempotencyKey(key)
    if (existing) {
      assertSameFact(existing, fingerprint)
      const ticket = state.tickets[existing.id]
      const assignment = state.assignments[ticket.assignmentIds[0]]
      return {
        ticket,
        decision: state.decisions[ticket.ticketId],
        mandate: state.mandates[ticket.mandateId],
        assignment,
        duplicate: true,
      }
    }

    let resumeSessionId: string | null = null
    if (input.resumeTicketId !== undefined) {
      const source = state.tickets[input.resumeTicketId]
      if (!source) throw superAgentError('ticketNotFound', { ticketId: input.resumeTicketId })
      if (source.state !== 'ended') {
        throw superAgentError('invalidDispatch', { requestId: input.requestId, resumeTicketId: input.resumeTicketId })
      }
      resumeSessionId = superAgentTicketWorkerSessionId(source)
      const shared = Object.values(state.tickets).some(
        (ticket) => ticket.state === 'open' && superAgentTicketWorkerSessionId(ticket) === resumeSessionId,
      )
      if (shared) {
        throw superAgentError('invalidDispatch', { requestId: input.requestId, resumeTicketId: input.resumeTicketId })
      }
    }

    const at = atNow(input.at)
    // Desktop 显式派工：source='desktop'、strength='explicit'、basis='addressed'，
    // 产生 Decision → Mandate → pending Assignment 的审计链。
    const created = createTicketUnchecked(
      {
        requestId: input.requestId,
        title: input.title,
        repoRoot: input.repoRoot,
        trigger: {
          key: `desktop-dispatch:${input.requestId}`,
          source: 'desktop',
          threadIds: [],
          actor: input.actor,
          human: true,
          addressed: 'direct',
          text: input.text,
          at,
        },
        policyVersion: input.policyVersion,
        strength: input.strength,
        basis: input.basis,
        dependsOn: input.dependsOn,
        planId: input.planId,
        planning: input.planning,
        displayText: input.displayText,
        creator: input.creator,
      },
      key,
      fingerprint,
    )

    const decision: SuperAgentDecision = {
      decisionId: newId('decision'),
      ticketId: created.ticket.ticketId,
      triggerId: created.ticket.origin.triggerId,
      action: 'accept',
      source: 'desktop',
      actor: input.actor,
      human: true,
      policyVersion: created.mandate.policyVersion,
      strength: created.mandate.strength,
      basis: created.mandate.basis,
      at,
    }
    state.decisions[created.ticket.ticketId] = decision
    if (input.model) created.ticket.execution.model = input.model
    if (resumeSessionId) created.ticket.execution.sessionId = resumeSessionId

    const assignment = newAssignmentForTicket(created.ticket, at, 'pending')

    return {
      ticket: created.ticket,
      decision,
      mandate: created.mandate,
      assignment,
      duplicate: false,
    }
  }

  function startAssignment(input: StartAssignmentInput): SuperAgentAssignment {
    const ticket = requireTicket(input.ticketId)
    if (ticket.state === 'ended') throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })

    const latest = latestAssignmentOf(ticket.assignmentIds.map((id) => state.assignments[id]))
    if (latest && (latest.state === 'pending' || latest.state === 'running')) {
      throw superAgentError('notRetryable', { ticketId: ticket.ticketId })
    }

    return newAssignmentForTicket(ticket, atNow(input.at), 'running')
  }

  /** Scheduler 专用：把 pending Assignment 标记为 running 并落 startedAt。 */
  function launchAssignment(input: LaunchAssignmentInput): SuperAgentAssignment {
    const assignment = state.assignments[input.assignmentId]
    if (!assignment) {
      throw superAgentError('assignmentNotFound', { assignmentId: input.assignmentId })
    }
    if (assignment.state !== 'pending') {
      throw superAgentError('assignmentNotPending', { assignmentId: input.assignmentId })
    }

    assignment.state = 'running'
    assignment.startedAt = atNow(input.at)
    return assignment
  }

  function endAssignment(input: EndAssignmentInput): SuperAgentAssignment {
    const assignment = state.assignments[input.assignmentId]
    if (!assignment) {
      throw superAgentError('assignmentNotFound', { assignmentId: input.assignmentId })
    }
    if (assignment.state === 'ended' || assignment.state === 'interrupted') return assignment

    const at = atNow(input.at)
    assignment.state = input.reason === 'interrupted' ? 'interrupted' : 'ended'
    assignment.endedAt = at
    assignment.endedReason = input.reason
    assignment.endedOrdinal = nextOrdinal()
    if (assignment.idleAt === null) assignment.idleAt = at
    return assignment
  }

  function bindTriggerToTicket(
    ticket: SuperAgentTicket,
    triggerId: string,
    context: boolean,
    at: string,
  ): void {
    const trigger = state.triggers[triggerId]
    if (!trigger) return
    const target = context ? trigger.disposition.contextTicketIds : trigger.disposition.ticketIds
    if (!target.includes(ticket.ticketId)) target.push(ticket.ticketId)
    trigger.disposition.ackedAt = at
    const threadId = trigger.threadIds[0]
    const thread = threadId ? state.threads[threadId] : undefined
    if (thread) {
      const pendingIndex = thread.pendingTriggerIds.indexOf(triggerId)
      if (pendingIndex >= 0) thread.pendingTriggerIds.splice(pendingIndex, 1)
    }
  }

  function addInput(command: AddInputCommand): AddInputResult {
    const ticket = requireTicket(command.ticketId)
    if (ticket.state === 'ended') throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })

    const key = idempotencyKey('request', command.requestId)
    const fingerprint = canonical({
      ticketId: command.ticketId,
      kind: command.kind,
      human: command.human,
      context: command.context ?? false,
      note: command.note ?? null,
      text: command.text ?? null,
      triggerId: command.triggerId ?? null,
    })
    const existing = findByIdempotencyKey(key)
    if (existing) {
      assertSameFact(existing, fingerprint)
      const input = state.inputs[existing.id]
      return {
        input,
        gated: input.status === 'pending',
        delivered: input.status === 'delivered' || input.status === 'read',
        duplicate: true,
      }
    }

    const facts = factsOf(ticket)
    const gateWasClosed = waitsForPerson(facts)
    // 仅上下文输入不投递、不唤醒，也不能替人解除 blocked/failed。
    // wake 是宿主修复输入（status 请求）的专用通道：它不改变 human 事实，
    // 只让补报告请求穿过 protocol-failure 的闸门。
    const wakesTicket = (command.human || command.wake === true) && !(command.context ?? false)
    const gated = gateWasClosed && !wakesTicket
    const latest = latestAssignmentOf(facts.assignments)
    const canDeliver = latest !== null && (latest.state === 'pending' || latest.state === 'running')
    // T11 #81：暂停期间新 Input 只落库不投递（活动 turn 不打断，消息不丢）。
    const delivered = !gated && canDeliver && !state.paused
    const at = atNow(command.at)

    if (command.triggerId && !state.triggers[command.triggerId]) {
      throw superAgentError('triggerNotFound', { triggerId: command.triggerId })
    }

    const input: SuperAgentInput = {
      inputId: newId('input'),
      ticketId: ticket.ticketId,
      ordinal: nextOrdinal(),
      kind: command.kind,
      status: delivered ? 'delivered' : 'pending',
      human: command.human,
      context: command.context ?? false,
      note: command.note ?? null,
      text: command.text ?? null,
      triggerId: command.triggerId ?? null,
      requestId: command.requestId,
      at,
      readAt: null,
      deliveredTo: delivered ? latest?.assignmentId ?? null : null,
      deliveredAt: delivered ? at : null,
      releasedAt: null,
    }

    state.inputs[input.inputId] = input
    ticket.inputIds.push(input.inputId)
    if (input.triggerId) bindTriggerToTicket(ticket, input.triggerId, input.context, at)
    state.idempotency[key] = { kind: 'input', id: input.inputId, fingerprint }

    // 人工消息解除 blocked/failed 时复用原 Assignment：不新建、不递增 generation。
    if (gateWasClosed && command.human && delivered) {
      ticket.execution.assignmentId = latest?.assignmentId ?? ticket.execution.assignmentId
    }

    return { input, gated, delivered, duplicate: false }
  }

  return {
    intakeTrigger,
    createTicket,
    newAssignmentForTicket,
    dispatch,
    startAssignment,
    launchAssignment,
    endAssignment,
    addInput,
  }
}

export type TicketCommands = ReturnType<typeof createTicketCommands>
