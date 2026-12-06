import type { TeammateSummary } from '@/shared/channels/team'

export interface ChannelAssignment {
  teammateId: string
  title: string
  task: string
}

/** Keep only the channel members selected by the coordinator. */
export function assignmentsForChannelMembers(
  members: Pick<TeammateSummary, 'id'>[],
  coordinatorId: string,
  plannedAssignments: ChannelAssignment[],
): ChannelAssignment[] {
  const plannedByTeammate = new Map(plannedAssignments.map((assignment) => [assignment.teammateId, assignment]))

  return members
    .filter((member) => member.id !== coordinatorId)
    .flatMap((member) => {
      const assignment = plannedByTeammate.get(member.id)
      return assignment ? [assignment] : []
    })
}
