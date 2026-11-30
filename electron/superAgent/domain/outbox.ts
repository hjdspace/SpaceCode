/**
 * Outbox 入列与回写（受控 reply 授权链，§6.4；从 domain.ts 拆出）。
 */
import { superAgentError } from '../errors'
import { idempotencyKey } from '../idempotency'
import {
  SUPER_AGENT_OUTBOX_BACKOFF_BASE_MS,
  SUPER_AGENT_OUTBOX_BACKOFF_CAP_MS,
} from './constants'
import { canonical, type DomainCore } from './core'
import type {
  EnqueueOutboxInput,
  EnqueueOutboxResult,
  SettleOutboxInput,
  SettleOutboxResult,
} from './types'
import type {
  SuperAgentInput,
  SuperAgentOutboxMessage,
  SuperAgentOutboxPayload,
  SuperAgentTicket,
} from '../model'

export function createOutboxCommands(core: DomainCore) {
  const { state, atNow, nextOrdinal, requireTicket, stageOf, findByIdempotencyKey, assertSameFact } = core

  // ── T18 #88：Outbox 入列与回写（受控 reply 授权链见 §6.4） ─────────

  function requireHumanInputOfTicket(ticket: SuperAgentTicket, inputId: string | null): SuperAgentInput {
    const input = inputId !== null ? state.inputs[inputId] : undefined
    if (!input || input.ticketId !== ticket.ticketId || !input.human) {
      throw superAgentError('notAsker', { ticketId: ticket.ticketId, inputId: inputId ?? '' })
    }
    return input
  }

  /**
   * 受控 reply 授权链：
   *  - acknowledgement：指向到达本工单的人消息，工单已结束拒绝（ackEnded）；
   *  - answer：指向 Worker 用 answers 认领过的人问题（未认领 → noAnswer）；
   *  - result：只在 ready / completed / merged / dropped 允许，progress 不冒充
   *    结果（引用的 Report kind 必须是 ready/dropped，否则 notReady）；
   *  - attention：必须匹配当前未清除 Attention 的文本（notAttention）。
   */
  function validateOutboxReply(
    ticket: SuperAgentTicket,
    payload: Extract<SuperAgentOutboxPayload, { kind: 'reply' }>,
  ): void {
    if (payload.text.trim() === '') {
      throw superAgentError('invalidOutbound', { ticketId: ticket.ticketId })
    }

    if (payload.replyType === 'acknowledgement') {
      if (ticket.state === 'ended') {
        throw superAgentError('ackEnded', { ticketId: ticket.ticketId })
      }
      requireHumanInputOfTicket(ticket, payload.inReplyTo)
      return
    }

    if (payload.replyType === 'answer') {
      if (ticket.state === 'ended') {
        throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
      }
      const input = requireHumanInputOfTicket(ticket, payload.inReplyTo)
      if (!ticket.answers.includes(input.inputId)) {
        throw superAgentError('noAnswer', { ticketId: ticket.ticketId, inputId: input.inputId })
      }
      return
    }

    if (payload.replyType === 'result') {
      if (ticket.state === 'ended') {
        const outcome = ticket.ended?.outcome
        if (outcome !== 'completed' && outcome !== 'merged' && outcome !== 'dropped') {
          throw superAgentError('notReady', { ticketId: ticket.ticketId })
        }
      } else if (stageOf(ticket.ticketId) !== 'person/review') {
        throw superAgentError('notReady', { ticketId: ticket.ticketId })
      }
      const reportId = payload.reportId
      const report =
        reportId !== null
          ? Object.values(state.reports).find(
              (candidate) =>
                candidate.ticketId === ticket.ticketId && candidate.reportId === reportId,
            )
          : undefined
      if (!report) {
        throw superAgentError('invalidOutbound', { ticketId: ticket.ticketId })
      }
      // progress 不外发为结果：只有 ready/dropped 报告可以作为结果引用
      if (report.kind !== 'ready' && report.kind !== 'dropped') {
        throw superAgentError('notReady', { ticketId: ticket.ticketId })
      }
      return
    }

    // replyType === 'attention'
    const attentionId = payload.attentionId
    const attention = attentionId !== null ? state.attentions[attentionId] : undefined
    if (
      !attention ||
      attention.ticketId !== ticket.ticketId ||
      attention.status !== 'open' ||
      attention.question !== payload.text
    ) {
      throw superAgentError('notAttention', { attentionId: attentionId ?? '' })
    }
  }

  function enqueueOutboxMessage(input: EnqueueOutboxInput): EnqueueOutboxResult {
    const ticket = requireTicket(input.ticketId)
    const channel = input.channel.trim()
    if (channel === '') {
      throw superAgentError('invalidOutbound', { messageId: input.messageId })
    }
    const payload = input.payload

    // messageId 永久去重：即使消息已 sent/withdrawn，重复入列仍返回原消息
    const key = idempotencyKey('message', input.messageId)
    const fingerprint = canonical({ ticketId: ticket.ticketId, channel, payload })
    const existing = findByIdempotencyKey(key)
    if (existing) {
      assertSameFact(existing, fingerprint)
      return { message: state.outbox[existing.id], duplicate: true }
    }

    switch (payload.kind) {
      case 'launch': {
        const assignment = state.assignments[payload.assignmentId]
        if (!assignment || assignment.ticketId !== ticket.ticketId) {
          throw superAgentError('assignmentNotFound', { assignmentId: payload.assignmentId })
        }
        if (ticket.state === 'ended') {
          throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
        }
        break
      }
      case 'delivery': {
        const target = state.inputs[payload.inputId]
        if (!target || target.ticketId !== ticket.ticketId) {
          throw superAgentError('inputNotFound', { inputId: payload.inputId })
        }
        if (ticket.state === 'ended') {
          throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
        }
        break
      }
      case 'relay': {
        const relayed = Object.values(state.reports).find(
          (candidate) =>
            candidate.ticketId === ticket.ticketId && candidate.reportId === payload.reportId,
        )
        if (!relayed) {
          throw superAgentError('invalidOutbound', { messageId: input.messageId })
        }
        if (ticket.state === 'ended') {
          throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
        }
        break
      }
      case 'reviewReminder': {
        if (ticket.state === 'ended') {
          throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
        }
        break
      }
      case 'reply': {
        validateOutboxReply(ticket, payload)
        // 同一问题只提醒一次：同一 open Attention 已有未发出的 attention
        // 回复时，不同 messageId 的重复外发也返回原消息
        if (payload.replyType === 'attention' && payload.attentionId !== null) {
          const sameAttention = Object.values(state.outbox).find(
            (candidate) =>
              candidate.status === 'pending' &&
              candidate.payload.kind === 'reply' &&
              candidate.payload.replyType === 'attention' &&
              candidate.payload.attentionId === payload.attentionId,
          )
          if (sameAttention) return { message: sameAttention, duplicate: true }
        }
        break
      }
    }

    const at = atNow(input.at)
    const message: SuperAgentOutboxMessage = {
      messageId: input.messageId,
      ticketId: ticket.ticketId,
      channel,
      kind: payload.kind,
      ordinal: nextOrdinal(),
      status: 'pending',
      createdAt: at,
      payload,
      attempts: 0,
      nextAttemptAt: null,
      lastError: null,
      sentAt: null,
      receipt: null,
      withdrawnAt: null,
    }
    state.outbox[message.messageId] = message
    state.idempotency[key] = { kind: 'message', id: message.messageId, fingerprint }
    return { message, duplicate: false }
  }

  function settleOutboxMessage(input: SettleOutboxInput): SettleOutboxResult {
    const message = state.outbox[input.messageId]
    if (!message) {
      throw superAgentError('invalidOutbound', { messageId: input.messageId })
    }
    // 终态幂等：sent/dropped/withdrawn 的重复回写返回原消息
    if (message.status !== 'pending') return { message, duplicate: true }

    const at = atNow(input.at)
    if (input.outcome === 'sent') {
      message.status = 'sent'
      message.sentAt = at
      message.receipt = input.receipt ?? null
    } else if (input.outcome === 'waiting') {
      message.attempts += 1
      const backoffMs = Math.min(
        SUPER_AGENT_OUTBOX_BACKOFF_BASE_MS * 2 ** (message.attempts - 1),
        SUPER_AGENT_OUTBOX_BACKOFF_CAP_MS,
      )
      message.nextAttemptAt = new Date(Date.parse(at) + backoffMs).toISOString()
      message.lastError = input.error ?? null
    } else {
      message.status = 'dropped'
      message.lastError = input.error ?? null
      message.nextAttemptAt = null
    }
    return { message, duplicate: false }
  }

  return {
    enqueueOutboxMessage,
    settleOutboxMessage,
  }
}

export type OutboxCommands = ReturnType<typeof createOutboxCommands>
