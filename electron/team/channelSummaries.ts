/**
 * 频道版本化摘要与上下文事实指纹（#165）。
 *
 * 摘要是「转录之外旧消息」的唯一载体：一条消息要么以原文出现在上下文里，
 * 要么落在某版摘要的 source_message_ids 中，不会两处都有。
 * 每版摘要记录 (channel_id, sequence, through_seq, source_message_ids)，
 * sequence 在同一频道内单调递增，through_seq 是「已覆盖到哪条消息」的边界。
 *
 * 事实指纹按 (channel_id, member_id) 记录：频道事实没变时不重发事实块。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import { randomUUID } from 'crypto'
import type {
  ChannelContextMessage,
  ChannelContextSummary,
} from './channelContextPackage'
import {
  CHANNEL_CONTEXT_SUMMARY_INPUT_MESSAGE_MAX_CHARS,
  CHANNEL_CONTEXT_SUMMARY_MAX_CHARS,
} from './channelContextPackage'

interface ChannelSummaryRow {
  id: string
  channel_id: string
  sequence: number
  through_seq: number
  source_message_ids: string
  summary: string
  created_at: string
}

function rowToSummary(row: ChannelSummaryRow): ChannelContextSummary {
  let sourceMessageIds: string[] = []
  try {
    const parsed = JSON.parse(row.source_message_ids) as unknown
    if (Array.isArray(parsed)) {
      sourceMessageIds = parsed.filter((id): id is string => typeof id === 'string')
    }
  } catch {
    // 摘要行损坏时退化为「没有来源」，不影响转录继续可用。
  }
  return {
    sequence: row.sequence,
    throughSeq: row.through_seq,
    sourceMessageIds,
    summary: row.summary,
  }
}

/** 列出频道的全部摘要，按 sequence 升序（最旧在前）。 */
export function listChannelSummariesRow(
  db: DatabaseType,
  channelId: string,
): ChannelContextSummary[] {
  const rows = db
    .prepare('SELECT * FROM channel_summaries WHERE channel_id = ? ORDER BY sequence ASC')
    .all(channelId) as ChannelSummaryRow[]
  return rows.map(rowToSummary)
}

/** 最新一版摘要；没有返回 null。 */
export function latestChannelSummaryRow(
  db: DatabaseType,
  channelId: string,
): ChannelContextSummary | null {
  const row = db
    .prepare('SELECT * FROM channel_summaries WHERE channel_id = ? ORDER BY sequence DESC LIMIT 1')
    .get(channelId) as ChannelSummaryRow | undefined
  return row ? rowToSummary(row) : null
}

/** 追加一版摘要；sequence 由服务端按频道单调递增。 */
export function insertChannelSummaryRow(
  db: DatabaseType,
  options: {
    channelId: string
    throughSeq: number
    sourceMessageIds: string[]
    summary: string
    at: string
    id?: string
  },
): ChannelContextSummary {
  const { channelId, throughSeq, sourceMessageIds, summary, at } = options
  const nextSeq = db
    .prepare('SELECT COALESCE(MAX(sequence), 0) + 1 AS next FROM channel_summaries WHERE channel_id = ?')
    .get(channelId) as { next: number }
  const id = options.id ?? randomUUID()
  db.prepare(
    `INSERT INTO channel_summaries(
       id, channel_id, sequence, through_seq, source_message_ids, summary, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, channelId, nextSeq.next, throughSeq, JSON.stringify(sourceMessageIds), summary, at)

  return { sequence: nextSeq.next, throughSeq, sourceMessageIds, summary }
}

/** 成员上一次拿到的频道事实指纹；没有返回 null。 */
export function getChannelContextFactsFingerprintRow(
  db: DatabaseType,
  channelId: string,
  memberId: string,
): string | null {
  const row = db
    .prepare(
      'SELECT facts_fingerprint FROM channel_context_state WHERE channel_id = ? AND member_id = ?',
    )
    .get(channelId, memberId) as { facts_fingerprint: string } | undefined
  return row?.facts_fingerprint ?? null
}

/** 记住成员这一轮拿到的频道事实指纹。 */
export function saveChannelContextFactsFingerprintRow(
  db: DatabaseType,
  options: { channelId: string; memberId: string; fingerprint: string; at: string },
): void {
  const { channelId, memberId, fingerprint, at } = options
  db.prepare(
    `INSERT INTO channel_context_state(channel_id, member_id, facts_fingerprint, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(channel_id, member_id) DO UPDATE SET
       facts_fingerprint = excluded.facts_fingerprint,
       updated_at = excluded.updated_at`,
  ).run(channelId, memberId, fingerprint, at)
}

/** 摘要提示词：只压缩事实，不评价成员，不编造。 */
export function buildChannelSummaryPrompt(input: {
  channelName: string
  purpose: string
  previous: ChannelContextSummary | null
  messages: ChannelContextMessage[]
}): string {
  const history = input.messages
    .map((message) => {
      const body =
        message.body.length > CHANNEL_CONTEXT_SUMMARY_INPUT_MESSAGE_MAX_CHARS
          ? `${message.body.slice(0, CHANNEL_CONTEXT_SUMMARY_INPUT_MESSAGE_MAX_CHARS)}…`
          : message.body
      return `[seq ${message.seq} | ${message.authorId}（${message.authorKind}）] ${body}`
    })
    .join('\n')

  return [
    '把下面的频道对话压缩成一段可复用的摘要，供后续成员继续工作。',
    '只保留：已确认的决策、结论、未决问题、关键约束、文件或提交引用。',
    '不要编造，不要评价成员，不要保留寒暄与过程性思考。',
    `输出一段不超过 ${CHANNEL_CONTEXT_SUMMARY_MAX_CHARS} 字符的摘要，语言与频道消息一致，不要标题、不要列表前缀。`,
    `频道：${input.channelName}`,
    `频道目的：${input.purpose || '（未填写）'}`,
    input.previous
      ? `上一版摘要（已覆盖到 seq ${input.previous.throughSeq}）：\n${input.previous.summary}`
      : '',
    `新增待摘要消息：\n${history}`,
  ]
    .filter(Boolean)
    .join('\n\n')
}
