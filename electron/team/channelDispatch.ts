/**
 * 频道编排的纯决策层（#164）。
 *
 * 这里只做「给定消息与成员，产出所有者集合」这类无副作用判断：
 * 确定性选主 / 协调者计划解析 / 指派额度 / 排队位置。
 * 数据库与引擎副作用都在 `channelOrchestration.ts`。
 */
import { assignmentsForChannelMembers, type ChannelAssignment } from '@/lib/channelRouting'
import { parseMentions, type MentionableTeammate } from '@/utils/channelMention'
import { TEAM_CHANNEL_ASSIGNMENT_LIMIT, type ChannelTaskSummary } from '@/shared/channels/team'
import { teamError } from './errors'

export type { ChannelAssignment, MentionableTeammate }
export { assignmentsForChannelMembers, parseMentions }

/** @everyone 的显式令牌（不是 @ 前缀通配）。 */
const EVERYONE_MENTION_PATTERN = /(?<!\S)@everyone(?!\S)/i

/** 文本里是否出现 `@everyone`。 */
export function hasEveryoneMention(text: string): boolean {
  return EVERYONE_MENTION_PATTERN.test(text)
}

/**
 * 确定性选主：显式提及优先于任何模型路由。
 *
 * - `@A` → 只触发 A；
 * - `@everyone` → 触发全部未归档成员；
 * - 其余（含回复某条消息）交给协调者路由，返回空数组。
 */
export function resolveMentionedOwners(
  text: string,
  members: MentionableTeammate[],
): string[] {
  if (hasEveryoneMention(text)) {
    return members.filter((member) => member.archivedAt === null).map((member) => member.id)
  }
  return parseMentions(text, members)
}

/** 协调者计划里的一条指派。 */
export interface CoordinatorAssignment {
  teammateId: string
  title: string
  task: string
}

/** 协调者计划：给谁做什么 + 它自己的回答。 */
export interface CoordinatorPlan {
  assignments: CoordinatorAssignment[]
  reply: string
}

/**
 * 解析协调者返回的计划。
 *
 * 只接受严格形状：未知成员、重复成员、空任务一律丢弃 ——
 * 路由模型的历史教训（OpenBot #4401）是它会把不存在的成员编进计划。
 */
export function parseCoordinatorPlan(
  response: string,
  eligibleIds: Set<string>,
): CoordinatorPlan | null {
  const fenced = response.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]
  const start = response.indexOf('{')
  const end = response.lastIndexOf('}')
  const objectText = fenced ?? (start >= 0 && end > start ? response.slice(start, end + 1) : '')
  if (!objectText.trim()) return null

  try {
    const value = JSON.parse(objectText) as Partial<CoordinatorPlan>
    if (!Array.isArray(value.assignments) || typeof value.reply !== 'string') return null
    const assignedIds = new Set<string>()
    const assignments = value.assignments.flatMap((item) => {
      if (
        !item ||
        typeof item.teammateId !== 'string' ||
        !eligibleIds.has(item.teammateId) ||
        assignedIds.has(item.teammateId) ||
        typeof item.task !== 'string' ||
        !item.task.trim()
      ) {
        return []
      }
      assignedIds.add(item.teammateId)
      const title = typeof item.title === 'string' && item.title.trim()
        ? item.title.trim().slice(0, 200)
        : item.task.trim().split('\n')[0]?.slice(0, 200) ?? ''
      return [{ teammateId: item.teammateId, title, task: item.task.trim() }]
    })
    return { assignments, reply: value.reply.trim() }
  } catch {
    return null
  }
}

/**
 * 每个根请求的自动指派额度。
 *
 * 额度按根请求累计（含改派）而不是按单条消息：否则一个根请求可以通过
 * 反复改派无限重试。第 9 次抛稳定错误码 `channelAssignmentLimit`。
 */
export function assertAssignmentLimit(currentCount: number, adding = 1): void {
  if (currentCount + adding > TEAM_CHANNEL_ASSIGNMENT_LIMIT) {
    throw teamError('channelAssignmentLimit', { limit: TEAM_CHANNEL_ASSIGNMENT_LIMIT })
  }
}

/** 排队位置：queued 任务按创建时间编号，从 1 起。 */
export function computeQueuedPositions(
  tasks: Pick<ChannelTaskSummary, 'id' | 'state' | 'createdAt'>[],
): Map<string, number> {
  const positions = new Map<string, number>()
  tasks
    .filter((task) => task.state === 'queued')
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
    .forEach((task, index) => positions.set(task.id, index + 1))
  return positions
}
