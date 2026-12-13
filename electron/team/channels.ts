/**
 * Channel 仓储（PA-17 #146）：频道、成员、消息、已读位。
 *
 * 领域语义：
 *  - 频道独立于队友侧边栏分区；一个频道有名称、用途、可选绑定目录。
 *  - 成员分 human（本机用户）和 agent（队友）；成员管理通过 add/remove。
 *  - 消息用自增 seq 做分页锚点，(channel_id, message_id) upsert 幂等。
 *  - 已读位 (channel_id, member_id) → through_sequence，未读数 = seq > through_seq 的消息数。
 *  - 归档频道不可再发消息（channelArchived），历史消息仍可读。
 *
 * 参考实现：OpenBot `0018-channels.ts` 的 projection 设计、
 * `ChannelStore` 的持久化与 idempotency、`projection_channel_reads` 的已读位语义。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import {
  TEAM_CHANNEL_DIRECTORY_MAX_ITEMS,
  TEAM_CHANNEL_DIRECTORY_MAX_LENGTH,
  TEAM_CHANNEL_MESSAGE_ID_MAX_LENGTH,
  TEAM_CHANNEL_MESSAGE_MAX_LENGTH,
  TEAM_CHANNEL_MESSAGE_PAGE_MAX,
  TEAM_CHANNEL_MESSAGE_PAGE_SIZE,
  TEAM_CHANNEL_NAME_MAX_LENGTH,
  TEAM_CHANNEL_MEMBER_ID_MAX_LENGTH,
  TEAM_CHANNEL_MEMBER_ROLES,
  type ChannelMemberRole,
  type ChannelMemberSummary,
  type ChannelMessagePage,
  type ChannelMessageSummary,
  type ChannelMarkReadResult,
  type ChannelSummary,
} from '@/shared/channels/team'
import { teamError } from './errors'

// ── 行映射 ───────────────────────────────────────────────────────────

interface ChannelRow {
  id: string
  team_id: string
  channel_json: string
  archived_at: string | null
  created_at: string
  updated_at: string
}

interface ChannelMemberRow {
  channel_id: string
  member_id: string
  role: string
  added_at: string
}

interface ChannelMessageRow {
  seq: number
  channel_id: string
  message_id: string
  author_id: string
  author_kind: string
  body: string
  reply_to_message_id: string | null
  created_at: string
}

interface ChannelReadRow {
  channel_id: string
  member_id: string
  through_sequence: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// ── 校验 ─────────────────────────────────────────────────────────────

/** 校验频道名称：非空、不超上限。 */
export function normalizeChannelName(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw teamError('invalidChannelName')
  }
  if (value.length > TEAM_CHANNEL_NAME_MAX_LENGTH) {
    throw teamError('invalidChannelName')
  }
  return value
}

/** 校验频道用途：缺省空串，非空时不超 message 长度上限。 */
export function normalizeChannelPurpose(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw teamError('invalidChannelInput')
  if (value.length > TEAM_CHANNEL_MESSAGE_MAX_LENGTH) throw teamError('invalidChannelInput')
  return value
}

/** 校验频道指令（长文本）：缺省空串，非空时不超 message 长度上限。 */
export function normalizeChannelInstructions(value: unknown): string {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw teamError('invalidChannelInput')
  if (value.length > TEAM_CHANNEL_MESSAGE_MAX_LENGTH) throw teamError('invalidChannelInput')
  return value
}

/** 校验绑定目录列表：不超数量上限，每条非空且长度受限。 */
export function normalizeChannelDirectories(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw teamError('invalidChannelInput')
  if (value.length > TEAM_CHANNEL_DIRECTORY_MAX_ITEMS) throw teamError('invalidChannelInput')
  const dirs: string[] = []
  for (const entry of value) {
    if (
      typeof entry !== 'string'
      || entry.trim().length === 0
      || entry.length > TEAM_CHANNEL_DIRECTORY_MAX_LENGTH
    ) {
      throw teamError('invalidChannelInput')
    }
    dirs.push(entry)
  }
  return dirs
}

/** 校验频道 id：非空、长度受限。 */
export function isChannelId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.trim().length > 0
    && value.length <= 128
  )
}

/** 校验成员 id：非空、长度受限。 */
export function normalizeMemberId(value: unknown): string {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.length > TEAM_CHANNEL_MEMBER_ID_MAX_LENGTH
  ) {
    throw teamError('invalidChannelMember')
  }
  return value
}

/** 校验成员 role：必须是 'human' 或 'agent'。 */
export function normalizeMemberRole(value: unknown): ChannelMemberRole {
  if (typeof value !== 'string' || !(TEAM_CHANNEL_MEMBER_ROLES as readonly string[]).includes(value)) {
    throw teamError('invalidChannelMember')
  }
  return value as ChannelMemberRole
}

/** 校验消息 id：非空、长度受限。 */
export function normalizeMessageId(value: unknown): string {
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.length > TEAM_CHANNEL_MESSAGE_ID_MAX_LENGTH
  ) {
    throw teamError('invalidChannelMessage')
  }
  return value
}

/** 校验消息正文：非空、不超上限。 */
export function normalizeMessageBody(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw teamError('invalidChannelMessage')
  }
  if (value.length > TEAM_CHANNEL_MESSAGE_MAX_LENGTH) {
    throw teamError('invalidChannelMessage')
  }
  return value
}

/** 校验 authorKind：必须是 'human' / 'agent' / 'coordinator'。 */
const AUTHOR_KINDS = ['human', 'agent', 'coordinator'] as const
export function normalizeAuthorKind(value: unknown): 'human' | 'agent' | 'coordinator' {
  if (typeof value !== 'string' || !(AUTHOR_KINDS as readonly string[]).includes(value)) {
    throw teamError('invalidChannelMessage')
  }
  return value as 'human' | 'agent' | 'coordinator'
}

/** 校验 replyToMessageId：null 或非空字符串。 */
export function normalizeReplyTo(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.length > TEAM_CHANNEL_MESSAGE_ID_MAX_LENGTH
  ) {
    throw teamError('invalidChannelMessage')
  }
  return value
}

/** 校验分页 limit。 */
function normalizePageLimit(limit: unknown): number {
  if (limit === undefined || limit === null) return TEAM_CHANNEL_MESSAGE_PAGE_SIZE
  if (
    typeof limit !== 'number'
    || !Number.isInteger(limit)
    || limit < 1
    || limit > TEAM_CHANNEL_MESSAGE_PAGE_MAX
  ) {
    throw teamError('invalidChannelInput')
  }
  return limit
}

function normalizeBeforeSeq(beforeSeq: unknown): number | undefined {
  if (beforeSeq === undefined || beforeSeq === null) return undefined
  if (
    typeof beforeSeq !== 'number'
    || !Number.isInteger(beforeSeq)
    || beforeSeq < 1
  ) {
    throw teamError('invalidChannelInput')
  }
  return beforeSeq
}

export function normalizeThroughSeq(value: unknown): number {
  if (
    typeof value !== 'number'
    || !Number.isInteger(value)
    || value < 0
  ) {
    throw teamError('invalidChannelInput')
  }
  return value
}

// ── 行 → 投影 ──────────────────────────────────────────────────────────

function rowToChannelSummary(row: ChannelRow): ChannelSummary {
  let dirs: string[] = []
  let name = ''
  let purpose = ''
  let instructions = ''
  let coordinatorId: string | null = null
  try {
    const json = JSON.parse(row.channel_json) as unknown
    if (isRecord(json)) {
      if (typeof json.name === 'string') name = json.name
      if (typeof json.purpose === 'string') purpose = json.purpose
      if (typeof json.instructions === 'string') instructions = json.instructions
      if (typeof json.coordinatorId === 'string') coordinatorId = json.coordinatorId
      if (Array.isArray(json.directories)) {
        dirs = json.directories.filter(
          (d): d is string => typeof d === 'string',
        )
      }
    }
  } catch {
    // 损坏的 JSON 回退默认值
  }
  return {
    id: row.id,
    teamId: row.team_id,
    name,
    purpose,
    instructions,
    directories: dirs,
    coordinatorId,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function rowToMemberSummary(row: ChannelMemberRow): ChannelMemberSummary {
  return {
    channelId: row.channel_id,
    memberId: row.member_id,
    role: row.role as ChannelMemberRole,
    addedAt: row.added_at,
  }
}

function rowToMessageSummary(row: ChannelMessageRow): ChannelMessageSummary {
  return {
    id: row.message_id,
    channelId: row.channel_id,
    authorId: row.author_id,
    authorKind: row.author_kind as 'human' | 'agent' | 'coordinator',
    body: row.body,
    replyToMessageId: row.reply_to_message_id,
    seq: row.seq,
    createdAt: row.created_at,
  }
}

// ── 公开 API ───────────────────────────────────────────────────────────

export interface CreateChannelOptions {
  id: string
  teamId: string
  name: string
  purpose: string
  instructions?: string
  directories: string[]
  coordinatorId?: string | null
  at: string
}

export function createChannelRow(
  db: DatabaseType,
  options: CreateChannelOptions,
): ChannelSummary {
  const {
    id, teamId, name, purpose, instructions = '', directories, coordinatorId = null, at,
  } = options
  const channelJson = JSON.stringify({ name, purpose, instructions, directories, coordinatorId })
  db.prepare(
    `INSERT INTO channels(id, team_id, channel_json, archived_at, created_at, updated_at)
     VALUES (?, ?, ?, NULL, ?, ?)`,
  ).run(id, teamId, channelJson, at, at)

  const row = db
    .prepare('SELECT * FROM channels WHERE id = ?')
    .get(id) as ChannelRow
  return rowToChannelSummary(row)
}

/** 查找频道行；不存在返回 undefined。 */
export function findChannelRow(
  db: DatabaseType,
  channelId: string,
): ChannelRow | undefined {
  return db
    .prepare('SELECT * FROM channels WHERE id = ?')
    .get(channelId) as ChannelRow | undefined
}

/** 要求频道存在且未归档；否则抛领域错误。 */
export function requireActiveChannel(
  db: DatabaseType,
  channelId: string,
): ChannelRow {
  const row = findChannelRow(db, channelId)
  if (!row) throw teamError('channelNotFound', { channelId })
  if (row.archived_at !== null) throw teamError('channelArchived', { channelId })
  return row
}

/** 要求频道存在（含已归档）；不存在抛 channelNotFound。 */
export function requireChannelRow(
  db: DatabaseType,
  channelId: string,
): ChannelRow {
  const row = findChannelRow(db, channelId)
  if (!row) throw teamError('channelNotFound', { channelId })
  return row
}

export function listChannelRows(
  db: DatabaseType,
  teamId: string,
  archived: boolean,
): ChannelSummary[] {
  const sql = archived
    ? 'SELECT * FROM channels WHERE team_id = ? AND archived_at IS NOT NULL ORDER BY created_at ASC, id ASC'
    : 'SELECT * FROM channels WHERE team_id = ? AND archived_at IS NULL ORDER BY created_at ASC, id ASC'
  const rows = db.prepare(sql).all(teamId) as ChannelRow[]
  return rows.map(rowToChannelSummary)
}

export function addChannelMemberRow(
  db: DatabaseType,
  options: {
    channelId: string
    memberId: string
    role: ChannelMemberRole
    at: string
  },
): ChannelMemberSummary {
  const { channelId, memberId, role, at } = options
  // 先检查是否已存在
  const existing = db
    .prepare('SELECT member_id FROM channel_members WHERE channel_id = ? AND member_id = ?')
    .get(channelId, memberId)
  if (existing) throw teamError('invalidChannelMember')

  db.prepare(
    `INSERT INTO channel_members(channel_id, member_id, role, added_at)
     VALUES (?, ?, ?, ?)`,
  ).run(channelId, memberId, role, at)

  const row = db
    .prepare('SELECT * FROM channel_members WHERE channel_id = ? AND member_id = ?')
    .get(channelId, memberId) as ChannelMemberRow
  return rowToMemberSummary(row)
}

export function removeChannelMemberRow(
  db: DatabaseType,
  options: {
    channelId: string
    memberId: string
  },
): ChannelMemberSummary {
  const { channelId, memberId } = options
  const row = db
    .prepare('SELECT * FROM channel_members WHERE channel_id = ? AND member_id = ?')
    .get(channelId, memberId) as ChannelMemberRow | undefined
  if (!row) throw teamError('invalidChannelMember')

  db.prepare(
    'DELETE FROM channel_members WHERE channel_id = ? AND member_id = ?',
  ).run(channelId, memberId)

  return rowToMemberSummary(row)
}

export function sendChannelMessageRow(
  db: DatabaseType,
  options: {
    channelId: string
    messageId: string
    authorId: string
    authorKind: 'human' | 'agent' | 'coordinator'
    body: string
    replyToMessageId: string | null
    at: string
  },
): ChannelMessageSummary {
  const { channelId, messageId, authorId, authorKind, body, replyToMessageId, at } = options
  db.prepare(
    `INSERT INTO channel_messages(channel_id, message_id, author_id, author_kind, body, reply_to_message_id, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(channel_id, message_id) DO UPDATE SET
       author_id = excluded.author_id,
       author_kind = excluded.author_kind,
       body = excluded.body,
       reply_to_message_id = excluded.reply_to_message_id`,
  ).run(channelId, messageId, authorId, authorKind, body, replyToMessageId, at)

  const row = db
    .prepare('SELECT * FROM channel_messages WHERE channel_id = ? AND message_id = ?')
    .get(channelId, messageId) as ChannelMessageRow
  return rowToMessageSummary(row)
}

/** 按消息 id 读取单条消息（频道响应命令只带 messageId 时用）。 */
export function findChannelMessageRow(
  db: DatabaseType,
  channelId: string,
  messageId: string,
): ChannelMessageSummary | undefined {
  const row = db
    .prepare('SELECT * FROM channel_messages WHERE channel_id = ? AND message_id = ?')
    .get(channelId, messageId) as ChannelMessageRow | undefined
  return row ? rowToMessageSummary(row) : undefined
}

export function loadChannelMessagesRow(
  db: DatabaseType,
  options: {
    channelId: string
    beforeSeq?: unknown
    limit: unknown
  },
): ChannelMessagePage {
  const limit = normalizePageLimit(options.limit)
  const beforeSeq = normalizeBeforeSeq(options.beforeSeq)
  const sql = beforeSeq === undefined
    ? `SELECT * FROM channel_messages WHERE channel_id = ?
       ORDER BY seq DESC LIMIT ?`
    : `SELECT * FROM channel_messages WHERE channel_id = ? AND seq < ?
       ORDER BY seq DESC LIMIT ?`
  const rows = (
    beforeSeq === undefined
      ? db.prepare(sql).all(options.channelId, limit + 1)
      : db.prepare(sql).all(options.channelId, beforeSeq, limit + 1)
  ) as ChannelMessageRow[]

  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const messages = page.reverse().map(rowToMessageSummary)

  return {
    messages,
    hasMore,
    oldestSeq: page.length > 0 ? page[0].seq : null,
  }
}

export function markChannelReadRow(
  db: DatabaseType,
  options: {
    channelId: string
    memberId: string
    throughSeq: number
  },
): ChannelMarkReadResult {
  const { channelId, memberId, throughSeq } = options

  // upsert 已读位：取 max(现有, 新值)
  db.prepare(
    `INSERT INTO channel_reads(channel_id, member_id, through_sequence)
     VALUES (?, ?, ?)
     ON CONFLICT(channel_id, member_id) DO UPDATE SET
       through_sequence = MAX(channel_reads.through_sequence, excluded.through_sequence)`,
  ).run(channelId, memberId, throughSeq)

  const row = db
    .prepare('SELECT * FROM channel_reads WHERE channel_id = ? AND member_id = ?')
    .get(channelId, memberId) as ChannelReadRow

  // 未读数 = seq > through_sequence 的消息数
  const unreadRow = db
    .prepare('SELECT COUNT(*) AS count FROM channel_messages WHERE channel_id = ? AND seq > ?')
    .get(channelId, row.through_sequence) as { count: number }

  return {
    channelId,
    memberId,
    throughSeq: row.through_sequence,
    unreadCount: unreadRow.count,
  }
}

export function archiveChannelRow(
  db: DatabaseType,
  channelId: string,
  at: string,
): ChannelSummary {
  db.prepare(
    'UPDATE channels SET archived_at = ?, updated_at = ? WHERE id = ?',
  ).run(at, at, channelId)

  const row = db
    .prepare('SELECT * FROM channels WHERE id = ?')
    .get(channelId) as ChannelRow
  return rowToChannelSummary(row)
}

/** 恢复归档频道：清除 archived_at，频道重新出现在活跃列表。 */
export function unarchiveChannelRow(
  db: DatabaseType,
  channelId: string,
  at: string,
): ChannelSummary {
  db.prepare(
    'UPDATE channels SET archived_at = NULL, updated_at = ? WHERE id = ?',
  ).run(at, channelId)

  const row = db
    .prepare('SELECT * FROM channels WHERE id = ?')
    .get(channelId) as ChannelRow
  return rowToChannelSummary(row)
}

/** 更新频道可编辑字段；缺省字段保持原值。 */
export function updateChannelRow(
  db: DatabaseType,
  options: {
    channelId: string
    patch: {
      name?: string
      purpose?: string
      instructions?: string
      directories?: string[]
      coordinatorId?: string | null
    }
    at: string
  },
): ChannelSummary {
  const { channelId, patch, at } = options
  const current = getChannelSummary(db, channelId)
  if (!current) throw teamError('channelNotFound', { channelId })
  const next = {
    name: patch.name ?? current.name,
    purpose: patch.purpose ?? current.purpose,
    instructions: patch.instructions ?? current.instructions ?? '',
    directories: patch.directories ?? current.directories,
    coordinatorId: patch.coordinatorId === undefined
      ? current.coordinatorId ?? null
      : patch.coordinatorId,
  }
  db.prepare(
    'UPDATE channels SET channel_json = ?, updated_at = ? WHERE id = ?',
  ).run(JSON.stringify(next), at, channelId)

  const row = db
    .prepare('SELECT * FROM channels WHERE id = ?')
    .get(channelId) as ChannelRow
  return rowToChannelSummary(row)
}

/** 查询单个频道投影（含已归档）。 */
export function getChannelSummary(
  db: DatabaseType,
  channelId: string,
): ChannelSummary | undefined {
  const row = findChannelRow(db, channelId)
  if (!row) return undefined
  return rowToChannelSummary(row)
}

// ── 频道侧边栏投影（PA-18 #147） ─────────────────────────────────────────

/** 列出频道的全部成员。 */
export function listChannelMembersRow(
  db: DatabaseType,
  channelId: string,
): ChannelMemberSummary[] {
  const rows = db
    .prepare('SELECT * FROM channel_members WHERE channel_id = ? ORDER BY added_at ASC')
    .all(channelId) as ChannelMemberRow[]
  return rows.map(rowToMemberSummary)
}

/** 频道的最后一条消息（seq 最大）；无消息返回 undefined。 */
export function getChannelLastMessageRow(
  db: DatabaseType,
  channelId: string,
): ChannelMessageSummary | undefined {
  const row = db
    .prepare(
      'SELECT * FROM channel_messages WHERE channel_id = ? ORDER BY seq DESC LIMIT 1',
    )
    .get(channelId) as ChannelMessageRow | undefined
  return row ? rowToMessageSummary(row) : undefined
}

/** 查询成员在频道中的未读数（seq > through_sequence 的消息数）。 */
export function getChannelUnreadCountRow(
  db: DatabaseType,
  channelId: string,
  memberId: string,
): number {
  const throughSeq = getChannelReadThroughSeqRow(db, channelId, memberId)
  const row = db
    .prepare('SELECT COUNT(*) AS count FROM channel_messages WHERE channel_id = ? AND seq > ?')
    .get(channelId, throughSeq) as { count: number }
  return row.count
}

// 校验函数已在各自定义处 export，service 层直接 import。

// ── 上下文包读取（#165） ─────────────────────────────────────────────────

/**
 * 读取最近 N 条消息（按 seq 升序）。
 *
 * 上下文包的候选窗口：不受分页上限约束（分页上限是渲染层请求大小校验，
 * 这里由调用方给出明确窗口），预算与截断交给纯函数构建器。
 */
export function listRecentChannelMessagesRow(
  db: DatabaseType,
  channelId: string,
  limit: number,
): ChannelMessageSummary[] {
  const rows = db
    .prepare(
      `SELECT * FROM channel_messages WHERE channel_id = ?
       ORDER BY seq DESC LIMIT ?`,
    )
    .all(channelId, limit) as ChannelMessageRow[]
  return rows.reverse().map(rowToMessageSummary)
}

/** 读取 seq ∈ [fromSeq, toSeq] 的消息（按 seq 升序，最多 limit 条）。 */
export function listChannelMessagesInRangeRow(
  db: DatabaseType,
  options: { channelId: string; fromSeq: number; toSeq: number; limit: number },
): ChannelMessageSummary[] {
  const { channelId, fromSeq, toSeq, limit } = options
  const rows = db
    .prepare(
      `SELECT * FROM channel_messages WHERE channel_id = ? AND seq >= ? AND seq <= ?
       ORDER BY seq ASC LIMIT ?`,
    )
    .all(channelId, fromSeq, toSeq, limit) as ChannelMessageRow[]
  return rows.map(rowToMessageSummary)
}

/** 统计 seq ∈ [fromSeq, toSeq] 的消息数（摘要阈值判断用）。 */
export function countChannelMessagesInRangeRow(
  db: DatabaseType,
  options: { channelId: string; fromSeq: number; toSeq: number },
): number {
  const row = db
    .prepare(
      'SELECT COUNT(*) AS count FROM channel_messages WHERE channel_id = ? AND seq >= ? AND seq <= ?',
    )
    .get(options.channelId, options.fromSeq, options.toSeq) as { count: number }
  return row.count
}

/** 成员在频道里的已读游标（seq）；没有读位返回 0。 */
export function getChannelReadThroughSeqRow(
  db: DatabaseType,
  channelId: string,
  memberId: string,
): number {
  const row = db
    .prepare('SELECT through_sequence FROM channel_reads WHERE channel_id = ? AND member_id = ?')
    .get(channelId, memberId) as { through_sequence: number } | undefined
  return row?.through_sequence ?? 0
}
