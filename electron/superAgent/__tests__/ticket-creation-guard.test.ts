// @vitest-environment node
/**
 * PA-16 / #145：单建单入口 —— 只有 Router 能建 Ticket。
 *
 * 验收点：
 * - 队友发起的无人值守请求无法直接建单，只能升级 Router
 * - Router 建单路径保留现有 Mandate / Assignment 生成
 * - 旧工单可查且归属 Router，审计链完整
 * - 越权建单返回稳定错误码并留审计
 */
import { describe, expect, it } from 'vitest'
import { createSuperAgentDomain, type SuperAgentDomain } from '../domain'
import { isSuperAgentDomainError } from '../errors'

const AT = '2026-01-01T00:00:00.000Z'

function makeDomain(): SuperAgentDomain {
  let counter = 0
  return createSuperAgentDomain({
    now: () => new Date(AT),
    newId: (kind) => `${kind}-${++counter}`,
  })
}

describe('PA-16: single-entry ticket creation', () => {
  it('Router dispatch stamps creator="router" on the ticket', () => {
    const domain = makeDomain()
    const result = domain.dispatch({
      requestId: 'router-1',
      title: '修复登录',
      repoRoot: '/repo',
      text: '登录按钮无响应',
      actor: 'router',
      creator: 'router',
    })

    expect(result.ticket.creator).toBe('router')
    // Mandate / Assignment 审计链保留
    expect(result.mandate.ticketId).toBe(result.ticket.ticketId)
    expect(result.assignment.ticketId).toBe(result.ticket.ticketId)
    expect(result.decision.ticketId).toBe(result.ticket.ticketId)
  })

  it('desktop dispatch stamps creator="desktop" on the ticket', () => {
    const domain = makeDomain()
    const result = domain.dispatch({
      requestId: 'desktop-1',
      title: '修复登录',
      repoRoot: '/repo',
      text: '登录按钮无响应',
      actor: 'desktop-user',
      creator: 'desktop',
    })

    expect(result.ticket.creator).toBe('desktop')
  })

  it('dispatch without explicit creator defaults to "desktop"', () => {
    const domain = makeDomain()
    const result = domain.dispatch({
      requestId: 'desktop-2',
      title: '修复登录',
      repoRoot: '/repo',
      text: '登录按钮无响应',
      actor: 'desktop-user',
    })

    expect(result.ticket.creator).toBe('desktop')
  })

  it('teammate (non-router) attempting to create a ticket directly is rejected', () => {
    const domain = makeDomain()
    try {
      domain.dispatch({
        requestId: 'worker-1',
        title: '修复登录',
        repoRoot: '/repo',
        text: '登录按钮无响应',
        actor: 'worker',
        creator: 'teammate' as 'router' | 'desktop',
      })
      throw new Error('should have thrown')
    } catch (err) {
      expect(isSuperAgentDomainError(err)).toBe(true)
      if (isSuperAgentDomainError(err)) {
        expect(err.code).toBe('unauthorizedTicketCreation')
        expect(err.params.creator).toBe('teammate')
      }
    }
  })

  it('createTicket (non-dispatch path) also rejects teammate creator', () => {
    const domain = makeDomain()
    try {
      domain.createTicket({
        requestId: 'worker-2',
        title: '修复登录',
        repoRoot: '/repo',
        trigger: {
          key: 'worker-trigger-1',
          source: 'desktop',
          threadIds: [],
          actor: 'worker',
          human: false,
          text: '登录按钮无响应',
        },
        creator: 'teammate' as 'router' | 'desktop',
      })
      throw new Error('should have thrown')
    } catch (err) {
      expect(isSuperAgentDomainError(err)).toBe(true)
      if (isSuperAgentDomainError(err)) expect(err.code).toBe('unauthorizedTicketCreation')
    }
  })

  it('createTicket with router creator succeeds and stamps creator', () => {
    const domain = makeDomain()
    const result = domain.createTicket({
      requestId: 'router-2',
      title: '修复登录',
      repoRoot: '/repo',
      trigger: {
        key: 'router-trigger-1',
        source: 'desktop',
        threadIds: [],
        actor: 'router',
        human: true,
        text: '登录按钮无响应',
      },
      creator: 'router',
    })

    expect(result.ticket.creator).toBe('router')
  })

  it('legacy tickets without creator field default to "router" on hydration', () => {
    // 旧工单无 creator 字段 → 重水化时补 'router'（不伪造历史队友）
    const counter = { n: 0 }
    const domain = createSuperAgentDomain({
      now: () => new Date(AT),
      newId: (kind) => `${kind}-${++counter.n}`,
      initialState: {
        seq: 5,
        triggers: {},
        threads: {},
        tickets: {
          'ticket-legacy-1': {
            ticketId: 'ticket-legacy-1',
            title: '旧工单',
            state: 'open',
            createdAt: AT,
            origin: { triggerId: 'trigger-1', triggerIds: ['trigger-1'] },
            mandateId: 'mandate-1',
            threadId: 'thread-1',
            assignmentIds: [],
            inputIds: [],
            answers: [],
            attentionId: null,
            execution: { name: 'main', directory: '/repo', assignmentId: null },
            follows: [],
            delivery: null,
            undelivered: [],
            reviewRemindedAt: null,
            ended: null,
            // No creator field — should default to 'router'
          } as never,
        },
        assignments: {},
        decisions: {},
        inputs: {},
        mandates: {},
        reports: {},
        attentions: {},
        idempotency: {},
        handbacks: [],
        paused: false,
        pausedAt: null,
        executionPolicy: { mode: 'serial', maxWorkers: 1, worktree: 'none' as never },
        policy: {
          version: 1,
          acceptMode: 'off' as never,
          rules: [],
          admissions: [],
        },
        evals: {},
        outbox: {},
        workerActions: [],
      },
    })

    const ticket = domain.state.tickets['ticket-legacy-1']!
    expect(ticket.creator).toBe('router')
  })

  it('Router dispatch preserves existing Mandate / Assignment generation', () => {
    const domain = makeDomain()
    const result = domain.dispatch({
      requestId: 'router-3',
      title: '修复登录',
      repoRoot: '/repo',
      text: '登录按钮无响应',
      actor: 'router',
      creator: 'router',
    })

    // Decision 审计链：accept/explicit/addressed
    expect(result.decision.action).toBe('accept')
    expect(result.decision.strength).toBe('explicit')
    expect(result.decision.basis).toBe('addressed')
    // Mandate 审计链
    expect(result.mandate.strength).toBe('explicit')
    expect(result.mandate.basis).toBe('addressed')
    // Assignment：pending 排队
    expect(result.assignment.state).toBe('pending')
    expect(result.assignment.generation).toBe(1)
  })

  it('idempotent Router dispatch returns same ticket with creator', () => {
    const domain = makeDomain()
    const first = domain.dispatch({
      requestId: 'router-4',
      title: '修复登录',
      repoRoot: '/repo',
      text: '登录按钮无响应',
      actor: 'router',
      creator: 'router',
    })
    const second = domain.dispatch({
      requestId: 'router-4',
      title: '修复登录',
      repoRoot: '/repo',
      text: '登录按钮无响应',
      actor: 'router',
      creator: 'router',
    })

    expect(second.duplicate).toBe(true)
    expect(second.ticket.ticketId).toBe(first.ticket.ticketId)
    expect(second.ticket.creator).toBe('router')
  })
})
