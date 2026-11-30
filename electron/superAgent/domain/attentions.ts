/**
 * Attention 就地作答与 Worker 权限请求（从 domain.ts 拆出）。
 */
import { superAgentError } from '../errors'
import { idempotencyKey } from '../idempotency'
import type { DomainCore } from './core'
import type { TicketCommands } from './tickets'
import type {
  AnswerAttentionCommand,
  AnswerAttentionResult,
  AnswerPermissionCommand,
  AnswerPermissionResult,
  RequestPermissionCommand,
  RequestPermissionResult,
  WithdrawPermissionInput,
} from './types'
import type { SuperAgentAttention } from '../model'

export function createAttentionCommands(core: DomainCore, tickets: TicketCommands) {
  const { state, newId, atNow, requireTicket } = core
  const { addInput } = tickets

  /**
   * T08 #78：就地回答 Attention。回答经 addInput 既有接缝落成领域 Input 并
   * 投递给对应 Worker；Attention 保持 open 直到 Worker 用 answers 认领，
   * 认领前允许补充回答（追加到 attention.answers）。
   */
  function answerAttention(command: AnswerAttentionCommand): AnswerAttentionResult {
    const attention = state.attentions[command.attentionId]
    if (!attention) {
      throw superAgentError('notAttention', { attentionId: command.attentionId })
    }

    // 幂等重试：返回原输入与 Attention 当前状态（可能已被认领/撤回）。
    const key = idempotencyKey('request', command.requestId)
    const existing = state.idempotency[key]
    if (existing) {
      if (existing.kind !== 'input') throw superAgentError('conflict', { key: existing.kind })
      const input = state.inputs[existing.id]
      if (
        !input ||
        input.ticketId !== attention.ticketId ||
        input.kind !== 'text' ||
        !input.human ||
        input.text !== command.text
      ) {
        throw superAgentError('conflict', { key: existing.kind })
      }
      return {
        attention,
        input,
        delivered: input.status === 'delivered' || input.status === 'read',
        gated: input.status === 'pending',
        duplicate: true,
      }
    }

    if (attention.status !== 'open') {
      throw superAgentError('notAttention', { attentionId: command.attentionId })
    }
    if (attention.kind !== 'question') {
      throw superAgentError('notQuestion', { attentionId: command.attentionId })
    }
    if (command.text.trim() === '') {
      throw superAgentError('invalidAnswer', { attentionId: command.attentionId })
    }

    const added = addInput({
      ticketId: attention.ticketId,
      requestId: command.requestId,
      kind: 'text',
      human: true,
      text: command.text,
      at: command.at,
    })
    if (!attention.answers.includes(added.input.inputId)) {
      attention.answers.push(added.input.inputId)
    }
    return {
      attention,
      input: added.input,
      delivered: added.delivered,
      gated: added.gated,
      duplicate: added.duplicate,
    }
  }

  /**
   * T23 #94：Worker 权限请求落成持久 Attention，按 sessionId+requestId 幂等。
   * 权限等待不是一轮结束：这里只记领域事实，槽位释放由 Scheduler 的
   * holdForPermission 负责，回答路径也先经 Scheduler 重新取得槽位。
   */
  function requestPermission(command: RequestPermissionCommand): RequestPermissionResult {
    const ticket = requireTicket(command.ticketId)
    if (ticket.state === 'ended') throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })

    const existing = Object.values(state.attentions).find(
      (candidate) =>
        candidate.kind === 'permission' &&
        candidate.sessionId === command.sessionId &&
        candidate.requestId === command.requestId,
    )
    if (existing) return { attention: existing, duplicate: true }

    const assignment = state.assignments[command.assignmentId]
    if (!assignment || assignment.ticketId !== ticket.ticketId) {
      throw superAgentError('assignmentNotFound', { assignmentId: command.assignmentId })
    }

    const attention: SuperAgentAttention = {
      attentionId: newId('attention'),
      ticketId: ticket.ticketId,
      assignmentId: command.assignmentId,
      kind: 'permission',
      question: command.question,
      askedBy: command.assignmentId,
      askedAt: atNow(command.at),
      status: 'open',
      answers: [],
      answeredAt: null,
      sessionId: command.sessionId,
      requestId: command.requestId,
    }
    state.attentions[attention.attentionId] = attention
    ticket.attentionId = ticket.attentionId ?? attention.attentionId
    return { attention, duplicate: false }
  }

  /** T23 #94：权限应答已送达引擎 —— 关闭对应 Attention，重复关闭幂等。 */
  function answerPermission(command: AnswerPermissionCommand): AnswerPermissionResult {
    const attention = state.attentions[command.attentionId]
    if (!attention) throw superAgentError('notAttention', { attentionId: command.attentionId })
    if (attention.kind !== 'permission') {
      throw superAgentError('notPermission', { attentionId: command.attentionId })
    }
    if (attention.status === 'answered') return { attention, duplicate: true }
    if (attention.status !== 'open') {
      throw superAgentError('notAttention', { attentionId: command.attentionId })
    }

    attention.status = 'answered'
    attention.answeredAt = atNow(command.at)
    const ticket = state.tickets[attention.ticketId]
    if (ticket && ticket.attentionId === attention.attentionId) ticket.attentionId = null
    return { attention, duplicate: false }
  }

  /** T23 #94：引擎撤回权限请求（中止/退出）—— 只撤回仍未关闭的那一条。 */
  function withdrawPermission(input: WithdrawPermissionInput): SuperAgentAttention | null {
    const attention = Object.values(state.attentions).find(
      (candidate) =>
        candidate.kind === 'permission' &&
        candidate.status === 'open' &&
        candidate.sessionId === input.sessionId &&
        candidate.requestId === input.requestId,
    )
    if (!attention) return null

    attention.status = 'withdrawn'
    const ticket = state.tickets[attention.ticketId]
    if (ticket && ticket.attentionId === attention.attentionId) ticket.attentionId = null
    return attention
  }

  return {
    answerAttention,
    requestPermission,
    answerPermission,
    withdrawPermission,
  }
}

export type AttentionCommands = ReturnType<typeof createAttentionCommands>
