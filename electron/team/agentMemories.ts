/**
 * 助手记忆仓储（#167）：按 teammate 作用域的两层制。
 *
 * 唯一写者是主进程（ADR 0022），renderer 与队友工具面都通过这一层读写：
 * - essential：会话启动时序列化进 system prompt，硬预算 8 KiB；超预算返回
 *   可读错误块，绝不静默截断；
 * - searchable：只落库，模型按需检索。
 *
 * 检索优先 FTS5（trigram，中文子串可用），没有 FTS5 或查询太短时退回 LIKE。
 * 正文与 inclusion 各有独立 revision，写操作带乐观并发校验；用户亲手改过
 * inclusion 的行打 userControlled 保护位，后台 review 不得覆盖。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import {
  AGENT_MEMORY_ESSENTIAL_BUDGET_BYTES,
  AGENT_MEMORY_MAX_TEXT_LENGTH,
  AGENT_MEMORY_SEARCH_DEFAULT_LIMIT,
  AGENT_MEMORY_SEARCH_MAX_LIMIT,
  type AgentMemoryActor,
  type AgentMemoryInclusion,
  type AgentMemoryListResult,
  type AgentMemoryOrigin,
  type AgentMemorySearchResult,
  type AgentMemorySummary,
  type AgentMemoryUsage,
  parseAgentMemoryInclusion,
} from '@/shared/channels/team'
import { teamError } from './errors'

export interface AgentMemoryRow {
  id: string
  team_id: string
  teammate_id: string
  text: string
  origin: AgentMemoryOrigin
  source_turn_id: string | null
  revision: number
  created_at: string
  updated_at: string
  inclusion: AgentMemoryInclusion
  user_controlled: number
  selection_revision: number
}

export interface CreateAgentMemoryOptions {
  teamId: string
  teammateId: string
  text: string
  origin: AgentMemoryOrigin
  inclusion: AgentMemoryInclusion
  sourceTurnId?: string | null
  at: string
  newId: () => string
}

export interface UpdateAgentMemoryTextOptions {
  teammateId: string
  memoryId: string
  text: string
  expectedRevision: number
  at: string
}

export interface DeleteAgentMemoryOptions {
  teammateId: string
  memoryId: string
  expectedRevision?: number
}

export interface SetAgentMemoryInclusionOptions {
  teammateId: string
  memoryId: string
  inclusion: AgentMemoryInclusion
  expectedSelectionRevision?: number
  actor: AgentMemoryActor
  at: string
}

function normalizeText(value: unknown): string {
  if (typeof value !== 'string') throw teamError('invalidAgentMemory')
  const text = value.trim()
  if (text.length === 0 || text.length > AGENT_MEMORY_MAX_TEXT_LENGTH) {
    throw teamError('invalidAgentMemory')
  }
  return text
}

function normalizeInclusion(value: unknown): AgentMemoryInclusion {
  return parseAgentMemoryInclusion(value) ?? 'essential'
}

export function rowToAgentMemory(row: AgentMemoryRow): AgentMemorySummary {
  return {
    id: row.id,
    teamId: row.team_id,
    teammateId: row.teammate_id,
    text: row.text,
    origin: row.origin,
    sourceTurnId: row.source_turn_id,
    inclusion: row.inclusion,
    userControlled: row.user_controlled === 1,
    revision: row.revision,
    selectionRevision: row.selection_revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

const SELECT_COLUMNS = `
  m.id, m.team_id, m.teammate_id, m.text, m.origin, m.source_turn_id,
  m.revision, m.created_at, m.updated_at,
  s.inclusion, s.user_controlled, s.revision AS selection_revision
`

function hasFts(db: DatabaseType): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'agent_memories_fts'")
    .get() as { name: string } | undefined
  return row !== undefined
}

function insertFts(db: DatabaseType, memoryId: string, text: string): void {
  if (!hasFts(db)) return
  db.prepare('INSERT INTO agent_memories_fts(memory_id, text) VALUES (?, ?)').run(memoryId, text)
}

function updateFts(db: DatabaseType, memoryId: string, text: string): void {
  if (!hasFts(db)) return
  db.prepare('UPDATE agent_memories_fts SET text = ? WHERE memory_id = ?').run(text, memoryId)
}

function deleteFts(db: DatabaseType, memoryId: string): void {
  if (!hasFts(db)) return
  db.prepare('DELETE FROM agent_memories_fts WHERE memory_id = ?').run(memoryId)
}

export function listAgentMemoryRows(
  db: DatabaseType,
  teammateId: string,
): AgentMemorySummary[] {
  const rows = db.prepare(
    `SELECT ${SELECT_COLUMNS}
     FROM agent_memories m
     JOIN agent_memory_selection s ON s.memory_id = m.id
     WHERE m.teammate_id = ?
     ORDER BY m.created_at ASC, m.rowid ASC`,
  ).all(teammateId) as AgentMemoryRow[]
  return rows.map(rowToAgentMemory)
}

export function getAgentMemory(
  db: DatabaseType,
  teammateId: string,
  memoryId: string,
): AgentMemorySummary | null {
  const row = db.prepare(
    `SELECT ${SELECT_COLUMNS}
     FROM agent_memories m
     JOIN agent_memory_selection s ON s.memory_id = m.id
     WHERE m.teammate_id = ? AND m.id = ?`,
  ).get(teammateId, memoryId) as AgentMemoryRow | undefined
  return row ? rowToAgentMemory(row) : null
}

export function findAgentMemoryByText(
  db: DatabaseType,
  teammateId: string,
  text: string,
): AgentMemorySummary | null {
  const row = db.prepare(
    `SELECT ${SELECT_COLUMNS}
     FROM agent_memories m
     JOIN agent_memory_selection s ON s.memory_id = m.id
     WHERE m.teammate_id = ? AND m.text = ?`,
  ).get(teammateId, text) as AgentMemoryRow | undefined
  return row ? rowToAgentMemory(row) : null
}

function usageFor(memories: AgentMemorySummary[]): AgentMemoryUsage {
  const essential = memories.filter(memory => memory.inclusion === 'essential')
  const serialized = serializeEssentialMemories(essential)
  return {
    essentialCount: essential.length,
    essentialBytes: serialized.bytes,
    budgetBytes: AGENT_MEMORY_ESSENTIAL_BUDGET_BYTES,
    overflow: serialized.overflow,
    searchableCount: memories.length - essential.length,
  }
}

export function listAgentMemories(db: DatabaseType, teammateId: string): AgentMemoryListResult {
  const all = listAgentMemoryRows(db, teammateId)
  return {
    essential: all.filter(memory => memory.inclusion === 'essential'),
    searchable: all.filter(memory => memory.inclusion === 'searchable'),
    usage: usageFor(all),
  }
}

/** 新建记忆；同一队友的同文记忆直接复用（去重合并）。 */
export function createAgentMemory(
  db: DatabaseType,
  options: CreateAgentMemoryOptions,
): AgentMemorySummary {
  const text = normalizeText(options.text)
  const inclusion = normalizeInclusion(options.inclusion)
  const existing = findAgentMemoryByText(db, options.teammateId, text)
  if (existing) return existing

  const id = options.newId()
  const at = options.at
  db.transaction(() => {
    db.prepare(
      `INSERT INTO agent_memories(
         id, team_id, teammate_id, text, origin, source_turn_id, revision, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(
      id,
      options.teamId,
      options.teammateId,
      text,
      options.origin,
      options.sourceTurnId ?? null,
      at,
      at,
    )
    db.prepare(
      `INSERT INTO agent_memory_selection(memory_id, inclusion, user_controlled, revision, updated_at)
       VALUES (?, ?, 0, 1, ?)`,
    ).run(id, inclusion, at)
    insertFts(db, id, text)
  })()

  const created = getAgentMemory(db, options.teammateId, id)
  if (!created) throw teamError('invalidAgentMemory')
  return created
}

export function updateAgentMemoryText(
  db: DatabaseType,
  options: UpdateAgentMemoryTextOptions,
): AgentMemorySummary {
  const text = normalizeText(options.text)
  const current = getAgentMemory(db, options.teammateId, options.memoryId)
  if (!current) throw teamError('memoryNotFound')
  if (current.revision !== options.expectedRevision) throw teamError('memoryRevisionConflict')

  db.transaction(() => {
    db.prepare(
      'UPDATE agent_memories SET text = ?, revision = revision + 1, updated_at = ? WHERE id = ?',
    ).run(text, options.at, options.memoryId)
    updateFts(db, options.memoryId, text)
  })()

  const updated = getAgentMemory(db, options.teammateId, options.memoryId)
  if (!updated) throw teamError('memoryNotFound')
  return updated
}

/** 删除；给了 expectedRevision 时按正文版本校验（不匹配返回 false）。 */
export function deleteAgentMemory(
  db: DatabaseType,
  options: DeleteAgentMemoryOptions,
): boolean {
  const current = getAgentMemory(db, options.teammateId, options.memoryId)
  if (!current) return false
  if (
    options.expectedRevision !== undefined
    && current.revision !== options.expectedRevision
  ) {
    return false
  }
  db.transaction(() => {
    db.prepare('DELETE FROM agent_memories WHERE id = ?').run(options.memoryId)
    deleteFts(db, options.memoryId)
  })()
  return true
}

/**
 * 改 inclusion。actor=user 打上 userControlled 保护位；agent 改动不清除已有保护位
 * ——「用户改过就永远归用户」。
 */
export function setAgentMemoryInclusion(
  db: DatabaseType,
  options: SetAgentMemoryInclusionOptions,
): AgentMemorySummary {
  const current = getAgentMemory(db, options.teammateId, options.memoryId)
  if (!current) throw teamError('memoryNotFound')
  if (
    options.expectedSelectionRevision !== undefined
    && current.selectionRevision !== options.expectedSelectionRevision
  ) {
    throw teamError('memoryRevisionConflict')
  }

  const userControlled = current.userControlled || options.actor === 'user' ? 1 : 0
  db.prepare(
    `UPDATE agent_memory_selection
     SET inclusion = ?, user_controlled = ?, revision = revision + 1, updated_at = ?
     WHERE memory_id = ?`,
  ).run(options.inclusion, userControlled, options.at, options.memoryId)

  const updated = getAgentMemory(db, options.teammateId, options.memoryId)
  if (!updated) throw teamError('memoryNotFound')
  return updated
}

const CJK_RE = /[^\x00-\x7F]/

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, match => `\\${match}`)
}

function normalizePage(options: { limit?: unknown; offset?: unknown }): { limit: number; offset: number } {
  const rawLimit = options.limit
  let limit = AGENT_MEMORY_SEARCH_DEFAULT_LIMIT
  if (rawLimit !== undefined && rawLimit !== null) {
    if (typeof rawLimit !== 'number' || !Number.isInteger(rawLimit) || rawLimit < 1) {
      throw teamError('invalidAgentMemory')
    }
    limit = Math.min(rawLimit, AGENT_MEMORY_SEARCH_MAX_LIMIT)
  }
  const rawOffset = options.offset
  let offset = 0
  if (rawOffset !== undefined && rawOffset !== null) {
    if (typeof rawOffset !== 'number' || !Number.isInteger(rawOffset) || rawOffset < 0) {
      throw teamError('invalidAgentMemory')
    }
    offset = rawOffset
  }
  return { limit, offset }
}

function queryIdsLike(
  db: DatabaseType,
  teammateId: string,
  query: string,
): string[] {
  const rows = db.prepare(
    `SELECT m.id FROM agent_memories m
     WHERE m.teammate_id = ? AND m.text LIKE ? ESCAPE '\\'
     ORDER BY m.created_at DESC, m.rowid DESC`,
  ).all(teammateId, `%${escapeLike(query)}%`) as Array<{ id: string }>
  return rows.map(row => row.id)
}

function queryIdsFts(
  db: DatabaseType,
  teammateId: string,
  query: string,
): string[] | null {
  if (!hasFts(db)) return null
  try {
    const rows = db.prepare(
      `SELECT m.id FROM agent_memories_fts f
       JOIN agent_memories m ON m.id = f.memory_id
       WHERE m.teammate_id = ? AND agent_memories_fts MATCH ?
       ORDER BY m.created_at DESC, m.rowid DESC`,
    ).all(teammateId, `"${query.replace(/"/g, '""')}"`) as Array<{ id: string }>
    return rows.map(row => row.id)
  } catch {
    // FTS 分词器不认这条查询（过短 / 特殊字符）：退回 LIKE，不把异常抛给模型
    return null
  }
}

/**
 * 检索：中文与短查询走 LIKE（trigram 对少于 3 字符的串无解），其余先试 FTS5。
 * 结果有上限（≤50）并支持 offset 分页。
 */
export function searchAgentMemories(
  db: DatabaseType,
  options: { teammateId: string; query: unknown; limit?: unknown; offset?: unknown },
): AgentMemorySearchResult {
  if (typeof options.query !== 'string' || options.query.trim().length === 0) {
    throw teamError('invalidAgentMemory')
  }
  const query = options.query.trim()
  const { limit, offset } = normalizePage(options)

  const useLike = CJK_RE.test(query) || query.length < 3
  let ids = useLike ? queryIdsLike(db, options.teammateId, query) : queryIdsFts(db, options.teammateId, query)
  if (ids === null) ids = queryIdsLike(db, options.teammateId, query)

  const pageIds = ids.slice(offset, offset + limit)
  const byId = new Map(
    listAgentMemoryRows(db, options.teammateId).map(memory => [memory.id, memory] as const),
  )
  const memories = pageIds
    .map(id => byId.get(id))
    .filter((memory): memory is AgentMemorySummary => memory !== undefined)

  return {
    memories,
    total: ids.length,
    hasMore: offset + memories.length < ids.length,
  }
}

export interface SerializedEssentialMemories {
  text: string
  bytes: number
  overflow: boolean
  count: number
}

function utf8Bytes(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

/**
 * 序列化 essential 区块。超预算时返回可读错误块而不是截断 ——
 * 半条记忆比没有记忆更危险，用户必须知道去清理。
 */
export function serializeEssentialMemories(
  memories: AgentMemorySummary[],
): SerializedEssentialMemories {
  const count = memories.length
  if (count === 0) return { text: '', bytes: 0, overflow: false, count: 0 }

  const body = memories.map(memory => `- ${memory.text.replace(/\r?\n/g, ' ')}`).join('\n')
  const block = `<agent_memories count="${count}">\n${body}\n</agent_memories>`
  const bytes = utf8Bytes(block)
  if (bytes <= AGENT_MEMORY_ESSENTIAL_BUDGET_BYTES) {
    return { text: block, bytes, overflow: false, count }
  }

  const overflowBlock = [
    `<agent_memories count="${count}" error="essential-budget-exceeded" bytes="${bytes}" budget="${AGENT_MEMORY_ESSENTIAL_BUDGET_BYTES}">`,
    `Essential memories exceed the ${AGENT_MEMORY_ESSENTIAL_BUDGET_BYTES} byte budget (${bytes} bytes). They were not injected, and nothing was truncated.`,
    'Ask the user to open this agent\'s settings, Memory, and move entries to searchable or delete some, then start a new session.',
    '</agent_memories>',
  ].join('\n')
  return { text: overflowBlock, bytes, overflow: true, count }
}

/**
 * 主进程在启动团队存储时绑定一次；两个引擎的 buildArgs 通过它拿到注入块，
 * 因此注入点不必把 TeamDatabase 传遍整个会话层。
 */
let boundDatabase: DatabaseType | null = null

export function bindAgentMemoryDatabase(db: DatabaseType | null): void {
  boundDatabase = db
}

/** 会话启动时注入的 essential 区块；未绑定数据库 / 无记忆时为空串。 */
export function getTeammateMemoryPrompt(teammateId: string | null | undefined): string {
  if (!boundDatabase || !teammateId) return ''
  try {
    const essential = listAgentMemories(boundDatabase, teammateId).essential
    return serializeEssentialMemories(essential).text
  } catch {
    // 数据库暂时不可用不能阻断会话启动：本轮不注入记忆，下次 spawn 再试。
    return ''
  }
}
