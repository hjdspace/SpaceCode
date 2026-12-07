/**
 * 侧边栏分组布局仓储（PA-06 #135）。
 *
 * 每个团队一行版本化 JSON 快照（`team_layout.snapshot_json`）。读取走两层防线：
 *  1. 严格形状校验（信封 version 必须匹配）— 不符视为损坏，回退默认布局；
 *  2. 读取修复（heal）— 悬空父级、环、超深链、失效成员引用按规则就地修复，
 *     绝不因半损数据拒读。
 *
 * 命令时校验（门面）负责拒绝非法变更；这里只负责「读到的永远是合法布局」。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import {
  TEAM_GROUP_MAX_DEPTH,
  TEAM_GROUP_NAME_MAX_LENGTH,
  defaultTeamSidebarLayout,
  type TeamGroup,
  type TeamSidebarLayout,
  type TeamSidebarLayoutSnapshot,
} from '@/shared/channels/team'
import { teamError } from './errors'

export { defaultTeamSidebarLayout }

/** 组名：trim 后非空、限长、与现有组名（大小写不敏感）不重复。 */
export function normalizeTeamGroupName(
  raw: unknown,
  existing: readonly TeamGroup[],
  selfId?: string,
): string {
  if (typeof raw !== 'string') {
    throw teamError('invalidGroupName', { max: TEAM_GROUP_NAME_MAX_LENGTH })
  }
  const name = raw.trim()
  if (name === '' || name.length > TEAM_GROUP_NAME_MAX_LENGTH) {
    throw teamError('invalidGroupName', { max: TEAM_GROUP_NAME_MAX_LENGTH })
  }
  const lower = name.toLowerCase()
  if (existing.some((group) => group.id !== selfId && group.name.trim().toLowerCase() === lower)) {
    throw teamError('invalidGroupName', { max: TEAM_GROUP_NAME_MAX_LENGTH })
  }
  return name
}

/** 计算分组深度（顶层 = 1）；父链断 / 成环按已修复布局不会发生，防御性兜底。 */
export function teamGroupDepth(group: TeamGroup, byId: Map<string, TeamGroup>): number {
  return ancestorChain(group, byId).length + 1
}

/** 以该分组为根的子树高度（无子分组 = 1）；父级引用断链由子级遍历天然跳过。 */
export function teamSubtreeHeight(group: TeamGroup, byId: Map<string, TeamGroup>): number {
  const children = new Map<string, TeamGroup[]>()
  for (const entry of byId.values()) {
    if (entry.parentId !== null) {
      const list = children.get(entry.parentId) ?? []
      list.push(entry)
      children.set(entry.parentId, list)
    }
  }
  let height = 0
  let level: TeamGroup[] = [group]
  while (level.length > 0) {
    height += 1
    const nextLevel: TeamGroup[] = []
    for (const entry of level) {
      for (const child of children.get(entry.id) ?? []) nextLevel.push(child)
    }
    level = nextLevel
  }
  return height
}

interface LayoutRow {
  snapshot_json: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== ''
}

/**
 * 严格形状校验：结构完整、无重复 ID、version 匹配。
 * 任何不符返回 null（调用方回退默认布局）。
 */
export function parseTeamLayoutSnapshot(raw: string): TeamSidebarLayoutSnapshot | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(parsed) || parsed.version !== 1) return null
  if (typeof parsed.revision !== 'number' || !Number.isFinite(parsed.revision)) return null
  if (!Array.isArray(parsed.groups)) return null

  const seenIds = new Set<string>()
  const groups: TeamGroup[] = []
  for (const entry of parsed.groups) {
    if (!isRecord(entry) || !isNonEmptyString(entry.id) || typeof entry.name !== 'string') {
      return null
    }
    if (entry.parentId !== null && !isNonEmptyString(entry.parentId)) return null
    if (seenIds.has(entry.id)) return null
    seenIds.add(entry.id)
    groups.push({ id: entry.id, name: entry.name, parentId: (entry.parentId as string | null) ?? null })
  }

  if (!isRecord(parsed.memberAssignments)) return null
  const memberAssignments: Record<string, string> = {}
  for (const [key, value] of Object.entries(parsed.memberAssignments)) {
    if (!isNonEmptyString(key) || !isNonEmptyString(value)) return null
    memberAssignments[key] = value
  }

  if (!Array.isArray(parsed.memberOrder)) return null
  const memberOrder: string[] = []
  const seenMembers = new Set<string>()
  for (const entry of parsed.memberOrder) {
    if (!isNonEmptyString(entry) || seenMembers.has(entry)) return null
    seenMembers.add(entry)
    memberOrder.push(entry)
  }

  return {
    version: 1,
    revision: parsed.revision,
    groups,
    memberAssignments,
    memberOrder,
  }
}

/** 从 self 沿父链向上的祖先（不含 self）；带环防护，环上的成员被截断。 */
function ancestorChain(group: TeamGroup, byId: Map<string, TeamGroup>): string[] {
  const chain: string[] = []
  const visited = new Set<string>([group.id])
  let current = group
  while (current.parentId !== null) {
    const parent = byId.get(current.parentId)
    if (!parent || visited.has(parent.id)) break
    visited.add(parent.id)
    chain.push(parent.id)
    current = parent
  }
  return chain
}

/** 沿父链走是否回到自己（互为父子等环）——只有环上的成员本身为真。 */
function walksBackToSelf(group: TeamGroup, byId: Map<string, TeamGroup>): boolean {
  const visited = new Set<string>([group.id])
  let cursor: TeamGroup | undefined = group
  while (cursor && cursor.parentId !== null) {
    const parent = byId.get(cursor.parentId)
    if (!parent) return false
    if (parent.id === group.id) return true
    if (visited.has(parent.id)) return false
    visited.add(parent.id)
    cursor = parent
  }
  return false
}

/**
 * 读取修复：
 *  - 父级不存在 / 指向自己或祖先（环）→ 提升为顶层；
 *  - 嵌套超过层数上限 → 重挂到「恰好达上限」的祖先下（OpenBot 同款语义）；
 *  - 成员引用对齐当前成员名单（队友 + 频道）：失效条目剔除，缺失成员按创建顺序补到末尾。
 */
export function healTeamSidebarLayout(
  layout: TeamSidebarLayout,
  memberIds: string[],
): TeamSidebarLayout {
  const byId = new Map(layout.groups.map((group) => [group.id, group]))
  const groups: TeamGroup[] = []
  for (const group of layout.groups) {
    let parentId = group.parentId
    if (parentId !== null) {
      const parent = byId.get(parentId)
      if (!parent || parent.id === group.id || walksBackToSelf(group, byId)) {
        // 父级不存在 / 指向自己 / 沿父链走回自己（处于环上）→ 提升为顶层
        parentId = null
      } else {
        const chain = ancestorChain(group, byId)
        if (chain.length + 1 > TEAM_GROUP_MAX_DEPTH) {
          // 超深：重挂到深度恰为「上限 - 1」的祖先。
          // 祖先链从近到远：chain[i] 的深度 = chain.length - i，
          // 解出 i = chain.length - 上限 + 1。
          parentId = chain[chain.length - TEAM_GROUP_MAX_DEPTH + 1] ?? null
        }
      }
    }
    groups.push({ ...group, parentId })
  }

  const groupIds = new Set(groups.map((group) => group.id))
  const memberAssignments: Record<string, string> = {}
  for (const [memberId, groupId] of Object.entries(layout.memberAssignments)) {
    if (memberIds.includes(memberId) && groupIds.has(groupId)) {
      memberAssignments[memberId] = groupId
    }
  }

  const known = new Set(memberIds)
  const memberOrder = layout.memberOrder.filter((id) => known.has(id))
  for (const id of memberIds) {
    if (!memberOrder.includes(id)) memberOrder.push(id)
  }

  return { revision: layout.revision, groups, memberAssignments, memberOrder }
}

/** 读取某团队已修复的布局；没有快照或快照损坏时返回默认布局。 */
export function readTeamSidebarLayout(db: DatabaseType, teamId: string): TeamSidebarLayout {
  const row = db
    .prepare('SELECT snapshot_json FROM team_layout WHERE team_id = ?')
    .get(teamId) as LayoutRow | undefined
  if (!row) return defaultTeamSidebarLayout()
  const snapshot = parseTeamLayoutSnapshot(row.snapshot_json)
  if (!snapshot) return defaultTeamSidebarLayout()
  const { version: _version, ...layout } = snapshot
  // 成员 ID 同时接受队友与频道：分组成员可以和队友同构复用（见 TeamSidebarLayout 注释）。
  return healTeamSidebarLayout(layout, [...listTeammateIds(db), ...listChannelIds(db)])
}

/** 全量队友 ID（含已归档），按创建顺序；布局修复用它对齐成员引用。 */
export function listTeammateIds(db: DatabaseType): string[] {
  const rows = db
    .prepare('SELECT id FROM teammates ORDER BY created_at ASC, id ASC')
    .all() as Array<{ id: string }>
  return rows.map((row) => row.id)
}

/** 全量频道 ID（含已归档），按创建顺序；频道也可作为布局成员。 */
export function listChannelIds(db: DatabaseType): string[] {
  const rows = db
    .prepare('SELECT id FROM channels ORDER BY created_at ASC, id ASC')
    .all() as Array<{ id: string }>
  return rows.map((row) => row.id)
}

/** 原子写整份快照；revision 由调用方推进。 */
export function writeTeamSidebarLayout(
  db: DatabaseType,
  teamId: string,
  layout: TeamSidebarLayout,
  at: string,
): void {
  const snapshot: TeamSidebarLayoutSnapshot = { version: 1, ...layout }
  db.prepare(
    `INSERT INTO team_layout(team_id, snapshot_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(team_id) DO UPDATE SET
       snapshot_json = excluded.snapshot_json,
       updated_at = excluded.updated_at`,
  ).run(teamId, JSON.stringify(snapshot), at)
}

