/**
 * Worker Report 落库与 Attention 收口（从 domain.ts 拆出）。
 */
import { superAgentError } from '../errors'
import { idempotencyKey } from '../idempotency'
import { canonical, type DomainCore } from './core'
import type { LifecycleCommands } from './lifecycle'
import type { ReportCommand, ReportResult } from './types'
import type { SuperAgentAttention, SuperAgentReport } from '../model'

export function createReportCommands(core: DomainCore, lifecycle: LifecycleCommands) {
  const { state, newId, atNow, nextOrdinal, requireTicket, findByIdempotencyKey, assertSameFact } = core
  const { endTicketInternal, withdrawOpenAttentions } = lifecycle

  function report(command: ReportCommand): ReportResult {
    const ticket = requireTicket(command.ticketId)
    const assignment = state.assignments[command.assignmentId]
    if (!assignment || assignment.ticketId !== ticket.ticketId) {
      throw superAgentError('assignmentNotFound', { assignmentId: command.assignmentId })
    }

    const answers = [...new Set(command.answers ?? [])]
    const key = idempotencyKey('report', command.assignmentId, command.reportId)
    const fingerprint = canonical({
      ticketId: command.ticketId,
      assignmentId: command.assignmentId,
      reportId: command.reportId,
      kind: command.kind,
      summary: command.summary,
      question: command.question ?? null,
      askedBy: command.askedBy ?? null,
      answers,
      details: command.details ?? null,
      artifacts: command.artifacts ?? [],
    })
    const existing = findByIdempotencyKey(key)
    if (existing) {
      assertSameFact(existing, fingerprint)
      const original = state.reports[existing.id]
      return { report: original, duplicate: true, attentionId: original.attentionId ?? null }
    }

    if (ticket.state === 'ended') throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
    if (assignment.state === 'ended' || assignment.state === 'interrupted') {
      throw superAgentError('assignmentEnded', { assignmentId: assignment.assignmentId })
    }

    const question = command.question ?? null
    const askedBy = command.askedBy ?? null

    if (question !== null && (command.kind === 'ready' || answers.length > 0)) {
      throw superAgentError('questionWithResult', { ticketId: ticket.ticketId })
    }

    if (question !== null && !askedBy) {
      throw superAgentError('askerWithoutQuestion', { ticketId: ticket.ticketId })
    }

    if (askedBy !== null) {
      const asker = state.inputs[askedBy]
      if (!asker || asker.ticketId !== ticket.ticketId || !asker.human) {
        throw superAgentError('notAsker', { ticketId: ticket.ticketId, inputId: askedBy })
      }
    }

    for (const inputId of answers) {
      const input = state.inputs[inputId]
      if (!input || input.ticketId !== ticket.ticketId || !input.human) {
        throw superAgentError('notAnswerable', { ticketId: ticket.ticketId, inputId })
      }
      if (ticket.answers.includes(inputId)) {
        throw superAgentError('notAnswerable', { ticketId: ticket.ticketId, inputId })
      }
      const attention = Object.values(state.attentions).find(
        (candidate) =>
          candidate.ticketId === ticket.ticketId &&
          candidate.status === 'open' &&
          (candidate.askedBy === inputId || candidate.answers.includes(inputId)),
      )
      if (!attention) {
        throw superAgentError('notAnswerable', { ticketId: ticket.ticketId, inputId })
      }
    }

    const at = atNow(command.at)
    const report: SuperAgentReport = {
      reportId: command.reportId,
      assignmentId: assignment.assignmentId,
      ticketId: ticket.ticketId,
      ordinal: nextOrdinal(),
      kind: command.kind,
      summary: command.summary,
      at,
      question,
      askedBy,
      answers,
      attentionId: null,
      details: command.details ?? null,
      artifacts: command.artifacts ?? [],
    }

    state.reports[key] = report
    state.idempotency[key] = { kind: 'report', id: key, fingerprint }
    assignment.report = report
    if (command.kind === 'waiting') assignment.idleAt = at

    let attentionId: string | null = null

    if (answers.length > 0) {
      for (const inputId of answers) {
        for (const attention of Object.values(state.attentions)) {
          if (
            attention.ticketId === ticket.ticketId &&
            attention.status === 'open' &&
            (attention.askedBy === inputId || attention.answers.includes(inputId))
          ) {
            attention.status = 'answered'
            // 认领的回答并入审计：保留已提交的补充回答，不覆盖。
            if (!attention.answers.includes(inputId)) attention.answers.push(inputId)
            attention.answeredAt = at
            attentionId = attention.attentionId
            if (ticket.attentionId === attention.attentionId) ticket.attentionId = null
          }
        }
        if (!ticket.answers.includes(inputId)) ticket.answers.push(inputId)
      }
    }

    if (question !== null) {
      // 相同问题只提醒一次：同工单同文本的问题仍处于 open 时不新建、不撤回。
      const existingOpen = Object.values(state.attentions).find(
        (candidate) =>
          candidate.ticketId === ticket.ticketId &&
          candidate.kind === 'question' &&
          candidate.status === 'open' &&
          candidate.question === question,
      )
      if (existingOpen) {
        attentionId = existingOpen.attentionId
      } else {
        // 新问题替换旧问题：旧的未发出问题必须撤回，不能出现两条矛盾气泡。
        withdrawOpenAttentions(ticket, at)
        const attention: SuperAgentAttention = {
          attentionId: newId('attention'),
          ticketId: ticket.ticketId,
          assignmentId: assignment.assignmentId,
          kind: 'question',
          question,
          askedBy: askedBy as string,
          askedAt: at,
          status: 'open',
          answers: [],
          answeredAt: null,
          sessionId: null,
          requestId: null,
        }
        state.attentions[attention.attentionId] = attention
        ticket.attentionId = attention.attentionId
        attentionId = attention.attentionId
      }
    } else if (command.kind === 'ready') {
      withdrawOpenAttentions(ticket, at)
      attentionId = null
    }

    if (command.kind === 'dropped') {
      endTicketInternal(ticket, {
        outcome: 'dropped',
        by: 'worker',
        reason: command.summary,
        at,
      })
      attentionId = null
    }

    report.attentionId = attentionId
    return { report, duplicate: false, attentionId }
  }

  return { report }
}

export type ReportCommands = ReturnType<typeof createReportCommands>
