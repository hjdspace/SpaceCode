import { describe, expect, it } from 'vitest'
import { assignmentsForChannelMembers } from '../channelRouting'

describe('assignmentsForChannelMembers', () => {
  it('keeps only teammates selected by the coordinator', () => {
    const assignments = assignmentsForChannelMembers(
      [{ id: 'planner' }, { id: 'architect' }, { id: 'reviewer' }],
      'planner',
      [{ teammateId: 'reviewer', title: 'Review', task: 'Review the proposal.' }],
    )

    expect(assignments).toEqual([
      { teammateId: 'reviewer', title: 'Review', task: 'Review the proposal.' },
    ])
  })

  it('does not assign teammates omitted from the coordinator plan', () => {
    const assignments = assignmentsForChannelMembers(
      [{ id: 'planner' }, { id: 'architect' }, { id: 'reviewer' }],
      'planner',
      [{ teammateId: 'architect', title: 'Review architecture', task: 'Assess the design.' }],
    )

    expect(assignments).toEqual([
      { teammateId: 'architect', title: 'Review architecture', task: 'Assess the design.' },
    ])
  })

  it('ignores assignments for unknown members and the coordinator', () => {
    const assignments = assignmentsForChannelMembers(
      [{ id: 'planner' }, { id: 'architect' }],
      'planner',
      [
        { teammateId: 'planner', title: 'Own task', task: 'Do it.' },
        { teammateId: 'missing', title: 'Unknown task', task: 'Do it.' },
      ],
    )

    expect(assignments).toEqual([])
  })
})
