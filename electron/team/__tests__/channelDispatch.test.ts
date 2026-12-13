// @vitest-environment node
/**
 * 频道编排的纯决策层（#164）。
 *
 * 选主、协调者计划解析、额度与排队位置都不依赖数据库与引擎，
 * 因此可以逐条钉住行为：同样的频道消息必须得到同样的所有者集合。
 */
import { describe, expect, it } from 'vitest'
import {
  assertAssignmentLimit,
  computeQueuedPositions,
  parseCoordinatorPlan,
  resolveMentionedOwners,
} from '../channelDispatch'
import { TeamDomainError } from '../errors'
import type { ChannelTaskSummary } from '@/shared/channels/team'

const members = [
  { id: 'tm-a', name: 'Alice', archivedAt: null },
  { id: 'tm-b', name: 'Bob', archivedAt: null },
  { id: 'tm-c', name: 'Carol', archivedAt: '2026-12-01T00:00:00.000Z' },
]

describe('resolveMentionedOwners', () => {
  it('returns only the mentioned member', () => {
    expect(resolveMentionedOwners('@Alice 看一下这个', members)).toEqual(['tm-a'])
  })

  it('returns every active member for @everyone', () => {
    expect(resolveMentionedOwners('@everyone 请各自回答', members)).toEqual(['tm-a', 'tm-b'])
  })

  it('ignores archived members and emails', () => {
    expect(resolveMentionedOwners('@Carol ping', members)).toEqual([])
    expect(resolveMentionedOwners('mail alice@example.com', members)).toEqual([])
  })

  it('returns an empty list when nobody is mentioned', () => {
    expect(resolveMentionedOwners('帮我看看这个需求', members)).toEqual([])
  })
})

describe('parseCoordinatorPlan', () => {
  it('parses a fenced JSON plan', () => {
    const plan = parseCoordinatorPlan(
      '```json\n{"assignments":[{"teammateId":"tm-a","title":"Review","task":"review it"}],"reply":"我分派一下"}\n```',
      new Set(['tm-a', 'tm-b']),
    )
    expect(plan).toEqual({
      assignments: [{ teammateId: 'tm-a', title: 'Review', task: 'review it' }],
      reply: '我分派一下',
    })
  })

  it('drops unknown / duplicated / non-member assignments', () => {
    const plan = parseCoordinatorPlan(
      JSON.stringify({
        assignments: [
          { teammateId: 'tm-a', title: 'A', task: 'task a' },
          { teammateId: 'tm-a', title: 'A again', task: 'task a2' },
          { teammateId: 'tm-zzz', title: 'Ghost', task: 'nope' },
          { teammateId: 'tm-b', task: 'fallback title' },
        ],
        reply: 'ok',
      }),
      new Set(['tm-a', 'tm-b']),
    )
    expect(plan?.assignments.map((item) => item.teammateId)).toEqual(['tm-a', 'tm-b'])
    expect(plan?.assignments[1].title).toBe('fallback title')
  })

  it('returns null for malformed output', () => {
    expect(parseCoordinatorPlan('nothing here', new Set(['tm-a']))).toBeNull()
    expect(parseCoordinatorPlan('{"assignments":"nope","reply":"x"}', new Set(['tm-a']))).toBeNull()
  })
})

describe('assertAssignmentLimit', () => {
  it('allows assignment up to the limit', () => {
    expect(() => assertAssignmentLimit(6, 2)).not.toThrow()
  })

  it('rejects the assignment that would exceed the limit', () => {
    try {
      assertAssignmentLimit(8, 1)
      throw new Error('expected channelAssignmentLimit')
    } catch (err) {
      expect(err).toBeInstanceOf(TeamDomainError)
      expect((err as TeamDomainError).code).toBe('channelAssignmentLimit')
    }
  })
})

function task(id: string, state: ChannelTaskSummary['state'], createdAt: string): ChannelTaskSummary {
  return {
    id,
    channelId: 'ch-1',
    title: id,
    body: id,
    assignerId: 'local-user',
    assigneeId: 'tm-a',
    state,
    path: 'lightweight',
    ticketId: null,
    requestMessageId: null,
    parentTaskId: null,
    rootTaskId: id,
    revision: 0,
    assignmentCount: 1,
    executionSessionId: null,
    resultMessageId: null,
    archivedAt: null,
    queuedPosition: null,
    createdAt,
    updatedAt: createdAt,
  }
}

describe('computeQueuedPositions', () => {
  it('numbers queued tasks in creation order and skips others', () => {
    const positions = computeQueuedPositions([
      task('t2', 'queued', '2026-12-05T10:02:00.000Z'),
      task('t1', 'queued', '2026-12-05T10:01:00.000Z'),
      task('t3', 'running', '2026-12-05T10:03:00.000Z'),
      task('t4', 'queued', '2026-12-05T10:04:00.000Z'),
    ])
    expect(positions.get('t1')).toBe(1)
    expect(positions.get('t2')).toBe(2)
    expect(positions.get('t4')).toBe(3)
    expect(positions.has('t3')).toBe(false)
  })
})
