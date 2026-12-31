import type { Session, Message, ImageAttachment, Attachment } from '@/types'
import { toRaw } from 'vue'
import { normalizeAbsolutePath } from '@/utils/normalizePath'
import { applyGenuiCardBudget, sanitizeGenuiSession } from '@/lib/genui/cardLifecycle'

// ============================================================
// Constants
// ============================================================

const STORAGE_KEY = 'chat_sessions_v2'
const PROJECTS_KEY = 'chat_projects_v2'
const DELETED_SESSIONS_KEY = 'chat_deleted_sessions_v1'
const ARCHIVED_WORKSPACES_KEY = 'chat_archived_workspaces_v1'
const STORAGE_VERSION = '2.1'

const STORAGE_QUOTA_LIMIT = 4 * 1024 * 1024
const STORAGE_WARNING_THRESHOLD = 0.8
/** Max serialized payload for chat_sessions key (UTF-16 ×2 in localStorage). */
const SESSION_PAYLOAD_LIMIT = Math.floor(STORAGE_QUOTA_LIMIT * 0.45)
const MESSAGE_CONTENT_PERSIST_LIMIT = 8_000
const TOOL_OUTPUT_PERSIST_LIMIT = 4_000
const REASONING_PERSIST_LIMIT = 2_000
const TIMELINE_CONTENT_PERSIST_LIMIT = 1_000

/**
 * 引擎会话（有 engineSessionId = 引擎侧存在 JSONL 转录）在 localStorage 里
 * 尾部保留完整消息的条数。
 *
 * 消息真相源是引擎转录，selectSession 时 hydrateSessionsFromJsonl 整体重建；
 * localStorage 里的全文只是冗余副本。全量深拷贝 + JSON.stringify + 压缩在
 * 渲染主线程上随已水合会话数线性增长（实测 4 个大会话 ≈ 0.5-0.9s/次），
 * 切会话 / 打字 / 滚轮期间触发时全应用冻结。尾部几条正文只用于转录缺失
 * （被删 / 解析失败）时的兜底显示。
 */
const TRANSCRIPT_BACKED_TAIL = 6
/**
 * 队友转录尾部正文的截断上限（比消息的 8KB 更紧）：转录尾部只承担
 * 「重开面板瞬间的显示连续性」，完整历史由 hydrate 从 JSONL 重建。
 * 实测未截断的尾部（tool 输出留在正文里，均 16KB/条）让 210 个会话的
 * 转录合计超 1MB，把 payload 顶过配额、降级阶梯每档重序列化。
 */
const TRANSCRIPT_TAIL_CONTENT_LIMIT = 2_000
/** 转录尾部每条消息保留的工具调用条数（每条输出再截到上面的上限）。 */
const TRANSCRIPT_TAIL_TOOL_CALLS = 3
/**
 * 每个会话保留转录尾部的队友数（按最后一条消息的时间取最近的）。
 * 尾部只承担重开面板瞬间的显示连续性，完整转录由 hydrate 从 JSONL 重建；
 * 按每个队友各留一份时，子代理多的会话一个就有 95 个「队友」、3MB 尾部，
 * 每次保存都要把它们全部序列化一遍来比较。
 */
const TRANSCRIPT_TAIL_TEAMMATES = 4

/**
 * 有转录真相源的会话：消息骨架与队友转录的落盘位置（每个会话一个 key）。
 *
 * 这部分数据按会话独立，而索引里全部会话的骨架 + 队友转录尾部合计可达 12M 字符，
 * 每次保存整体重写要阻塞渲染主线程 1.5s。分键后索引只剩会话级字段，保存时只写
 * 内容有变化的会话体。非引擎会话没有转录真相源，消息仍完整留在索引里。
 */
const SESSION_BODY_PREFIX = 'chat_session_body_v1:'

interface SessionBody {
  messages: Message[]
  teammateTranscripts?: Session['teammateTranscripts']
}

/** 已写出（或已确认在存储里）的会话体序列化结果：内容未变就不重写。 */
const storedSessionBodies = new Map<string, string>()

// ============================================================
// Types
// ============================================================

interface PersistTrimOptions {
  maxContent?: number
  maxToolOutput?: number
  maxReasoning?: number
  maxTimelineContent?: number
}

interface StorageStats {
  totalSize: number
  sessionCount: number
  oldestSessionDate: number
  compressionRatio: number
}

/**
 * 落盘链路里图片附件的动态形状：运行时 ImageAttachment 之外，
 * 还允许上一轮落盘往返带回的旁挂字段 contentUrl（剥离 base64 时有意保留）。
 */
type ImageAttachmentLike = ImageAttachment & { contentUrl?: string }

/**
 * 消息附件在落盘链路里的动态形状：运行时 Attachment/ImageAttachment 之外，
 * 还允许历史 JSONL 数据带回的 id/type/mimeType/contentUrl 旁挂字段。
 */
type PersistableAttachment = (Attachment | ImageAttachment) & {
  id?: string
  type?: string
  mimeType?: string
  contentUrl?: string
}

// ============================================================
// Logger (injectable)
// ============================================================

export interface PersistenceLogger {
  debug: (scope: string, message: string, data?: unknown) => void
  info: (scope: string, message: string, data?: unknown) => void
  warn: (scope: string, message: string, data?: unknown) => void
  error: (scope: string, message: string, data?: unknown) => void
}

const defaultLogger: PersistenceLogger = {
  debug: (scope, message, data?) => console.debug(`[${scope}] ${message}`, data ?? ''),
  info: (scope, message, data?) => console.log(`[${scope}] ${message}`, data ?? ''),
  warn: (scope, message, data?) => console.warn(`[${scope}] ${message}`, data ?? ''),
  error: (scope, message, data?) => console.error(`[${scope}] ${message}`, data ?? ''),
}

let _logger: PersistenceLogger = defaultLogger

/** Replace the logger used by session persistence (e.g. with the renderer logger that forwards to main). */
export function setPersistenceLogger(logger: PersistenceLogger) {
  _logger = logger
}

// ============================================================
// Storage maintenance logging (with cooldown)
// ============================================================

let _storageMaintenanceLoggedAt = 0
const STORAGE_LOG_COOLDOWN_MS = 120_000

function logStorageMaintenance(message: string, data?: unknown) {
  const now = Date.now()
  if (now - _storageMaintenanceLoggedAt < STORAGE_LOG_COOLDOWN_MS) return
  _storageMaintenanceLoggedAt = now
  _logger.debug('ChatStore', message, data)
}

// ============================================================
// Utility functions
// ============================================================

export function estimateUtf16Bytes(text: string): number {
  return text.length * 2
}

export function compressData(data: string): string {
  try {
    const compressed = data.replace(/([^\x00-\x7F]+|\\u[0-9a-fA-F]{4})+/g, (match) => {
      return '\x00' + match.length.toString(36) + '\x01' + match
    })
    return compressed.length < data.length ? 'C:' + compressed : 'R:' + data
  } catch {
    return 'R:' + data
  }
}

export function decompressData(data: string): string {
  if (data.startsWith('R:')) return data.slice(2)
  if (data.startsWith('C:')) {
    try {
      return data.slice(2).replace(/\x00\w+\x01/g, '')
    } catch {
      return data.slice(2)
    }
  }
  return data
}

// ============================================================
// Payload trimming / stripping
// ============================================================

export function stripPersistedPayload(
  sessions: Session[],
  options: PersistTrimOptions = {},
): Session[] {
  const maxContent = options.maxContent ?? MESSAGE_CONTENT_PERSIST_LIMIT
  const maxToolOutput = options.maxToolOutput ?? TOOL_OUTPUT_PERSIST_LIMIT
  const maxReasoning = options.maxReasoning ?? REASONING_PERSIST_LIMIT
  const maxTimelineContent = options.maxTimelineContent ?? TIMELINE_CONTENT_PERSIST_LIMIT

  const truncateText = (text: string, limit: number, suffix: string) =>
    text.length > limit ? text.slice(0, limit) + suffix : text

  return sessions.map(session => ({
    ...session,
    messages: session.messages.map(msg => {
      const next: Message = { ...msg }

      if (next.content && next.content.length > maxContent) {
        next.content = truncateText(next.content, maxContent, '\n\n[Truncated for storage]')
      }

      if (next.reasoning?.content && next.reasoning.content.length > maxReasoning) {
        next.reasoning = {
          ...next.reasoning,
          content: truncateText(next.reasoning.content, maxReasoning, '…'),
        }
      }

      if (next.toolCalls?.length) {
        next.toolCalls = next.toolCalls.map((toolCall) => ({
          ...toolCall,
          output:
            toolCall.output && toolCall.output.length > maxToolOutput
              ? truncateText(toolCall.output, maxToolOutput, '\n[Truncated for storage]')
              : toolCall.output,
        }))
      }

      if (next.toolResults?.length) {
        next.toolResults = next.toolResults.map((toolResult) => ({
          ...toolResult,
          output:
            toolResult.output.length > maxToolOutput
              ? truncateText(toolResult.output, maxToolOutput, '\n[Truncated for storage]')
              : toolResult.output,
        }))
      }

      if (next.timelineEvents?.length) {
        next.timelineEvents = next.timelineEvents.map((event) => ({
          ...event,
          content:
            event.content && event.content.length > maxTimelineContent
              ? truncateText(event.content, maxTimelineContent, '…')
              : event.content,
        }))
      }

      return next
    }),
  }))
}

function isTranscriptBacked(session: Session): boolean {
  return session.transcriptBacked === true || !!session.engineSessionId
}

/**
 * 保留全部会话索引，只清空消息体。
 *
 * localStorage 是左栏会话索引的唯一来源；超配额时删整条会话会让用户
 * 永久丢失会话身份（pi 尤其明显：它的历史只认 SpaceCode sessionId）。
 * 消息可以从引擎 JSONL 重新水合，索引丢了就找不回来。
 *
 * 已打标（transcriptBacked）的会话只清尾部正文、保留骨架记录：骨架里的
 * 前端 metadata（用时/用量/卡片状态）是 JSONL 重建不了的，hydrate 的位置
 * 合并靠它恢复，清零就永久丢失。
 */
export function clearSessionMessages(sessions: Session[]): Session[] {
  return sessions.map(session => {
    if (session.messages.length === 0) return session
    if (isTranscriptBacked(session)) {
      return { ...session, messages: session.messages.map(msg => slimPersistedMessage(msg)) }
    }
    return { ...session, messages: [] }
  })
}

/** 只保留最近 keepCount 条会话的消息，其余会话保留索引（已打标的保留骨架）。 */
export function keepRecentSessionMessages(sessions: Session[], keepCount: number): Session[] {
  const recentIds = new Set(
    [...sessions]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(0, keepCount))
      .map(session => session.id),
  )
  return sessions.map(session => {
    if (recentIds.has(session.id) || session.messages.length === 0) return session
    if (isTranscriptBacked(session)) {
      // prepare 阶段已瘦身，这里保持骨架（slim 记录 + 尾部）不动即可
      return session
    }
    return { ...session, messages: [] }
  })
}

export function cleanupOldSessions(
  sessions: Session[],
  keepCount: number = 50,
  log = true,
): Session[] {
  if (sessions.length <= keepCount) return sessions
  const sorted = [...sessions].sort((a, b) => b.updatedAt - a.updatedAt)
  const kept = sorted.slice(0, keepCount)
  if (log) {
    logStorageMaintenance(`Dropped ${sessions.length - keepCount} old sessions`, {
      kept: keepCount,
    })
  }
  return kept
}

export function truncateLongMessages(sessions: Session[], maxLength: number = 10000): Session[] {
  return sessions.map(session => ({
    ...session,
    messages: session.messages.map(msg => {
      if (msg.content && msg.content.length > maxLength) {
        return {
          ...msg,
          content: msg.content.slice(0, maxLength) + '\n\n[Content truncated due to length]',
          truncated: true,
          originalLength: msg.content.length
        }
      }
      return msg
    })
  }))
}

// 持久化前剥离图片附件中的超大 base64 字段（data / previewUrl）。
// 这些 dataURL 通常是几 MB 的字符串；流式回调里每条 chunk 都触发保存时，
// 重复序列化它们会导致 localStorage 配额溢出 → 触发清理 → 渲染进程卡死 → 黑屏。
// engine 已经在发送时通过 IPC 收到原始字节，无需再持久化到前端存储。
export function stripMessageAttachmentData(msg: Message): Message {
  const hasImages = !!msg.imageAttachments?.length
  const hasAttImages = Array.isArray(msg.attachments) && msg.attachments.some((a: PersistableAttachment) => a?.type === 'image')
  if (!hasImages && !hasAttImages) return msg
  const next: Message = { ...msg }
  if (hasImages) {
    next.imageAttachments = msg.imageAttachments!.map((img: ImageAttachmentLike) => ({
      id: img.id,
      name: img.name,
      type: img.type,
      mimeType: img.mimeType,
      contentUrl: img.contentUrl,
      // 丢弃 data / previewUrl（base64），重新加载时显示占位
    })) as unknown as ImageAttachment[] // type-assertion: 剥离 base64 后的形状与运行时 ImageAttachment 有意不同（无 previewUrl/data，带 contentUrl），重载侧按占位渲染
  }
  if (hasAttImages) {
    next.attachments = (msg.attachments as PersistableAttachment[]).map(att =>
      att?.type === 'image'
        ? { id: att.id, name: att.name, type: att.type, mimeType: att.mimeType, contentUrl: att.contentUrl }
        : att
    ) as Message['attachments'] // type-assertion: 落盘附件是剥离后的动态形状，与运行时 Attachment/ImageAttachment 有意不同
  }
  return next
}

export function stripLargeAttachmentData(sessions: Session[]): Session[] {
  return sessions.map(session => ({
    ...session,
    messages: session.messages.map(stripMessageAttachmentData),
  }))
}

// ============================================================
// Storage payload building
// ============================================================

export function buildStoragePayload(sessions: Session[]): { payload: string; compressed: boolean } {
  return buildCachedStoragePayload(sessions)
}

// ============================================================
// 会话级序列化（增量 stringify）
// ------------------------------------------------------------
// saveSessionsToStorage 旧实现是 JSON.stringify(整个数组)：一次性构造
// 226 会话 / 上 MB 的大字符串，再由 compressData 在其上跑正则替换，
// 两份大字符串同时驻留。改为按会话分片 stringify 后 join，峰值内存减半，
// 与数组级 stringify 逐字节等价（无缩进时数组序列化的分隔符就是 ',',
// Session 内无 null/undefined 顶层值的差异）。
//
// compressData 的替换规则会把原匹配原样保留再前置长度标记，产物恒比原文长，
// 永远走 'R:' 分支 —— 此前每次保存都在整串 payload 上跑一遍大正则并再拷一份
// 字符串，纯属白耗主线程；这里直接落原文（读取侧对无标记 JSON 本就兼容）。
// ============================================================

function buildCachedStoragePayload(sessions: Session[]): { payload: string; compressed: boolean } {
  const parts: string[] = new Array(sessions.length)
  for (let i = 0; i < sessions.length; i++) parts[i] = JSON.stringify(sessions[i])
  return { payload: '[' + parts.join(',') + ']', compressed: false }
}

/**
 * 单次遍历完成：剥离大附件 + 截断 payload。
 *
 * 原实现先调用 stripLargeAttachmentData 再调用 stripPersistedPayload，
 * 两次 .map() 各自创建完整的 sessions 深拷贝。长时间运行的任务中
 * sessions 可能包含数十 MB 的工具输出，两份深拷贝 + JSON.stringify
 * + compressData 同时驻留内存，峰值达 4× 原始数据大小，直接触发
 * V8 "Oilpan: Large allocation" OOM。
 *
 * 合并为单次遍历后，截断在拷贝时同步完成，拷贝产物从一开始就是小对象，
 * 峰值内存从 ~4× 降至 ~2×（原始 + 拷贝）。
 */
/**
 * 引擎会话在 localStorage 里保留完整消息的条件：
 * 尾部 TRANSCRIPT_BACKED_TAIL 条（转录缺失时的兜底显示），以及带卡片提交
 * 状态的用户消息（hydrate 的折叠标记恢复按正文匹配，见
 * hydrateSessionsFromJsonl 的 submissionMetaByContent）。
 */
function keepFullPersistedMessage(msg: Message, index: number, msgCount: number): boolean {
  if (index >= msgCount - TRANSCRIPT_BACKED_TAIL) return true
  return msg.role === 'user' && !!msg.metadata?.genUiSubmission
}

/**
 * 瘦身后的落盘消息：只保留 id/role/timestamp/metadata。
 * role + 位置序列供 hydrate 的前端 metadata 按位置合并使用；metadata 是
 * JSONL 重建不了的部分。genUiCards 与既有路径一样拷贝成副本，
 * 卡片预算驱逐不得改写 store 里的活记录。
 */
function slimPersistedMessage(msg: Message): Message {
  const slim: Message = {
    id: msg.id,
    role: msg.role,
    content: '',
    timestamp: msg.timestamp,
  }
  if (msg.metadata) {
    const cards = msg.metadata.genUiCards
    slim.metadata = cards?.length
      ? { ...msg.metadata, genUiCards: cards.map(card => ({ ...card })) }
      : { ...msg.metadata }
  }
  return slim
}

/** 队友转录瘦身：与消息同一口径 —— 尾部保留正文与工具输出（截断到转录专属上限），其余只留 role+timestamp+metadata。 */
function slimTeammateTranscripts(transcripts: NonNullable<Session['teammateTranscripts']>): Session['teammateTranscripts'] {
  const out: NonNullable<Session['teammateTranscripts']> = {}
  const tailLimits: PersistLimits = {
    maxContent: TRANSCRIPT_TAIL_CONTENT_LIMIT,
    maxToolOutput: TRANSCRIPT_TAIL_CONTENT_LIMIT,
    maxReasoning: TRANSCRIPT_TAIL_CONTENT_LIMIT,
    maxTimelineContent: 400,
  }
  const entries = Object.entries(transcripts)
  const tailedTeammateIds = new Set(
    entries
      .map(([teammateId, messages]) => ({
        teammateId,
        lastAt: messages?.length ? messages[messages.length - 1].timestamp || 0 : 0,
      }))
      .sort((a, b) => b.lastAt - a.lastAt)
      .slice(0, TRANSCRIPT_TAIL_TEAMMATES)
      .map(entry => entry.teammateId),
  )
  for (const [teammateId, messages] of entries) {
    if (!messages?.length) continue
    const count = messages.length
    out[teammateId] = messages.map((msg, index) => {
      if (index < count - TRANSCRIPT_BACKED_TAIL || !tailedTeammateIds.has(teammateId)) return slimPersistedMessage(msg)
      const tail = truncatePersistedMessage(msg, tailLimits)
      // 工具调用条数封顶：单条 agent 消息可携带几十个调用，每条输出即使截到
      // 2KB，20 条仍是 40KB —— 尾部只要「最近在干什么」的连续性。
      if (tail.toolCalls?.length && tail.toolCalls.length > TRANSCRIPT_TAIL_TOOL_CALLS) {
        tail.toolCalls = tail.toolCalls.slice(-TRANSCRIPT_TAIL_TOOL_CALLS)
      }
      return tail
    })
  }
  return out
}

interface PersistLimits {
  maxContent: number
  maxToolOutput: number
  maxReasoning: number
  maxTimelineContent: number
}

/**
 * 落盘消息的截断管线（剥离附件 base64 + 正文/推理/工具输出/时间线截断 +
 * 卡片记录副本化）。消息主路径与队友转录尾部共用。
 */
function truncatePersistedMessage(msg: Message, limits: PersistLimits): Message {
  const truncateText = (text: string, limit: number, suffix: string) =>
    text.length > limit ? text.slice(0, limit) + suffix : text

  // ── 剥离大附件 base64（与 stripLargeAttachmentData 同一实现）──
  // 展开拷贝保护落盘动作不牵连 store 里的活消息
  const next: Message = { ...stripMessageAttachmentData(msg) }

  if (next.content && next.content.length > limits.maxContent) {
    next.content = truncateText(next.content, limits.maxContent, '\n\n[Truncated for storage]')
  }
  if (next.reasoning?.content && next.reasoning.content.length > limits.maxReasoning) {
    next.reasoning = { ...next.reasoning, content: truncateText(next.reasoning.content, limits.maxReasoning, '…') }
  }
  if (next.toolCalls?.length) {
    next.toolCalls = next.toolCalls.map((toolCall) => ({
      ...toolCall,
      output: toolCall.output && toolCall.output.length > limits.maxToolOutput
        ? truncateText(toolCall.output, limits.maxToolOutput, '\n[Truncated for storage]')
        : toolCall.output,
    }))
  }
  if (next.toolResults?.length) {
    next.toolResults = next.toolResults.map((toolResult) => ({
      ...toolResult,
      output: toolResult.output.length > limits.maxToolOutput
        ? truncateText(toolResult.output, limits.maxToolOutput, '\n[Truncated for storage]')
        : toolResult.output,
    }))
  }
  if (next.timelineEvents?.length) {
    next.timelineEvents = next.timelineEvents.map((event) => ({
      ...event,
      content: event.content && event.content.length > limits.maxTimelineContent
        ? truncateText(event.content, limits.maxTimelineContent, '…')
        : event.content,
    }))
  }

  // 卡片驱逐会改写记录本身，落盘用副本：store 里那份事实不受写入动作牵连。
  const cards = msg.metadata?.genUiCards
  if (cards?.length) {
    next.metadata = { ...next.metadata, genUiCards: cards.map(card => ({ ...card })) }
  }

  return next
}

export function prepareSessionsForStorage(
  sessions: Session[],
  aggressive = false,
): Session[] {
  const limits: PersistLimits = {
    maxContent: aggressive ? 3_000 : MESSAGE_CONTENT_PERSIST_LIMIT,
    maxToolOutput: aggressive ? 1_500 : TOOL_OUTPUT_PERSIST_LIMIT,
    maxReasoning: aggressive ? 800 : REASONING_PERSIST_LIMIT,
    maxTimelineContent: aggressive ? 400 : TIMELINE_CONTENT_PERSIST_LIMIT,
  }

  // 侧边任务会话只在当前应用生命周期内存在，任何情况下都不写入存储
  // DM 会话的消息真相在 SQLite（PA-09）：localStorage 只保留会话索引
  // （标题/目录/模型快照），历史由 teamDm 的分页水合按需读回。
  const persistable = sessions
    .filter(s => !s.ephemeral)
    .map(s => (s.sessionType === 'teammateDm' && s.messages.length > 0
      ? { ...s, messages: [] as Message[] }
      : s))

  const prepared = persistable.map(session => {
    // 引擎会话的转录瘦身：消息体由引擎 JSONL 重建，localStorage 只需持久化
    // JSONL 重建不了的部分 —— 前端特有 metadata（用时/用量/产物/卡片提交状态，
    // hydrate 按助手位置合并回重建消息）与尾部几条正文。非引擎会话没有转录
    // 真相源，保持原有全量持久化。
    // 打标来源：boot 对账（recoverSessionsFromHistory，老会话可能没有
    // engineSessionId 但转录存在、hydrate 按会话 id 即可恢复）、hydrate 成功、
    // 引擎建会话（engineSessionId）。
    const transcriptBacked = isTranscriptBacked(session)
    const msgCount = session.messages.length
    return {
      ...session,
      messages: session.messages.map((msg, index) => {
        if (transcriptBacked && !keepFullPersistedMessage(msg, index, msgCount)) {
          return slimPersistedMessage(msg)
        }
        return truncatePersistedMessage(msg, limits)
      }),
      // 队友转录与消息同一口径：引擎会话的队友转录由 hydrate 从 JSONL 重建
      // （hydrateSessionsFromJsonl 的 teammate-message 重建段），瘦身只留尾部
      // 与 metadata。不处理的话，团队/Super Agent 会话的转录会独自把 payload
      // 顶过配额（实测单个 0.7-1MB）。
      ...(transcriptBacked && session.teammateTranscripts
        ? { teammateTranscripts: slimTeammateTranscripts(session.teammateTranscripts) }
        : {}),
    }
  })

  // 卡片配额在写出去之前收口：超预算的会话仍然保存成功，只是最旧的卡退成可见占位。
  for (const preparedSession of prepared) applyGenuiCardBudget(preparedSession)

  if (aggressive) {
    // 不在这里删会话：索引必须完整保留，超配额由 saveSessionsToStorage
    // 继续降级为「只保留最近几条消息」→「全部只留索引」。
    return truncateLongMessages(prepared, 3_000)
  }
  return prepared
}

// ============================================================
// Storage usage
// ============================================================

export function getStorageUsage(): number {
  let total = 0
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (key) {
      total += localStorage.getItem(key)?.length || 0
    }
  }
  return total * 2
}

export function checkStorageSpace(): { ok: boolean; usage: number; warning: boolean } {
  const usage = getStorageUsage()
  return {
    ok: usage < STORAGE_QUOTA_LIMIT,
    usage,
    warning: usage > STORAGE_QUOTA_LIMIT * STORAGE_WARNING_THRESHOLD
  }
}

// ============================================================
// Load / Save sessions
// ============================================================

export function loadSessionsFromStorage(): Session[] {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved) {
      const data = saved.startsWith('C:') || saved.startsWith('R:')
        ? decompressData(saved)
        : saved
      // localStorage 里的历史数据形状以 Session 为准，但字段可能有缺省/漂移，读取侧逐项兜底
      const sessions = JSON.parse(data) as Session[]
      if (!Array.isArray(sessions)) return []
      const loaded = (sessions || []).map((s) => ({
        ...s,
        processStatus: s.processStatus || 'none',
        isTabOpen: s.isTabOpen ?? false,
        lastActivityAt: s.lastActivityAt || s.updatedAt || s.createdAt,
        expandedView: s.expandedView || 'none',
        viewingAgentTaskId: s.viewingAgentTaskId,
        teammateTranscripts: s.teammateTranscripts || {},
        teamContext: s.teamContext,
        // 历史 work 会话没有 agent 字段，但 assistantId 就是当时下发给引擎的 agent 名；
        // 不回填会让升级后的徽章与重启启动参数都丢掉这个选择 (#57)。
        agent: s.agent || s.assistantId || undefined,
        // 修正历史坏路径（如 `D:\\AI\SpaceCode`），避免重复项目组与打开文件夹失败
        ...(typeof s.workingDirectory === 'string' && s.workingDirectory
          ? { workingDirectory: normalizeAbsolutePath(s.workingDirectory) }
          : {}),
      })) as Session[]
      for (const session of loaded) attachSessionBody(session)
      // 卡片 metadata 是前端特有字段，坏形状不能让会话打不开：读侧兜底收敛成可用记录。
      // 丢了多少要留一行 —— 否则「卡片怎么不见了」只能靠猜。
      for (const session of loaded) {
        const dropped = sanitizeGenuiSession(session)
        const total = dropped.droppedCards + dropped.droppedFallbacks + dropped.droppedSubmissions
        if (total > 0) {
          console.warn(`[ChatStore] session ${session.id} dropped ${total} malformed genui metadata entries`)
        }
        // 预算在读取这一侧也收一次口：升级前存下的超量卡片若只在写出时驱逐，就会有一轮
        // 「界面上还画得出来、下一次保存才被丢」——正是票 05 第 7 条要避免的分裂状态。
        const { evicted } = applyGenuiCardBudget(session)
        if (evicted.length > 0) {
          console.warn(`[ChatStore] session ${session.id} evicted ${evicted.length} card payloads over the session card budget`)
        }
      }
      return loaded
    }
  } catch (e) {
    console.error('[ChatStore] Failed to load sessions from storage:', e)
  }
  return []
}

/**
 * 把有转录真相源的会话的消息骨架与队友转录写到各自的 key，并把它们从索引条目上摘掉。
 * 单个会话体写失败（配额）不影响其余会话与索引：保留存储里的上一版，下次保存重试。
 */
function writeSessionBodies(sessions: Session[]): void {
  const savedIds = new Set<string>()
  for (const session of sessions) {
    if (!isTranscriptBacked(session)) continue
    savedIds.add(session.id)
    const body: SessionBody = { messages: session.messages }
    // 读回时会把缺失的队友转录补成 {}，空对象不写，否则每次保存都会被当成内容变化
    if (session.teammateTranscripts && Object.keys(session.teammateTranscripts).length > 0) {
      body.teammateTranscripts = session.teammateTranscripts
    }
    const json = JSON.stringify(body)
    const key = SESSION_BODY_PREFIX + session.id
    // 索引条目不带会话体：无论下面的会话体是否需要重写都摘掉
    session.messages = []
    delete session.teammateTranscripts
    if (storedSessionBodies.get(session.id) === json) continue
    try {
      // 本次进程首次保存该会话：上一轮运行已写出同样内容时不必重写。
      if (!storedSessionBodies.has(session.id) && localStorage.getItem(key) === json) {
        storedSessionBodies.set(session.id, json)
      } else {
        localStorage.setItem(key, json)
        storedSessionBodies.set(session.id, json)
      }
    } catch (e) {
      _logger.warn('ChatStore', `Failed to save session body | id=${session.id}`, e)
    }
  }
  // 不再保存的会话（已删除 / 已失去转录真相源）留下的会话体一并清掉
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (!key?.startsWith(SESSION_BODY_PREFIX)) continue
    const id = key.slice(SESSION_BODY_PREFIX.length)
    if (savedIds.has(id)) continue
    localStorage.removeItem(key)
    storedSessionBodies.delete(id)
    i--
  }
}

/** 索引条目不带会话体时，从该会话的 key 读回骨架与队友转录。 */
function attachSessionBody(session: Session): void {
  if (!isTranscriptBacked(session) || session.messages.length > 0) return
  const raw = localStorage.getItem(SESSION_BODY_PREFIX + session.id)
  if (!raw) return
  try {
    const body = JSON.parse(raw) as Partial<SessionBody>
    if (Array.isArray(body.messages)) session.messages = body.messages
    if (body.teammateTranscripts) session.teammateTranscripts = body.teammateTranscripts
  } catch (e) {
    _logger.warn('ChatStore', `Failed to read session body | id=${session.id}`, e)
  }
}

export function saveSessionsToStorage(sessions: Session[]): boolean {
  try {
    // 经响应式代理逐层读取会话数据是落盘最重的一步（实测 383 个会话每次 700ms+）；
    // 读取普通对象，产出内容相同。
    let prepared = prepareSessionsForStorage(sessions.map(toRaw))
    writeSessionBodies(prepared)
    let { payload, compressed } = buildCachedStoragePayload(prepared)

    if (estimateUtf16Bytes(payload) > SESSION_PAYLOAD_LIMIT) {
      logStorageMaintenance('Session payload over limit, applying aggressive trim')
      prepared = prepareSessionsForStorage(sessions, true)
      ;({ payload, compressed } = buildCachedStoragePayload(prepared))
    }

    if (estimateUtf16Bytes(payload) > SESSION_PAYLOAD_LIMIT) {
      logStorageMaintenance('Session payload still large after trim, keeping only recent messages')
      prepared = keepRecentSessionMessages(prepared, 3)
      ;({ payload, compressed } = buildCachedStoragePayload(prepared))
    }

    if (estimateUtf16Bytes(payload) > SESSION_PAYLOAD_LIMIT) {
      logStorageMaintenance('Session payload over limit, keeping index only')
      prepared = clearSessionMessages(prepared)
      ;({ payload, compressed } = buildCachedStoragePayload(prepared))
    }

    localStorage.setItem(STORAGE_KEY, payload)
    localStorage.setItem(
      `${STORAGE_KEY}_meta`,
      JSON.stringify({
        version: STORAGE_VERSION,
        savedAt: Date.now(),
        count: prepared.length,
        compressed,
      }),
    )
    return true
  } catch (e) {
    _logger.error('ChatStore', 'Failed to save sessions to storage', e)
    try {
      // 兜底同样只裁消息，不删会话条目。
      const emergencySessions = clearSessionMessages(sessions.filter(s => !s.ephemeral))
      const payload = JSON.stringify(emergencySessions)
      localStorage.setItem(STORAGE_KEY, payload)
      localStorage.setItem(
        `${STORAGE_KEY}_meta`,
        JSON.stringify({
          version: STORAGE_VERSION,
          savedAt: Date.now(),
          count: emergencySessions.length,
          compressed: false,
          emergency: true,
        }),
      )
      return true
    } catch (e2) {
      _logger.error('ChatStore', 'Emergency save also failed', e2)
      return false
    }
  }
}

// ============================================================
// Load / Save projects
// ============================================================

/**
 * 已删除会话的墓碑。
 *
 * 历史恢复会从引擎 JSONL 重建 localStorage 里缺失的条目；没有墓碑时，
 * 用户刚删掉的会话会在下一次启动原样回来。最多保留最近 200 条，避免
 * 长年使用后无限增长。
 */
export function loadDeletedSessionIds(): string[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(DELETED_SESSIONS_KEY) || '[]')
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

export function saveDeletedSessionIds(ids: string[]): void {
  try {
    localStorage.setItem(DELETED_SESSIONS_KEY, JSON.stringify(ids.slice(-200)))
  } catch (e) {
    console.error('[ChatStore] Failed to save deleted session ids:', e)
  }
}

export function loadProjectsFromStorage(): string[] {
  try {
    const saved = localStorage.getItem(PROJECTS_KEY)
    if (saved) {
      const list = JSON.parse(saved)
      if (!Array.isArray(list)) return []
      // 归一化 + 去重：历史数据里可能混入重复反斜杠的坏路径
      const seen = new Set<string>()
      const result: string[] = []
      for (const p of list) {
        if (typeof p !== 'string' || !p) continue
        const normalized = normalizeAbsolutePath(p)
        const key = normalized.toLowerCase()
        if (seen.has(key)) continue
        seen.add(key)
        result.push(normalized)
      }
      return result
    }
  } catch (e) {
    console.error('[ChatStore] Failed to load projects from storage:', e)
  }
  return []
}

export function saveProjectsToStorage(projects: string[]): boolean {
  try {
    localStorage.setItem(PROJECTS_KEY, JSON.stringify(projects))
    return true
  } catch (e) {
    console.error('[ChatStore] Failed to save projects to storage:', e)
    return false
  }
}

export function loadArchivedWorkspacesFromStorage(): Record<string, number> {
  try {
    const saved = localStorage.getItem(ARCHIVED_WORKSPACES_KEY)
    if (!saved) return {}
    const parsed = JSON.parse(saved)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const seen = new Set<string>()
    const result: Record<string, number> = {}
    for (const [path, at] of Object.entries(parsed)) {
      if (!path || typeof at !== 'number' || !Number.isFinite(at)) continue
      const normalized = normalizeAbsolutePath(path)
      const key = normalized.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      result[normalized] = at
    }
    return result
  } catch (e) {
    console.error('[ChatStore] Failed to load archived workspaces from storage:', e)
    return {}
  }
}

export function saveArchivedWorkspacesToStorage(workspaces: Record<string, number>): boolean {
  try {
    localStorage.setItem(ARCHIVED_WORKSPACES_KEY, JSON.stringify(workspaces))
    return true
  } catch (e) {
    console.error('[ChatStore] Failed to save archived workspaces to storage:', e)
    return false
  }
}

// ============================================================
// Storage stats
// ============================================================

export function getStorageStats(): StorageStats {
  const sessions = loadSessionsFromStorage()
  const usage = getStorageUsage()
  const metaStr = localStorage.getItem(`${STORAGE_KEY}_meta`)
  const meta = metaStr ? JSON.parse(metaStr) : null
  return {
    totalSize: usage,
    sessionCount: sessions.length,
    oldestSessionDate: sessions.length > 0
      ? Math.min(...sessions.map(s => s.createdAt))
      : Date.now(),
    compressionRatio: meta?.compressed ? 0.7 : 1.0
  }
}

// ============================================================
// Re-exported constants
// ============================================================

export {
  STORAGE_KEY,
  PROJECTS_KEY,
  DELETED_SESSIONS_KEY,
  STORAGE_VERSION,
  STORAGE_QUOTA_LIMIT,
  SESSION_PAYLOAD_LIMIT,
}
