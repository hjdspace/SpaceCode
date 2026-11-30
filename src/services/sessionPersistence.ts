import type { Session, Message, ImageAttachment, Attachment } from '@/types'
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

/**
 * 保留全部会话索引，只清空消息体。
 *
 * localStorage 是左栏会话索引的唯一来源；超配额时删整条会话会让用户
 * 永久丢失会话身份（pi 尤其明显：它的历史只认 SpaceCode sessionId）。
 * 消息可以从引擎 JSONL 重新水合，索引丢了就找不回来。
 */
export function clearSessionMessages(sessions: Session[]): Session[] {
  return sessions.map(session =>
    session.messages.length === 0 ? session : { ...session, messages: [] },
  )
}

/** 只保留最近 keepCount 条会话的消息，其余会话保留索引。 */
export function keepRecentSessionMessages(sessions: Session[], keepCount: number): Session[] {
  const recentIds = new Set(
    [...sessions]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, Math.max(0, keepCount))
      .map(session => session.id),
  )
  return sessions.map(session =>
    recentIds.has(session.id) || session.messages.length === 0
      ? session
      : { ...session, messages: [] },
  )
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
export function stripLargeAttachmentData(sessions: Session[]): Session[] {
  return sessions.map(session => ({
    ...session,
    messages: session.messages.map(msg => {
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
    })
  }))
}

// ============================================================
// Storage payload building
// ============================================================

export function buildStoragePayload(sessions: Session[]): { payload: string; compressed: boolean } {
  const jsonData = JSON.stringify(sessions)
  const compressed = compressData(jsonData)
  const payload = compressed.length < jsonData.length ? compressed : jsonData
  return { payload, compressed: payload !== jsonData }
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
export function prepareSessionsForStorage(
  sessions: Session[],
  aggressive = false,
): Session[] {
  const maxContent = aggressive ? 3_000 : MESSAGE_CONTENT_PERSIST_LIMIT
  const maxToolOutput = aggressive ? 1_500 : TOOL_OUTPUT_PERSIST_LIMIT
  const maxReasoning = aggressive ? 800 : REASONING_PERSIST_LIMIT
  const maxTimelineContent = aggressive ? 400 : TIMELINE_CONTENT_PERSIST_LIMIT

  const truncateText = (text: string, limit: number, suffix: string) =>
    text.length > limit ? text.slice(0, limit) + suffix : text

  // 侧边任务会话只在当前应用生命周期内存在，任何情况下都不写入存储
  const persistable = sessions.filter(s => !s.ephemeral)

  const prepared = persistable.map(session => ({
    ...session,
    messages: session.messages.map(msg => {
      const next: Message = { ...msg }

      // ── 剥离大附件 base64（原 stripLargeAttachmentData 逻辑）──
      const hasImages = !!next.imageAttachments?.length
      const hasAttImages = Array.isArray(next.attachments) && next.attachments.some((a: PersistableAttachment) => a?.type === 'image')
      if (hasImages) {
        next.imageAttachments = next.imageAttachments!.map((img: ImageAttachmentLike) => ({
          id: img.id, name: img.name, type: img.type, mimeType: img.mimeType, contentUrl: img.contentUrl,
        })) as unknown as ImageAttachment[] // type-assertion: 剥离 base64 后的形状与运行时 ImageAttachment 有意不同（无 previewUrl/data，带 contentUrl），重载侧按占位渲染
      }
      if (hasAttImages) {
        next.attachments = (next.attachments as PersistableAttachment[]).map(att =>
          att?.type === 'image'
            ? { id: att.id, name: att.name, type: att.type, mimeType: att.mimeType, contentUrl: att.contentUrl }
            : att
        ) as Message['attachments'] // type-assertion: 落盘附件是剥离后的动态形状，与运行时 Attachment/ImageAttachment 有意不同
      }

      // ── 截断 payload（原 stripPersistedPayload 逻辑）──
      if (next.content && next.content.length > maxContent) {
        next.content = truncateText(next.content, maxContent, '\n\n[Truncated for storage]')
      }
      if (next.reasoning?.content && next.reasoning.content.length > maxReasoning) {
        next.reasoning = { ...next.reasoning, content: truncateText(next.reasoning.content, maxReasoning, '…') }
      }
      if (next.toolCalls?.length) {
        next.toolCalls = next.toolCalls.map((toolCall) => ({
          ...toolCall,
          output: toolCall.output && toolCall.output.length > maxToolOutput
            ? truncateText(toolCall.output, maxToolOutput, '\n[Truncated for storage]')
            : toolCall.output,
        }))
      }
      if (next.toolResults?.length) {
        next.toolResults = next.toolResults.map((toolResult) => ({
          ...toolResult,
          output: toolResult.output.length > maxToolOutput
            ? truncateText(toolResult.output, maxToolOutput, '\n[Truncated for storage]')
            : toolResult.output,
        }))
      }
      if (next.timelineEvents?.length) {
        next.timelineEvents = next.timelineEvents.map((event) => ({
          ...event,
          content: event.content && event.content.length > maxTimelineContent
            ? truncateText(event.content, maxTimelineContent, '…')
            : event.content,
        }))
      }

      // 卡片驱逐会改写记录本身，落盘用副本：store 里那份事实不受写入动作牵连。
      const cards = msg.metadata?.genUiCards
      if (cards?.length) {
        next.metadata = { ...next.metadata, genUiCards: cards.map(card => ({ ...card })) }
      }

      return next
    }),
  }))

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

export function saveSessionsToStorage(sessions: Session[]): boolean {
  try {
    let prepared = prepareSessionsForStorage(sessions)
    let { payload, compressed } = buildStoragePayload(prepared)

    if (estimateUtf16Bytes(payload) > SESSION_PAYLOAD_LIMIT) {
      logStorageMaintenance('Session payload over limit, applying aggressive trim')
      prepared = prepareSessionsForStorage(sessions, true)
      ;({ payload, compressed } = buildStoragePayload(prepared))
    }

    if (estimateUtf16Bytes(payload) > SESSION_PAYLOAD_LIMIT) {
      logStorageMaintenance('Session payload still large after trim, keeping only recent messages')
      prepared = keepRecentSessionMessages(prepared, 3)
      ;({ payload, compressed } = buildStoragePayload(prepared))
    }

    if (estimateUtf16Bytes(payload) > SESSION_PAYLOAD_LIMIT) {
      logStorageMaintenance('Session payload over limit, keeping index only')
      prepared = clearSessionMessages(prepared)
      ;({ payload, compressed } = buildStoragePayload(prepared))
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
