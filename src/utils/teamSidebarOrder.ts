/**
 * 团队侧边栏成员排序与分组平铺（PA-06 #135）：按布局的 `memberOrder` 全局
 * 顺序排序组内 / 未分组队友；不在名单里的成员排最前（创建顺序兜底由主进程
 * heal 保证基本在场）。
 */
import type { TeamGroup, TeammateSummary } from '@/shared/channels/team'

export function sortTeammatesByLayoutOrder(
  members: readonly TeammateSummary[],
  memberOrder: readonly string[],
): TeammateSummary[] {
  const order = new Map(memberOrder.map((id, index) => [id, index]))
  return [...members].sort(
    (a, b) => (order.get(a.id) ?? -1) - (order.get(b.id) ?? -1),
  )
}

/** 深度优先平铺分组（父在前、兄弟按数组顺序），带层级深度，供菜单缩进使用。 */
export function flattenTeamGroups(
  groups: readonly TeamGroup[],
): Array<TeamGroup & { depth: number }> {
  const byParent = new Map<string | null, TeamGroup[]>()
  for (const group of groups) {
    const list = byParent.get(group.parentId) ?? []
    list.push(group)
    byParent.set(group.parentId, list)
  }
  const result: Array<TeamGroup & { depth: number }> = []
  const walk = (parentId: string | null, depth: number): void => {
    for (const group of byParent.get(parentId) ?? []) {
      result.push({ ...group, depth })
      walk(group.id, depth + 1)
    }
  }
  walk(null, 0)
  // 防御：因环未挂上的分组附加为顶层（与主进程 heal 语义一致）
  const visited = new Set(result.map((group) => group.id))
  for (const group of groups) {
    if (!visited.has(group.id)) result.push({ ...group, depth: 0 })
  }
  return result
}
