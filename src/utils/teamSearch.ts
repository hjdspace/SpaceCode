/**
 * 团队范围搜索（PA-26 #155）：跨队友、频道、工作流统一过滤。
 *
 * 纯函数：输入查询关键字与三类实体列表，输出分组后的搜索结果。
 * 搜索逻辑为大小写不敏感的子串匹配，匹配字段：
 * - 队友：name、title
 * - 频道：channel.name、channel.purpose
 * - 工作流：name
 *
 * 参考 OpenBot `SidebarSearch.tsx` 的全局搜索入口设计，
 * 适配 SpaceCode 的 Vue + Pinia 架构。
 */
import type { TeammateSummary, ChannelSidebarItem, WorkflowSummary } from '@/shared/channels/team'

/** 搜索结果类别。 */
export type TeamSearchKind = 'teammate' | 'channel' | 'workflow'

/** 统一搜索结果项。 */
export interface TeamSearchResult {
  kind: TeamSearchKind
  id: string
  /** 主标题（队友名、频道名、工作流名）。 */
  label: string
  /** 副标题（角色标签、频道用途、工作流状态）。 */
  subLabel: string
}

/** 搜索结果分组。 */
export interface TeamSearchResults {
  teammates: TeamSearchResult[]
  channels: TeamSearchResult[]
  workflows: TeamSearchResult[]
}

/** 空结果常量，避免每次创建新对象。 */
const EMPTY_RESULTS: TeamSearchResults = {
  teammates: [],
  channels: [],
  workflows: [],
}

/**
 * 对单个查询关键字做大小写不敏感的子串匹配。
 * 空关键字（trim 后为空）匹配一切。
 */
function matches(query: string, text: string): boolean {
  if (!query) return true
  return text.toLowerCase().includes(query.toLowerCase())
}

/**
 * 跨队友、频道、工作流搜索。
 *
 * @param query 搜索关键字（空或纯空白 = 不过滤，返回空结果）
 * @param teammates 活跃队友列表（已归档的不参与搜索）
 * @param channels 频道侧边栏投影
 * @param workflows 工作流定义列表
 * @returns 分组后的搜索结果
 */
export function searchTeam(
  query: string,
  teammates: readonly TeammateSummary[],
  channels: readonly ChannelSidebarItem[],
  workflows: readonly WorkflowSummary[],
): TeamSearchResults {
  const q = query.trim()
  if (!q) return EMPTY_RESULTS

  const teammateResults: TeamSearchResult[] = []
  for (const t of teammates) {
    if (t.archivedAt !== null) continue
    if (matches(q, t.name) || matches(q, t.title)) {
      teammateResults.push({
        kind: 'teammate',
        id: t.id,
        label: t.name,
        subLabel: t.title,
      })
    }
  }

  const channelResults: TeamSearchResult[] = []
  for (const item of channels) {
    const ch = item.channel
    if (ch.archivedAt !== null) continue
    if (matches(q, ch.name) || matches(q, ch.purpose)) {
      channelResults.push({
        kind: 'channel',
        id: ch.id,
        label: ch.name,
        subLabel: ch.purpose,
      })
    }
  }

  const workflowResults: TeamSearchResult[] = []
  for (const w of workflows) {
    if (matches(q, w.name)) {
      workflowResults.push({
        kind: 'workflow',
        id: w.id,
        label: w.name,
        subLabel: w.state,
      })
    }
  }

  return {
    teammates: teammateResults,
    channels: channelResults,
    workflows: workflowResults,
  }
}

/** 搜索结果是否为空（所有分组都为空）。 */
export function isSearchEmpty(results: TeamSearchResults): boolean {
  return (
    results.teammates.length === 0 &&
    results.channels.length === 0 &&
    results.workflows.length === 0
  )
}
