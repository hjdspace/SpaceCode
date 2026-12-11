/**
 * Mailbox 仓储（PA-10 #139）：队友之间直接投递消息。
 *
 * 领域语义：
 *  - A 发给 B 的消息可送达并持久化，B 能读到（收件箱分页）。
 *  - expectsReply 区分「请求回复」与「仅更新」，收件侧可区分。
 *  - Router 收到抄送记录（copied_to_router = 1），但不强制中转。
 *  - 队友 @ 接力有轮次上限（TEAM_MAILBOX_RELAY_LIMIT），超限停止并通知 Router。
 *  - 消息不携带任何 Mandate 或直接触发建单。
 *
 * 参考实现：OpenBot `send_message` 工具的 expectsReply 语义、
 * `MailboxStore` 的持久化与 idempotency、`ChannelRequestReturns` 的抄送模式。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import { randomUUID } from 'crypto'
import {
  TEAM_MAILBOX_ATTACHMENT_MAX_ITEMS,
  TEAM_MAILBOX_ATTACHMENT_MAX_LENGTH,
  TEAM_MAILBOX_BODY_MAX_LENGTH,
  TEAM_MAILBOX_MESSAGE_ID_MAX_LENGTH,
  TEAM_MAILBOX_PAGE_MAX,
  TEAM_MAILBOX_PAGE_SIZE,
  TEAM_MAILBOX_RELAY_LIMIT,
  ROUTER_TEAMMATE_ID,
  type MailboxAttachment,
  type MailboxMessageSummary,
  type TeamMailboxMessagePage,
  type TeamMailboxSendResult,
} from '@/shared/channels/team'
import { teamError } from './errors'

// ── 行映射 ───────────────────────────────────────────────────────────

interface MailboxRow {
  seq: number
  id: string
  team_id: string
  from_teammate_id: string
  to_teammate_id: string
  body: string
  attachments_json: string
  expects_reply: number
  reply_to_message_id: string | null
  copied_to_router: number
  relay_depth: number
  read_at: string | null
  created_at: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 校验消息 id：非空、长度受限。 */
function normalizeMessageId(value: unknown, generated: string): string {
  if (value === undefined || value === null) return generated
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.length > TEAM_MAILBOX_MESSAGE_ID_MAX_LENGTH
  ) {
    throw teamError('invalidMailboxMessage')
  }
  return value
}

/** 校验正文：非空、不超上限。 */
function normalizeBody(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw teamError('invalidMailboxBody')
  }
  if (value.length > TEAM_MAILBOX_BODY_MAX_LENGTH) {
    throw teamError('invalidMailboxBody')
  }
  return value
}

/** 校验附件列表：不超数量上限、每条 type/ref 非空且长度受限。 */
function normalizeAttachments(value: unknown): MailboxAttachment[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw teamError('invalidMailboxAttachment')
  if (value.length > TEAM_MAILBOX_ATTACHMENT_MAX_ITEMS) throw teamError('invalidMailboxAttachment')

  const attachments: MailboxAttachment[] = []
  for (const entry of value) {
    if (!isRecord(entry)) throw teamError('invalidMailboxAttachment')
    const type = entry.type
    const ref = entry.ref
    if (
      typeof type !== 'string'
      || type.trim().length === 0
      || type.length > 64
    ) {
      throw teamError('invalidMailboxAttachment')
    }
    if (
      typeof ref !== 'string'
      || ref.trim().length === 0
      || ref.length > TEAM_MAILBOX_ATTACHMENT_MAX_LENGTH
    ) {
      throw teamError('invalidMailboxAttachment')
    }
    attachments.push({ type, ref })
  }
  return attachments
}

/** 校验 replyToMessageId：null 或非空字符串。 */
function normalizeReplyTo(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (
    typeof value !== 'string'
    || value.trim().length === 0
    || value.length > TEAM_MAILBOX_MESSAGE_ID_MAX_LENGTH
  ) {
    throw teamError('invalidMailboxMessage')
  }
  return value
}

/** 校验 expectsReply 布尔。 */
function normalizeExpectsReply(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value !== 'boolean') throw teamError('invalidMailboxMessage')
  return value
}

/** 分页参数归一化。 */
function normalizePageLimit(limit: unknown): number {
  if (limit === undefined || limit === null) return TEAM_MAILBOX_PAGE_SIZE
  if (
    typeof limit !== 'number'
    || !Number.isInteger(limit)
    || limit < 1
    || limit > TEAM_MAILBOX_PAGE_MAX
  ) {
    throw teamError('invalidCommand')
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
    throw teamError('invalidCommand')
  }
  return beforeSeq
}

// ── 行 → 投影 ──────────────────────────────────────────────────────────

function rowToSummary(row: MailboxRow): MailboxMessageSummary {
  let attachments: MailboxAttachment[] = []
  try {
    const parsed = JSON.parse(row.attachments_json) as unknown
    if (Array.isArray(parsed)) {
      attachments = parsed.filter(
        (item): item is MailboxAttachment =>
          isRecord(item)
          && typeof item.type === 'string'
          && typeof item.ref === 'string',
      )
    }
  } catch {
    // 损坏的 JSON 回退空数组
  }
  return {
    id: row.id,
    teamId: row.team_id,
    fromTeammateId: row.from_teammate_id,
    toTeammateId: row.to_teammate_id,
    body: row.body,
    attachments,
    expectsReply: row.expects_reply === 1,
    replyToMessageId: row.reply_to_message_id,
    copiedToRouter: row.copied_to_router === 1,
    relayDepth: row.relay_depth,
    readAt: row.read_at,
    createdAt: row.created_at,
  }
}

// ── 公开 API ───────────────────────────────────────────────────────────

/** 按 id 读一条 Mailbox 消息；不存在返回 null（工具面的幂等键命中查询用）。 */
export function findMailboxMessage(
  db: DatabaseType,
  options: { teamId: string; messageId: string },
): { message: MailboxMessageSummary; relayBlocked: boolean } | null {
  const row = db
    .prepare('SELECT * FROM mailbox_messages WHERE team_id = ? AND id = ?')
    .get(options.teamId, options.messageId) as MailboxRow | undefined
  if (!row) return null
  return {
    message: rowToSummary(row),
    relayBlocked: row.relay_depth >= TEAM_MAILBOX_RELAY_LIMIT,
  }
}

export interface SendMailboxOptions {
  teamId: string
  fromTeammateId: string
  toTeammateId: string
  body: string
  attachments?: MailboxAttachment[]
  expectsReply?: boolean
  replyToMessageId?: string | null
  /**
   * 显式消息 id：工具面的幂等键（同一工具调用重放只落一行），
   * 以及自动回流结果的确定性 id。缺省随机 UUID。
   */
  messageId?: string
  /** 测试注入稳定 ID。 */
  newMessageId?: () => string
  at: string
}

export function sendMailboxMessage(
  db: DatabaseType,
  options: SendMailboxOptions,
): TeamMailboxSendResult & { created: boolean } {
  const {
    teamId,
    fromTeammateId,
    toTeammateId,
    at,
  } = options

  if (fromTeammateId === toTeammateId) {
    throw teamError('invalidMailboxMessage')
  }

  const body = normalizeBody(options.body)
  const attachments = normalizeAttachments(options.attachments)
  const expectsReply = normalizeExpectsReply(options.expectsReply)
  const replyToMessageId = normalizeReplyTo(options.replyToMessageId)
  const messageId = normalizeMessageId(
    options.messageId,
    options.newMessageId?.() ?? randomUUID(),
  )

  // 幂等：显式 id 已落库时直接回放既有行，本次不产生新写入。
  // 工具调用重放与自动回流重试都靠这一条，调用方不必各自查一遍。
  const existing = findMailboxMessage(db, { teamId, messageId })
  if (existing) return { ...existing, created: false }

  // 接力深度：回复链的深度 = 原消息 depth + 1
  // 首条消息（replyToMessageId === null）depth = 0
  let relayDepth = 0
  let copiedToRouter = false

  if (replyToMessageId !== null) {
    const parent = db
      .prepare(
        'SELECT relay_depth, from_teammate_id, to_teammate_id FROM mailbox_messages WHERE team_id = ? AND id = ?',
      )
      .get(teamId, replyToMessageId) as
      | { relay_depth: number; from_teammate_id: string; to_teammate_id: string }
      | undefined

    if (!parent) {
      throw teamError('invalidMailboxMessage')
    }

    // 接力方向：parent 的收件人是当前发件人，才算正常接力
    if (parent.to_teammate_id !== fromTeammateId) {
      throw teamError('invalidMailboxMessage')
    }

    relayDepth = parent.relay_depth + 1

    // 接力链上的抄送：如果当前发件人或收件人之一是 Router，不抄送自己
    copiedToRouter =
      fromTeammateId !== ROUTER_TEAMMATE_ID
      && toTeammateId !== ROUTER_TEAMMATE_ID
  } else {
    // 首条消息：发给 Router 的不抄送（Router 自己就是收件人）；
    // Router 发给别人的也不抄送（Router 自己就是发件人）
    copiedToRouter =
      toTeammateId !== ROUTER_TEAMMATE_ID
      && fromTeammateId !== ROUTER_TEAMMATE_ID
  }

  // 轮次上限检查：超过则消息仍然落库（审计可见），但标记 relayBlocked
  const relayBlocked = relayDepth >= TEAM_MAILBOX_RELAY_LIMIT

  db.prepare(
    `INSERT INTO mailbox_messages(
       id, team_id, from_teammate_id, to_teammate_id, body, attachments_json,
       expects_reply, reply_to_message_id, copied_to_router, relay_depth,
       read_at, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
  ).run(
    messageId,
    teamId,
    fromTeammateId,
    toTeammateId,
    body,
    JSON.stringify(attachments),
    expectsReply ? 1 : 0,
    replyToMessageId,
    copiedToRouter ? 1 : 0,
    relayDepth,
    at,
  )

  const row = db
    .prepare('SELECT * FROM mailbox_messages WHERE team_id = ? AND id = ?')
    .get(teamId, messageId) as MailboxRow

  return {
    message: rowToSummary(row),
    relayBlocked,
    created: true,
  }
}

export function loadMailboxInbox(
  db: DatabaseType,
  options: {
    teamId: string
    teammateId: string
    beforeSeq?: unknown
    limit?: unknown
  },
): TeamMailboxMessagePage {
  const limit = normalizePageLimit(options.limit)
  const beforeSeq = normalizeBeforeSeq(options.beforeSeq)

  const sql = beforeSeq === undefined
    ? `SELECT * FROM mailbox_messages WHERE team_id = ? AND to_teammate_id = ?
       ORDER BY seq DESC LIMIT ?`
    : `SELECT * FROM mailbox_messages WHERE team_id = ? AND to_teammate_id = ? AND seq < ?
       ORDER BY seq DESC LIMIT ?`

  const rows = (
    beforeSeq === undefined
      ? db.prepare(sql).all(options.teamId, options.teammateId, limit + 1)
      : db.prepare(sql).all(options.teamId, options.teammateId, beforeSeq, limit + 1)
  ) as MailboxRow[]

  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const messages = page.reverse().map(rowToSummary)

  return {
    messages,
    hasMore,
    oldestSeq: page.length > 0 ? page[0].seq : null,
  }
}

export function markMailboxRead(
  db: DatabaseType,
  options: {
    teamId: string
    teammateId: string
    messageIds: string[]
    at: string
  },
): number {
  const { teamId, teammateId, messageIds, at } = options
  if (messageIds.length === 0) return 0

  const stmt = db.prepare(
    `UPDATE mailbox_messages SET read_at = ?
     WHERE team_id = ? AND to_teammate_id = ? AND id = ? AND read_at IS NULL`,
  )

  let marked = 0
  for (const messageId of messageIds) {
    const result = stmt.run(at, teamId, teammateId, messageId)
    marked += result.changes
  }
  return marked
}

/** 读取 Router 抄送的消息列表（copied_to_router = 1）。 */
export function loadRouterCopies(
  db: DatabaseType,
  options: {
    teamId: string
    beforeSeq?: unknown
    limit?: unknown
  },
): TeamMailboxMessagePage {
  const limit = normalizePageLimit(options.limit)
  const beforeSeq = normalizeBeforeSeq(options.beforeSeq)

  const sql = beforeSeq === undefined
    ? `SELECT * FROM mailbox_messages WHERE team_id = ? AND copied_to_router = 1
       ORDER BY seq DESC LIMIT ?`
    : `SELECT * FROM mailbox_messages WHERE team_id = ? AND copied_to_router = 1 AND seq < ?
       ORDER BY seq DESC LIMIT ?`

  const rows = (
    beforeSeq === undefined
      ? db.prepare(sql).all(options.teamId, limit + 1)
      : db.prepare(sql).all(options.teamId, beforeSeq, limit + 1)
  ) as MailboxRow[]

  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  const messages = page.reverse().map(rowToSummary)

  return {
    messages,
    hasMore,
    oldestSeq: page.length > 0 ? page[0].seq : null,
  }
}
