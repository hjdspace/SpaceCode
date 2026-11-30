/**
 * 输入投递对账：重投、接受、未知与失败（从 domain.ts 拆出）。
 */
import { superAgentError } from '../errors'
import { latestAssignmentOf } from '../stage'
import type { DomainCore } from './core'
import type {
  DeliverInputInput,
  FailDeliveryInput,
  MarkInputUncertainInput,
  MarkInputUncertainResult,
  RequeueInputInput,
} from './types'
import type { SuperAgentAttention, SuperAgentInput, SuperAgentTicket } from '../model'

export function createInputCommands(core: DomainCore) {
  const { state, newId, atNow, requireTicket, factsOf } = core

  /** T09 #79：requestId 对账可证明未接受（已投未读退回 pending）时才允许重投。 */
  function requeueInput(input: RequeueInputInput): SuperAgentInput {
    const target = state.inputs[input.inputId]
    if (!target) throw superAgentError('inputNotFound', { inputId: input.inputId })
    const ticket = requireTicket(target.ticketId)
    if (ticket.state === 'ended') throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
    if (target.status !== 'delivered') {
      throw superAgentError('conflict', { inputId: target.inputId, status: target.status })
    }

    target.status = 'pending'
    target.deliveredTo = null
    target.deliveredAt = null
    return target
  }

  /** T09 #79：投递被接受后把 pending 的 Input 落盘为 delivered；已 delivered 幂等。 */
  function deliverInput(input: DeliverInputInput): SuperAgentInput {
    const target = state.inputs[input.inputId]
    if (!target) throw superAgentError('inputNotFound', { inputId: input.inputId })
    const ticket = requireTicket(target.ticketId)
    if (ticket.state === 'ended') throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
    if (target.status === 'delivered') return target
    if (target.status !== 'pending') {
      throw superAgentError('conflict', { inputId: target.inputId, status: target.status })
    }
    const facts = factsOf(ticket)
    const latest = latestAssignmentOf(facts.assignments)
    if (!latest || (latest.state !== 'pending' && latest.state !== 'running')) {
      throw superAgentError('assignmentNotPending', { assignmentId: latest?.assignmentId ?? '' })
    }
    const at = atNow(input.at)
    target.status = 'delivered'
    target.deliveredTo = latest.assignmentId
    target.deliveredAt = at
    return target
  }

  /**
   * T09 #79：投递结果未知时标 uncertain 并产生 delivery Attention，让人看见，
   * 禁止盲目重投；重复标记幂等，不新建第二条 Attention。
   */
  function markInputUncertain(input: MarkInputUncertainInput): MarkInputUncertainResult {
    const target = state.inputs[input.inputId]
    if (!target) throw superAgentError('inputNotFound', { inputId: input.inputId })
    const ticket = requireTicket(target.ticketId)
    if (ticket.state === 'ended') throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })

    const existing = Object.values(state.attentions).find(
      (candidate) =>
        candidate.ticketId === ticket.ticketId &&
        candidate.kind === 'delivery' &&
        candidate.status === 'open' &&
        candidate.askedBy === target.inputId,
    )
    if (target.status === 'uncertain' || existing) {
      target.status = 'uncertain'
      return { input: target, attentionId: existing?.attentionId ?? null, duplicate: true }
    }

    target.status = 'uncertain'
    const facts = factsOf(ticket)
    const latest = latestAssignmentOf(facts.assignments)
    const attention: SuperAgentAttention = {
      attentionId: newId('attention'),
      ticketId: ticket.ticketId,
      assignmentId: target.deliveredTo ?? latest?.assignmentId ?? target.inputId,
      kind: 'delivery',
      question: input.reason ?? 'delivery-uncertain',
      askedBy: target.inputId,
      askedAt: atNow(input.at),
      status: 'open',
      answers: [],
      answeredAt: null,
      sessionId: null,
      requestId: null,
    }
    state.attentions[attention.attentionId] = attention
    ticket.attentionId = ticket.attentionId ?? attention.attentionId
    return { input: target, attentionId: attention.attentionId, duplicate: false }
  }

  function failDelivery(input: FailDeliveryInput): SuperAgentTicket {
    const failed = state.inputs[input.inputId]
    if (!failed) throw superAgentError('inputNotFound', { inputId: input.inputId })
    const ticket = requireTicket(failed.ticketId)
    if (ticket.state === 'ended') throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })

    const at = atNow(input.at)
    failed.status = 'failed'
    ticket.delivery = { inputId: failed.inputId, error: input.error, at }
    if (!ticket.undelivered.includes(failed.inputId)) ticket.undelivered.push(failed.inputId)
    return ticket
  }

  return {
    requeueInput,
    deliverInput,
    markInputUncertain,
    failDelivery,
  }
}

export type InputCommands = ReturnType<typeof createInputCommands>
