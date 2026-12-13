/**
 * 频道上下文包构建器（#165）。
 *
 * 每个成员的每一轮执行都拿到一个自包含、有预算、可引用的上下文包：
 *   频道事实与分工 → 当前任务 → 来源消息与回复 → 历史摘要 → 最近消息。
 *
 * 这里只做纯函数组装，不碰数据库、不碰引擎：编排层把消息、摘要、游标读出来，
 * 把产物作为 prompt 交给执行器。预算与配额的数值集中在本文件顶部，
 * 避免散落的魔法数（#165 实施步骤 2）。
 *
 * 与 OpenBot `ChannelHistory.prepare` 对齐的规则：
 *  - 总预算固定，转录只占其中四分之一，且最新消息优先；
 *  - 摘要与转录互斥：被摘要覆盖的消息不再以原文出现；
 *  - 单条超长消息截断后给出可定位引用（messageId + offset）；
 *  - 成员自己的上一条回复不重复注入；
 *  - 频道事实未变化时不重发事实块；
 *  - 只注入已完成答案：调用方传入的只能是已落库的频道消息。
 */
import type { ChannelMessageSummary } from '@/shared/channels/team'

/** 上下文包总预算（字符）。对齐 OpenBot 的 120k。 */
export const CHANNEL_CONTEXT_BUDGET_CHARS = 120_000

/** 转录占上下文总预算的份额；其余留给事实、任务与摘要。 */
export const CHANNEL_CONTEXT_TRANSCRIPT_SHARE = 0.25

/** 转录预算（字符）：最新消息优先，超出即转入摘要。 */
export const CHANNEL_CONTEXT_TRANSCRIPT_BUDGET_CHARS = Math.floor(
  CHANNEL_CONTEXT_BUDGET_CHARS * CHANNEL_CONTEXT_TRANSCRIPT_SHARE,
)

/** 单条消息的注入上限；超出部分截断并给出引用。 */
export const CHANNEL_CONTEXT_MESSAGE_TRUNCATE_CHARS = 24_000

/** 单条摘要的注入上限（摘要本身也可能很长）。 */
export const CHANNEL_CONTEXT_SUMMARY_MAX_CHARS = 8_000

/**
 * 触发后台摘要的最小消息数：未覆盖区间太短时不值得跑一次模型。
 * 编排层按这个阈值决定是否生成摘要。
 */
export const CHANNEL_CONTEXT_SUMMARY_MIN_MESSAGES = 20

/** 单次摘要最多压缩的消息条数；超出时按 seq 前进分批覆盖。 */
export const CHANNEL_CONTEXT_SUMMARY_MAX_SOURCE_MESSAGES = 200

/** 读入上下文的最近消息窗口（编排层按此上限取候选消息）。 */
export const CHANNEL_CONTEXT_WINDOW_MESSAGES = 500

/** 来源消息引用里展示的原文上限（只用于定位与确认）。 */
export const CHANNEL_CONTEXT_SOURCE_QUOTE_MAX_CHARS = 2_000

/** 生成摘要时单条来源消息的截断上限：摘要只看要点，不需要全文。 */
export const CHANNEL_CONTEXT_SUMMARY_INPUT_MESSAGE_MAX_CHARS = 2_000

/** 频道事实：成员这一轮需要知道的频道稳定信息。 */
export interface ChannelContextFacts {
  id: string
  name: string
  purpose: string
  instructions: string
  coordinatorId: string | null
  members: ChannelContextFactsMember[]
}

export interface ChannelContextFactsMember {
  id: string
  name: string
  title: string
  role: 'human' | 'agent'
  archivedAt: string | null
}

/** 分配给当前成员的任务。 */
export interface ChannelContextTask {
  id: string
  title: string
  body: string
  assigneeId: string
  requestMessageId: string | null
}

/** 当前成员的最小投影。 */
export interface ChannelContextMemberRef {
  id: string
  name: string
}

/** 已落库的频道消息（只含已完成回合的产出）。 */
export type ChannelContextMessage = Pick<
  ChannelMessageSummary,
  'id' | 'seq' | 'authorId' | 'authorKind' | 'body' | 'replyToMessageId' | 'createdAt'
>

/** 版本化摘要：覆盖 (上一版 throughSeq, 本版 throughSeq] 的消息。 */
export interface ChannelContextSummary {
  sequence: number
  throughSeq: number
  sourceMessageIds: string[]
  summary: string
}

export interface BuildChannelContextInput {
  facts: ChannelContextFacts
  task: ChannelContextTask
  member: ChannelContextMemberRef
  /**
   * 成员的频道已读游标（seq）。0 表示没有读位（主进程不写 agent 的已读位），
   * 此时不标记「新消息」以免把所有消息都标成新的。
   */
  cursor: number
  /** 候选消息，按 seq 升序。调用方负责只取最近窗口。 */
  messages: ChannelContextMessage[]
  /** 已生成的摘要，按 sequence 升序。 */
  summaries: ChannelContextSummary[]
  /** 上一轮已注入的频道事实指纹；相同即不再展开事实块。 */
  lastFactsFingerprint?: string | null
}

/** 截断引用：按 messageId 与 offset 可回读原文。 */
export interface ChannelContextTruncation {
  messageId: string
  seq: number
  /** 截断起点（已注入字符数）；从此处向后才是被省略的内容。 */
  offset: number
  totalLength: number
}

/** 待摘要区间：转录之外的旧消息需要后台摘要。 */
export interface ChannelContextSummaryRange {
  fromSeq: number
  toSeq: number
}

export interface ChannelContextPackage {
  /** 直接作为 prompt 注入的结构化文本。 */
  text: string
  /** 频道事实指纹；编排层按成员记住，下一次据此判断是否重发事实块。 */
  factsFingerprint: string
  /** 以原文注入的消息 id（按 seq 升序）。 */
  includedMessageIds: string[]
  /** 被注入摘要覆盖、因而不给原文的消息 id。 */
  summarizedMessageIds: string[]
  /** 被截断的消息及其回读引用。 */
  truncated: ChannelContextTruncation[]
  /** 因预算不足未注入原文的消息 id。 */
  droppedMessageIds: string[]
  /** 需要后台补摘要的区间；null 表示无需摘要。 */
  summaryRange: ChannelContextSummaryRange | null
}

/** 频道事实指纹：稳定、短、可持久化。 */
export function channelFactsFingerprint(facts: ChannelContextFacts): string {
  const payload = JSON.stringify([
    facts.id,
    facts.name,
    facts.purpose,
    facts.instructions,
    facts.coordinatorId,
    facts.members.map((member) => [
      member.id,
      member.name,
      member.title,
      member.role,
      member.archivedAt,
    ]),
  ])
  return fnv1a(payload)
}

/** FNV-1a 32 位：只用于「是否变化」的比较，不做安全用途。 */
function fnv1a(input: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash.toString(16).padStart(8, '0')
}

function formatFactsBlock(facts: ChannelContextFacts): string {
  const lines = [
    '## 频道事实',
    `名称：${facts.name}`,
    `目的：${facts.purpose || '（未填写）'}`,
    `指令：${facts.instructions || '（未填写）'}`,
    '分工：',
  ]
  for (const member of facts.members) {
    const tags = [
      member.role === 'human' ? '人' : '',
      member.archivedAt ? '已归档' : '',
    ].filter(Boolean)
    const suffix = tags.length > 0 ? `［${tags.join(' · ')}］` : ''
    const title = member.title ? `— ${member.title}` : ''
    lines.push(`- ${member.id}（${member.name}）${title}${suffix}`)
  }
  return lines.join('\n')
}

function formatFactsPointer(fingerprint: string): string {
  return [
    '## 频道事实',
    `与上一轮一致（fingerprint ${fingerprint}），不重复展开。`,
  ].join('\n')
}

function formatTaskBlock(
  task: ChannelContextTask,
  member: ChannelContextMemberRef,
): string {
  return [
    '## 当前任务',
    `id：${task.id}`,
    `标题：${task.title}`,
    `指派给：${member.id}（${member.name}）`,
    '你只对本次任务负责；不要替其他成员下结论。',
    '内容：',
    task.body,
  ].join('\n')
}

function quote(text: string, limit: number): string {
  if (text.length <= limit) return text
  return `${text.slice(0, limit)}…`
}

/** 来源消息：请求消息定位 + 一层回复关系（供模型理解上下文来源）。 */
function formatSourceBlock(
  input: BuildChannelContextInput,
  byId: Map<string, ChannelContextMessage>,
): string | null {
  const sourceId = input.task.requestMessageId
  if (!sourceId) return null
  const source = byId.get(sourceId)
  if (!source) return null
  if (source.body.trim() === input.task.body.trim()) return null

  const lines = ['## 来源消息']
  lines.push(formatMessageHeader(source) + quote(source.body, CHANNEL_CONTEXT_SOURCE_QUOTE_MAX_CHARS))
  const replied = source.replyToMessageId ? byId.get(source.replyToMessageId) : undefined
  if (replied) {
    lines.push(
      `↳ 回复 ${formatMessageHeader(replied)}${quote(replied.body, CHANNEL_CONTEXT_SOURCE_QUOTE_MAX_CHARS)}`,
    )
  }
  return lines.join('\n')
}

function formatMessageHeader(message: ChannelContextMessage): string {
  return `[seq ${message.seq} | ${message.authorId}（${message.authorKind}）] `
}

/** 单条消息的注入文本；超长时附带可回读的截断引用。 */
function formatTranscriptMessage(
  message: ChannelContextMessage,
  options: { isNew: boolean },
): { text: string; truncation: ChannelContextTruncation | null } {
  const marker = options.isNew ? ' | 新' : ''
  const header = `[seq ${message.seq} | ${message.authorId}（${message.authorKind}）${marker}] `
  if (message.body.length <= CHANNEL_CONTEXT_MESSAGE_TRUNCATE_CHARS) {
    return { text: header + message.body, truncation: null }
  }

  const shown = message.body.slice(0, CHANNEL_CONTEXT_MESSAGE_TRUNCATE_CHARS)
  const truncation: ChannelContextTruncation = {
    messageId: message.id,
    seq: message.seq,
    offset: CHANNEL_CONTEXT_MESSAGE_TRUNCATE_CHARS,
    totalLength: message.body.length,
  }
  const note = [
    header + shown,
    `［截断］messageId=${message.id} offset=${truncation.offset} total=${truncation.totalLength}`,
    `读全文：按 messageId=${message.id}（seq=${message.seq}）读取该频道消息，从 offset=${truncation.offset} 之后继续。`,
  ].join('\n')
  return { text: note, truncation }
}

function formatSummaryBlock(summary: ChannelContextSummary): string {
  const body =
    summary.summary.length > CHANNEL_CONTEXT_SUMMARY_MAX_CHARS
      ? `${summary.summary.slice(0, CHANNEL_CONTEXT_SUMMARY_MAX_CHARS)}…`
      : summary.summary
  return [
    `摘要 v${summary.sequence}（覆盖 seq 至 ${summary.throughSeq}，${summary.sourceMessageIds.length} 条来源）：`,
    body,
  ].join('\n')
}

/**
 * 组装上下文包。
 *
 * 预算分配顺序：固定块（事实 + 任务 + 来源）→ 摘要（新优先）→ 转录（新优先）。
 * 转录只占 `CHANNEL_CONTEXT_TRANSCRIPT_BUDGET_CHARS`，因此长频道必然产生待摘要区间。
 */
export function buildChannelContextPackage(
  input: BuildChannelContextInput,
): ChannelContextPackage {
  const fingerprint = channelFactsFingerprint(input.facts)
  const factsBlock =
    input.lastFactsFingerprint && input.lastFactsFingerprint === fingerprint
      ? formatFactsPointer(fingerprint)
      : formatFactsBlock(input.facts)

  const sortedMessages = [...input.messages].sort((left, right) => left.seq - right.seq)
  const byId = new Map(sortedMessages.map((message) => [message.id, message]))
  const taskBlock = formatTaskBlock(input.task, input.member)
  const sourceBlock = formatSourceBlock(input, byId)

  const fixedBlocks = [
    `[频道上下文包] ${input.facts.name} · 成员 ${input.member.id}`,
    factsBlock,
    taskBlock,
    sourceBlock,
  ].filter((block): block is string => Boolean(block))
  const fixedChars = fixedBlocks.join('\n\n').length + 2

  // ── 摘要：新优先，占固定块与转录之外的空间 ─────────────────────────
  const summaryBudget = Math.max(
    0,
    CHANNEL_CONTEXT_BUDGET_CHARS - fixedChars - CHANNEL_CONTEXT_TRANSCRIPT_BUDGET_CHARS,
  )
  const includedSummaries: ChannelContextSummary[] = []
  let summaryChars = 0
  const summariesDesc = [...input.summaries].sort((left, right) => right.sequence - left.sequence)
  for (const summary of summariesDesc) {
    const block = formatSummaryBlock(summary)
    if (summaryChars + block.length + 2 > summaryBudget) continue
    includedSummaries.unshift(summary)
    summaryChars += block.length + 2
  }
  const coveredThrough = includedSummaries.reduce(
    (max, summary) => Math.max(max, summary.throughSeq),
    0,
  )
  const summarizedMessageIds = includedSummaries
    .flatMap((summary) => summary.sourceMessageIds)
    .filter((id) => byId.has(id))

  // ── 转录：排除摘要覆盖、排除成员自己的上一条回复 ───────────────────
  const ownLastReply = sortedMessages
    .filter((message) => message.authorId === input.member.id && message.authorKind === 'agent')
    .reduce<ChannelContextMessage | null>(
      (latest, message) => (!latest || message.seq > latest.seq ? message : latest),
      null,
    )

  const transcriptBudget = Math.min(
    CHANNEL_CONTEXT_TRANSCRIPT_BUDGET_CHARS,
    Math.max(0, CHANNEL_CONTEXT_BUDGET_CHARS - fixedChars),
  )
  const transcriptLines: string[] = []
  const included: ChannelContextMessage[] = []
  const truncated: ChannelContextTruncation[] = []
  const droppedMessageIds: string[] = []
  let transcriptChars = 0

  const candidates = sortedMessages
    .filter((message) => message.seq > coveredThrough)
    .filter((message) => !ownLastReply || message.id !== ownLastReply.id)

  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const message = candidates[index]
    const formatted = formatTranscriptMessage(message, {
      isNew: input.cursor > 0 && message.seq > input.cursor,
    })
    if (transcriptChars + formatted.text.length + 1 > transcriptBudget) {
      droppedMessageIds.push(message.id)
      continue
    }
    transcriptLines.unshift(formatted.text)
    transcriptChars += formatted.text.length + 1
    included.unshift(message)
    if (formatted.truncation) truncated.unshift(formatted.truncation)
  }

  // ── 拼装 ────────────────────────────────────────────────────────────
  const blocks = [...fixedBlocks]
  if (includedSummaries.length > 0) {
    blocks.push(['## 历史摘要', ...includedSummaries.map(formatSummaryBlock)].join('\n\n'))
  }
  if (included.length > 0 || droppedMessageIds.length > 0) {
    const transcript: string[] = ['## 最近消息（旧 → 新；最新优先注入）']
    if (droppedMessageIds.length > 0) {
      transcript.push(`（更早的 ${droppedMessageIds.length} 条消息超出预算，未注入；需要时用 team.channel.loadMessages 分页读）`)
    }
    transcript.push(...transcriptLines)
    blocks.push(transcript.join('\n'))
  }

  const text = blocks.join('\n\n')

  const oldestIncludedSeq =
    included.length > 0 ? included[0].seq : Number.POSITIVE_INFINITY
  const newestSeq = sortedMessages.length > 0
    ? sortedMessages[sortedMessages.length - 1].seq
    : 0
  const toSeq = (oldestIncludedSeq === Number.POSITIVE_INFINITY ? newestSeq : oldestIncludedSeq) - 1
  const fromSeq = coveredThrough + 1
  const summaryRange = toSeq >= fromSeq ? { fromSeq, toSeq } : null

  return {
    text,
    factsFingerprint: fingerprint,
    includedMessageIds: included.map((message) => message.id),
    summarizedMessageIds,
    truncated,
    droppedMessageIds,
    summaryRange,
  }
}
