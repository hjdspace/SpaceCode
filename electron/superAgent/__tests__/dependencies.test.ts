// @vitest-environment node
/**
 * 依赖边三态（P1）：waiting / satisfied / blocked 的派生口径。
 *
 * 只通过领域命令构造事实，不手写状态：依赖满足的边界（ready vs failed vs stopped）
 * 是调度器会不会起跑的唯一依据，必须和真实 Report/结束迁移一致。
 */
import { describe, expect, it } from 'vitest'
import { createSuperAgentDomain, type SuperAgentDomain } from '../domain'
import { dependencyStateOf } from '../dependencies'

const AT = '2026-01-01T00:00:00.000Z'

function makeDomain(): SuperAgentDomain {
  let counter = 0
  return createSuperAgentDomain({
    now: () => new Date(AT),
    newId: (kind) => `${kind}-${++counter}`,
  })
}

function dispatch(domain: SuperAgentDomain, requestId: string, title: string, dependsOn?: string[]) {
  return domain.dispatch({
    requestId,
    title,
    repoRoot: '/repo',
    text: `${title} 的目标`,
    actor: 'alice',
    ...(dependsOn ? { dependsOn } : {}),
  })
}

describe('dependencyStateOf', () => {
  it('waits while the dependency is running, then satisfies on ready', () => {
    const domain = makeDomain()
    const a = dispatch(domain, 'a', 'A')
    const b = dispatch(domain, 'b', 'B', [a.ticket.ticketId])

    expect(dependencyStateOf(domain.state, b.ticket)).toEqual({
      status: 'waiting',
      waitingOn: [a.ticket.ticketId],
      blockedBy: [],
    })

    domain.report({
      ticketId: a.ticket.ticketId,
      assignmentId: a.assignment.assignmentId,
      reportId: 'report-a',
      kind: 'ready',
      summary: 'A 完成',
    })

    expect(dependencyStateOf(domain.state, b.ticket).status).toBe('satisfied')
  })

  it('blocks when the dependency failed', () => {
    const domain = makeDomain()
    const a = dispatch(domain, 'a', 'A')
    const b = dispatch(domain, 'b', 'B', [a.ticket.ticketId])

    domain.report({
      ticketId: a.ticket.ticketId,
      assignmentId: a.assignment.assignmentId,
      reportId: 'report-a',
      kind: 'failed',
      summary: 'A 失败',
    })

    expect(dependencyStateOf(domain.state, b.ticket)).toEqual({
      status: 'blocked',
      waitingOn: [],
      blockedBy: [a.ticket.ticketId],
    })
  })

  it('blocks when the dependency was stopped', () => {
    const domain = makeDomain()
    const a = dispatch(domain, 'a', 'A')
    const b = dispatch(domain, 'b', 'B', [a.ticket.ticketId])

    domain.ticketStop({ ticketId: a.ticket.ticketId })

    expect(dependencyStateOf(domain.state, b.ticket).status).toBe('blocked')
  })

  it('treats a completed dependency as satisfied', () => {
    const domain = makeDomain()
    const a = dispatch(domain, 'a', 'A')
    const b = dispatch(domain, 'b', 'B', [a.ticket.ticketId])

    domain.report({
      ticketId: a.ticket.ticketId,
      assignmentId: a.assignment.assignmentId,
      reportId: 'report-a',
      kind: 'ready',
      summary: 'A 完成',
    })
    domain.ticketAccept({ ticketId: a.ticket.ticketId })

    expect(dependencyStateOf(domain.state, b.ticket).status).toBe('satisfied')
  })
})
