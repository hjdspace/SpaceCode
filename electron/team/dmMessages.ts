/**
 * DM 消息仓储（PA-09 #138）：会话登记、消息 upsert 与分页读取。
 *
 * 消息的渲染真相是 renderer 的完整 Message 投影（工具卡 / 权限卡 / 时间线 /
 * metadata 都在 payload_json 里），按 (conversation_id, message_id) upsert：
 * 流式过程中先落中间态、收尾后重写最终内容，库里始终只有一份。
 * `seq` 是插入序号，作为分页锚点 —— 翻页只向前走，不依赖时间戳的稳定性。
 * 校验规则与 OpenBot 的写路径一致：同一命令重复提交写不进第二行（幂等）。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import {
  TEAM_DM_MESSAGE_ID_MAX_LENGTH,
  TEAM_DM_MESSAGE_MAX_BATCH,
  TEAM_DM_MESSAGE_PAGE_MAX,
  TEAM_DM_MESSAGE_PAGE_SIZE,
  TEAM_DM_SESSION_ID_MAX_LENGTH,
  type TeamDmAppendResult,
  type TeamDmMessagePage,
} from '@/shared/channels/team'
import type { Message } from '@/types'
import { teamError } from './errors'

const MESSAGE_ROLES = ['user', 'assistant', 'system'] as const

interface MessageRow {
  seq: number
  payload_json: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 会话 id：非空、长度受限的字符串（teammateId 派生的稳定 UUID）。 */
export function isDmSessionId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.trim().length > 0
    && value.length <= TEAM_DM_SESSION_ID_MAX_LENGTH
  )
}

/** 校验单条消息：只钉 id / role / content / timestamp 这些排序与渲染必需的骨架，其余字段原样进 payload。 */
function normalizeDmMessage(raw: unknown): Message {
  if (!isRecord(raw)) throw teamError('invalidCommand')
  const id = raw.id
  if (
    typeof id !== 'string'
    || id.trim().length === 0
    || id.length > TEAM_DM_MESSAGE_ID_MAX_LENGTH
  ) {
    throw teamError('invalidCommand')
  }
  if (!(MESSAGE_ROLES as readonly string[]).includes(raw.role as string)) {
    throw teamError('invalidCommand')
  }
  if (typeof raw.content !== 'string') throw teamError('invalidCommand')
  if (typeof raw.timestamp !== 'number' || !Number.isFinite(raw.timestamp)) {
    throw teamError('invalidCommand')
  }
  return raw as unknown as Message
}

/** 解析批量 append 的消息数组：非空、不超上限、逐条校验。 */
export function normalizeDmMessageBatch(raw: unknown): Message[] {
  if (!Array.isArray(raw) || raw.length === 0) throw teamError('invalidCommand')
  if (raw.length > TEAM_DM_MESSAGE_MAX_BATCH) throw teamError('invalidCommand')
  return raw.map(normalizeDmMessage)
}

/** 解析分页参数：limit 缺省取默认页大小，越界一律稳定拒绝。 */
function normalizePage(limit: unknown): number {
  if (limit === undefined || limit === null) return TEAM_DM_MESSAGE_PAGE_SIZE
  if (
    typeof limit !== 'number'
    || !Number.isInteger(limit)
    || limit < 1
    || limit > TEAM_DM_MESSAGE_PAGE_MAX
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

/**
 * 登记会话（首条消息时创建）。会话 id 由 teammateId 派生，1:1；
 * 同一会话 id 换队友、同队友换会话 id 都是协议错误，稳定拒绝而不是静默改写。
 */
function ensureConversationRow(
  db: DatabaseType,
  options: { sessionId: string; teamId: string; teammateId: string; at: string },
): void {
  const { sessionId, teamId, teammateId, at } = options
  const byId = db
    .prepare('SELECT teammate_id FROM conversations WHERE id = ?')
    .get(sessionId) as { teammate_id: string } | undefined
  if (byId && byId.teammate_id !== teammateId) throw teamError('invalidCommand')
  const byTeammate = db
    .prepare('SELECT id FROM conversations WHERE team_id = ? AND teammate_id = ?')
    .get(teamId, teammateId) as { id: string } | undefined
  if (byTeammate && byTeammate.id !== sessionId) throw teamError('invalidCommand')

  db.prepare(
    `INSERT OR IGNORE INTO conversations(id, team_id, teammate_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(sessionId, teamId, teammateId, at, at)
}

/** 批量落库：会话登记 + 每条消息 upsert + 会话 updated_at 收尾，同一事务。 */
export function appendDmMessageRows(
  db: DatabaseType,
  options: {
    sessionId: string
    teamId: string
    teammateId: string
    messages: Message[]
    at: string
  },
): TeamDmAppendResult {
  const { sessionId, teamId, teammateId, messages, at } = options
  const upsert = db.prepare(
    `INSERT INTO messages(conversation_id, message_id, role, payload_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(conversation_id, message_id) DO UPDATE SET
       role = excluded.role,
       payload_json = excluded.payload_json,
       updated_at = excluded.updated_at`,
  )
  const touchConversation = db.prepare(
    'UPDATE conversations SET updated_at = ? WHERE id = ?',
  )

  db.transaction(() => {
    ensureConversationRow(db, { sessionId, teamId, teammateId, at })
    for (const message of messages) {
      upsert.run(
        sessionId,
        message.id,
        message.role,
        JSON.stringify(message),
        at,
        at,
      )
    }
    touchConversation.run(at, sessionId)
  })()

  return { sessionId, count: messages.length }
}

/** 分页读取：seq 降序取 limit+1 判定 hasMore，再反转成升序页。 */
export function loadDmMessageRows(
  db: DatabaseType,
  options: { sessionId: string; beforeSeq?: unknown; limit: unknown },
): TeamDmMessagePage {
  const limit = normalizePage(options.limit)
  const beforeSeq = normalizeBeforeSeq(options.beforeSeq)
  const sql = beforeSeq === undefined
    ? `SELECT seq, payload_json FROM messages WHERE conversation_id = ?
       ORDER BY seq DESC LIMIT ?`
    : `SELECT seq, payload_json FROM messages WHERE conversation_id = ? AND seq < ?
       ORDER BY seq DESC LIMIT ?`
  const rows = (
    beforeSeq === undefined
      ? db.prepare(sql).all(options.sessionId, limit + 1)
      : db.prepare(sql).all(options.sessionId, beforeSeq, limit + 1)
  ) as MessageRow[]

  const hasMore = rows.length > limit
  const page = hasMore ? rows.slice(0, limit) : rows
  let messages: Message[] = []
  for (const row of page.reverse()) {
    try {
      messages.push(JSON.parse(row.payload_json) as Message)
    } catch {
      // 单条 payload 损坏：跳过该行，分页其余照常返回
    }
  }
  return {
    messages,
    hasMore,
    oldestSeq: page.length > 0 ? page[0].seq : null,
  }
}
