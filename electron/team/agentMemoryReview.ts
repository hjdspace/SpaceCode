/**
 * 后台记忆 review（#167）。
 *
 * 主进程计时器 + 游标：只读上次 review 之后的消息，不处理频道 / 非常规会话回合；
 * 用便宜的模型整理出 add/update/forget，先发一张 GenUI 审阅卡，确认前不写库。
 *
 * 三条硬规则：
 *  - 游标版本化落盘，损坏时降级成空游标（读最近一批消息），绝不阻断启动；
 *  - 模型输出解析失败 = 整次放弃并记日志，不写半批；
 *  - 用户手写 / 用户改过 inclusion / review 读后被改过的记忆，一律跳过。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { randomUUID } from 'crypto'
import {
  AGENT_MEMORY_MAX_TEXT_LENGTH,
  type AgentMemoryInclusion,
  type AgentMemoryReviewApplyResult,
  type AgentMemoryReviewEvent,
  type AgentMemoryReviewOperation,
  type AgentMemorySummary,
} from '@/shared/channels/team'
import type { TeamDatabase } from './database'
import { teammateDmEngineSessionId } from './dmSessionId'
import {
  createAgentMemory,
  deleteAgentMemory,
  findAgentMemoryByText,
  getAgentMemory,
  listAgentMemoryRows,
  setAgentMemoryInclusion,
  updateAgentMemoryText,
} from './agentMemories'
import { AGENT_MEMORY_REVIEW_MESSAGE_PREFIX } from '@/shared/agentMemoryReviewCard'

export const MEMORY_REVIEW_CURSOR_FILE = 'memory-review-cursors.json'
export const MEMORY_REVIEW_CURSOR_VERSION = 1

export interface AgentMemoryReviewCursors {
  version: number
  cursors: Record<string, number>
}

export interface AgentMemoryReviewLogger {
  info: (...args: unknown[]) => void
  warn: (...args: unknown[]) => void
  debug: (...args: unknown[]) => void
}

export interface AgentMemoryReviewPrompt {
  system: string
  user: string
}

export interface AgentMemoryReviewPending {
  reviewId: string
  teamId: string
  teammateId: string
  operations: AgentMemoryReviewOperation[]
  /** 读卡片前每条被引用记忆的快照，apply 时据此判断是否被改过。 */
  snapshot: Map<string, MemorySnapshot>
  lastAssistantMessageId: string | null
  createdAt: string
}

interface MemorySnapshot {
  revision: number
  selectionRevision: number
  updatedAt: string
  origin: AgentMemorySummary['origin']
  userControlled: boolean
}

export interface CreateAgentMemoryReviewOptions {
  db: TeamDatabase
  cursorPath: string
  complete: (prompt: AgentMemoryReviewPrompt) => Promise<string>
  onReviewReady?: (event: AgentMemoryReviewEvent) => void
  now?: () => Date
  newReviewId?: () => string
  newMemoryId?: () => string
  logger?: AgentMemoryReviewLogger
  /** 触发阈值：20 轮 / 空闲 15 分钟且有 ≥3 轮（测试可覆盖）。 */
  turnThreshold?: number
  idleTurnThreshold?: number
  idleMs?: number
  /** 首次 review（无游标）最多读多少条消息，避免把整段历史塞给模型。 */
  maxMessages?: number
}

export interface AgentMemoryReviewService {
  noteMessagesAppended(input: {
    sessionId: string
    teammateId: string
    messages: Array<{ role: string; content?: string }>
  }): void
  /** 清空会话：丢弃在途 review，并把游标推到最新（旧消息不再整理）。 */
  noteChatCleared(teammateId: string): boolean
  /** 测试 / 手动触发：跳过阈值立刻整理一次。 */
  flush(teammateId: string): Promise<void>
  getPending(reviewId: string): AgentMemoryReviewPending | null
  apply(reviewId: string, selected: string[]): AgentMemoryReviewApplyResult
  discard(reviewId: string): boolean
  dispose(): void
}

const NOOP_LOGGER: AgentMemoryReviewLogger = {
  info: () => {},
  warn: () => {},
  debug: () => {},
}

export function agentMemoryReviewCursorPath(teamDir: string): string {
  return join(teamDir, MEMORY_REVIEW_CURSOR_FILE)
}

/** 读游标：文件缺失或损坏都返回空游标；损坏时给一条 warn，不抛异常。 */
export function readAgentMemoryReviewCursors(
  path: string,
  logger: Pick<AgentMemoryReviewLogger, 'warn'> = NOOP_LOGGER,
): AgentMemoryReviewCursors {
  if (!existsSync(path)) return { version: MEMORY_REVIEW_CURSOR_VERSION, cursors: {} }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (
      typeof parsed !== 'object'
      || parsed === null
      || (parsed as { version?: unknown }).version !== MEMORY_REVIEW_CURSOR_VERSION
      || typeof (parsed as { cursors?: unknown }).cursors !== 'object'
      || (parsed as { cursors?: unknown }).cursors === null
    ) {
      throw new Error('unexpected cursor file shape')
    }
    const cursors: Record<string, number> = {}
    for (const [teammateId, value] of Object.entries(
      (parsed as { cursors: Record<string, unknown> }).cursors,
    )) {
      if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
        cursors[teammateId] = value
      }
    }
    return { version: MEMORY_REVIEW_CURSOR_VERSION, cursors }
  } catch (err) {
    logger.warn('MemoryReview', 'Cursor file is corrupt; falling back to the latest messages', {
      path,
      error: String(err),
    })
    return { version: MEMORY_REVIEW_CURSOR_VERSION, cursors: {} }
  }
}

export function writeAgentMemoryReviewCursors(
  path: string,
  cursors: Record<string, number>,
): void {
  mkdirSync(dirname(path), { recursive: true })
  const payload: AgentMemoryReviewCursors = {
    version: MEMORY_REVIEW_CURSOR_VERSION,
    cursors,
  }
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
}

interface TranscriptRow {
  seq: number
  role: string
  payload_json: string
}

interface TranscriptMessage {
  seq: number
  role: string
  id: string
  content: string
}

function parsePayloadId(payloadJson: string): string {
  try {
    const parsed = JSON.parse(payloadJson) as { id?: unknown }
    return typeof parsed.id === 'string' ? parsed.id : ''
  } catch {
    return ''
  }
}

function isNonEmptyContent(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value
}

function parseOperations(raw: string): AgentMemoryReviewOperation[] | null {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return null
  }
  if (typeof parsed !== 'object' || parsed === null) return null
  const operations = (parsed as { operations?: unknown }).operations
  if (!Array.isArray(operations)) return null

  const result: AgentMemoryReviewOperation[] = []
  const seen = new Set<string>()
  for (const rawOperation of operations) {
    if (typeof rawOperation !== 'object' || rawOperation === null) continue
    const op = rawOperation as Record<string, unknown>
    const type = op.type
    if (type === 'add') {
      if (!isNonEmptyContent(op.text)) continue
      const text = op.text.trim()
      if (text.length > AGENT_MEMORY_MAX_TEXT_LENGTH) continue
      const inclusion = normalizeInclusion(op.inclusion)
      const id = `add-${result.length + 1}`
      if (seen.has(id)) continue
      seen.add(id)
      result.push({ id, type, text, ...(inclusion ? { inclusion } : {}) })
      continue
    }
    if (type !== 'update' && type !== 'forget') continue
    if (typeof op.memoryId !== 'string' || op.memoryId.trim() === '') continue
    const memoryId = op.memoryId.trim()
    const id = `${type}-${memoryId}`
    if (seen.has(id)) continue
    const rawText = isNonEmptyContent(op.text) ? op.text.trim() : undefined
    if (rawText && rawText.length > AGENT_MEMORY_MAX_TEXT_LENGTH) continue
    const inclusion = normalizeInclusion(op.inclusion)
    // update 至少要带一项实质变更，否则 apply 会把它算成「成功但什么都没改」。
    if (type === 'update' && !rawText && !inclusion) continue
    seen.add(id)
    result.push({
      id,
      type,
      memoryId,
      ...(rawText ? { text: rawText } : {}),
      ...(inclusion ? { inclusion } : {}),
    })
  }
  return result
}

function normalizeInclusion(value: unknown): AgentMemoryInclusion | undefined {
  return value === 'essential' || value === 'searchable' ? value : undefined
}

export function createAgentMemoryReviewService(
  options: CreateAgentMemoryReviewOptions,
): AgentMemoryReviewService {
  const db = options.db.connection
  const now = options.now ?? (() => new Date())
  const newReviewId = options.newReviewId ?? (() => randomUUID())
  const newMemoryId = options.newMemoryId ?? (() => randomUUID())
  const logger = options.logger ?? NOOP_LOGGER
  const turnThreshold = options.turnThreshold ?? 20
  const idleTurnThreshold = options.idleTurnThreshold ?? 3
  const idleMs = options.idleMs ?? 15 * 60 * 1000
  const maxMessages = options.maxMessages ?? 40

  const pendingById = new Map<string, AgentMemoryReviewPending>()
  const pendingByTeammate = new Map<string, string>()
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /** 同一队友同一时刻只跑一次 review：20 轮触发与手动 flush 撞车时不重复调用模型。 */
  const inFlight = new Map<string, Promise<void>>()

  const initialCursors = readAgentMemoryReviewCursors(options.cursorPath, logger)
  let cursors = initialCursors.cursors

  function persistCursors(): void {
    try {
      writeAgentMemoryReviewCursors(options.cursorPath, cursors)
    } catch (err) {
      logger.warn('MemoryReview', 'Failed to persist review cursors', { error: String(err) })
    }
  }

  function clearIdleTimer(teammateId: string): void {
    const timer = idleTimers.get(teammateId)
    if (timer) {
      clearTimeout(timer)
      idleTimers.delete(teammateId)
    }
  }

  function readTranscript(teammateId: string): TranscriptMessage[] {
    const conversationId = teammateDmEngineSessionId(teammateId)
    const cursor = cursors[teammateId] ?? 0
    const rows = db.prepare(
      `SELECT seq, role, payload_json FROM messages
       WHERE conversation_id = ? AND seq > ?
       ORDER BY seq ASC`,
    ).all(conversationId, cursor) as TranscriptRow[]

    // 首次 review（无游标）只取最近一批：游标缺失可能因为文件损坏，
    // 不能因此把几百条历史一次性塞给模型。
    const bounded = cursor === 0 && rows.length > maxMessages
      ? rows.slice(rows.length - maxMessages)
      : rows

    return bounded
      .map(row => ({
        seq: row.seq,
        role: row.role,
        id: parsePayloadId(row.payload_json),
        content: (() => {
          try {
            const parsed = JSON.parse(row.payload_json) as { content?: unknown }
            return typeof parsed.content === 'string' ? parsed.content : ''
          } catch {
            return ''
          }
        })(),
      }))
      // 审阅卡与结果行是应用自己的 UI 记录，不是用户/助手对话，不能反过来喂给 review。
      .filter(message => !message.id.startsWith(AGENT_MEMORY_REVIEW_MESSAGE_PREFIX))
  }

  function countAssistantTurns(messages: TranscriptMessage[]): number {
    return messages.filter(message => message.role === 'assistant' && message.content.trim()).length
  }

  function buildPrompt(teammateId: string, messages: TranscriptMessage[]): AgentMemoryReviewPrompt {
    const teammate = db.prepare('SELECT name FROM teammates WHERE id = ?').get(teammateId) as
      | { name: string }
      | undefined
    const existing = db.prepare(
      `SELECT m.id, m.text, s.inclusion FROM agent_memories m
       JOIN agent_memory_selection s ON s.memory_id = m.id
       WHERE m.teammate_id = ? ORDER BY m.created_at ASC LIMIT 100`,
    ).all(teammateId) as Array<{ id: string; text: string; inclusion: string }>

    const existingBlock = existing.length === 0
      ? '(none)'
      : existing
          .map(memory => `- ${memory.id} [${memory.inclusion}] ${truncate(memory.text, 300)}`)
          .join('\n')
    const transcriptBlock = messages
      .filter(message => (message.role === 'user' || message.role === 'assistant') && message.content.trim())
      .map(message => `${message.role}: ${truncate(message.content.trim(), 2000)}`)
      .join('\n')

    return {
      system: [
        'You review a conversation between a user and a personal assistant, and propose durable memories about the user.',
        'Return strict JSON only: {"operations":[...]}.',
        'Allowed operations:',
        '- {"type":"add","text":"...","inclusion":"essential"|"searchable"}',
        '- {"type":"update","memoryId":"...","text":"...","inclusion":"essential"|"searchable"}',
        '- {"type":"forget","memoryId":"..."}',
        'Only add durable facts the user would expect the assistant to remember next session (preferences, responsibilities, recurring procedures, hard constraints).',
        'Never store secrets, API keys, passwords, one-off task details, or things the assistant said about itself.',
        'Prefer essential for a few high-value facts that must be known before the first reply; use searchable for the rest.',
        'Return at most 5 operations. If nothing is worth remembering, return {"operations":[]}.',
        'Do not explain. Do not use markdown fences.',
      ].join('\n'),
      user: [
        `Assistant: ${teammate?.name ?? teammateId}`,
        'Existing memories:',
        existingBlock,
        '',
        'Conversation:',
        transcriptBlock,
      ].join('\n'),
    }
  }

  /**
   * 在调用模型「之前」给全部记忆拍快照：模型思考期间用户改过的记忆必须能被识别，
   * 否则 apply 时拿到的就是「新版本」自己，竞态校验形同虚设。
   */
  function snapshotMemories(teammateId: string): Map<string, MemorySnapshot> {
    const snapshot = new Map<string, MemorySnapshot>()
    for (const memory of listAgentMemoryRows(db, teammateId)) {
      snapshot.set(memory.id, {
        revision: memory.revision,
        selectionRevision: memory.selectionRevision,
        updatedAt: memory.updatedAt,
        origin: memory.origin,
        userControlled: memory.userControlled,
      })
    }
    return snapshot
  }

  async function trigger(teammateId: string): Promise<void> {
    if (pendingByTeammate.has(teammateId)) return
    const messages = readTranscript(teammateId)
    if (messages.length === 0) return
    const lastSeq = messages[messages.length - 1]!.seq
    const lastAssistant = [...messages].reverse().find(message => message.role === 'assistant')
    // 快照必须先于模型调用：模型回到一半时用户改了记忆，apply 才能识别并跳过。
    const snapshot = snapshotMemories(teammateId)

    let operations: AgentMemoryReviewOperation[] | null = null
    try {
      const raw = await options.complete(buildPrompt(teammateId, messages))
      operations = parseOperations(raw)
      if (operations === null) {
        logger.warn('MemoryReview', 'Model output could not be parsed; abandoning this review', {
          teammateId,
        })
      }
    } catch (err) {
      logger.warn('MemoryReview', 'Review model call failed; abandoning this review', {
        teammateId,
        error: String(err),
      })
    } finally {
      // 无论成功失败都推进游标：失败时反复重读同一批消息只会刷日志。
      cursors[teammateId] = lastSeq
      persistCursors()
    }

    if (!operations || operations.length === 0) return

    const team = db.prepare('SELECT team_id FROM teammates WHERE id = ?').get(teammateId) as
      | { team_id: string }
      | undefined
    const review: AgentMemoryReviewPending = {
      reviewId: newReviewId(),
      teamId: team?.team_id ?? 'team-default',
      teammateId,
      operations,
      snapshot,
      lastAssistantMessageId: lastAssistant?.id || null,
      createdAt: now().toISOString(),
    }
    pendingById.set(review.reviewId, review)
    pendingByTeammate.set(teammateId, review.reviewId)
    options.onReviewReady?.({
      reviewId: review.reviewId,
      teamId: review.teamId,
      teammateId: review.teammateId,
      operations: review.operations,
    })
  }

  function scheduleIdle(teammateId: string): void {
    clearIdleTimer(teammateId)
    const timer = setTimeout(() => {
      idleTimers.delete(teammateId)
      const messages = readTranscript(teammateId)
      if (countAssistantTurns(messages) < idleTurnThreshold) return
      void runTrigger(teammateId).catch(err => {
        logger.warn('MemoryReview', 'Idle review failed', { teammateId, error: String(err) })
      })
    }, idleMs)
    timer.unref?.()
    idleTimers.set(teammateId, timer)
  }

  function runTrigger(teammateId: string): Promise<void> {
    const existing = inFlight.get(teammateId)
    if (existing) return existing
    const task = trigger(teammateId).finally(() => {
      if (inFlight.get(teammateId) === task) inFlight.delete(teammateId)
    })
    inFlight.set(teammateId, task)
    return task
  }

  function noteMessagesAppended(input: {
    sessionId: string
    teammateId: string
    messages: Array<{ role: string; content?: string }>
  }): void {
    // 只处理队友的规范 DM：频道 / 主题 / 外部 IM 回合不进入 review。
    if (input.sessionId !== teammateDmEngineSessionId(input.teammateId)) return
    if (!input.messages.some(message => message.role === 'assistant')) return

    const turns = countAssistantTurns(readTranscript(input.teammateId))
    if (turns >= turnThreshold) {
      void runTrigger(input.teammateId).catch(err => {
        logger.warn('MemoryReview', 'Turn-threshold review failed', {
          teammateId: input.teammateId,
          error: String(err),
        })
      })
      return
    }
    scheduleIdle(input.teammateId)
  }

  function noteChatCleared(teammateId: string): boolean {
    clearIdleTimer(teammateId)
    const pendingId = pendingByTeammate.get(teammateId)
    if (pendingId) {
      pendingById.delete(pendingId)
      pendingByTeammate.delete(teammateId)
    }
    // 清空会话后旧消息不再整理：游标直接推到最新。
    const conversationId = teammateDmEngineSessionId(teammateId)
    const row = db.prepare(
      'SELECT MAX(seq) AS seq FROM messages WHERE conversation_id = ?',
    ).get(conversationId) as { seq: number | null } | undefined
    if (row?.seq !== null && row?.seq !== undefined) {
      cursors[teammateId] = row.seq
      persistCursors()
    }
    return pendingId !== undefined
  }

  async function flush(teammateId: string): Promise<void> {
    clearIdleTimer(teammateId)
    await runTrigger(teammateId)
  }

  function apply(reviewId: string, selected: string[]): AgentMemoryReviewApplyResult {
    const review = pendingById.get(reviewId)
    // 卡片已被取消 / 过期（例如应用重启）：没有可应用的东西，按空结果收口。
    if (!review) return { applied: 0, skipped: 0 }
    pendingById.delete(reviewId)
    pendingByTeammate.delete(review.teammateId)

    const selectedIds = new Set(selected)
    if (selectedIds.size === 0) {
      return { applied: 0, skipped: review.operations.length }
    }

    let applied = 0
    let skipped = 0
    const at = now().toISOString()
    for (const operation of review.operations) {
      if (!selectedIds.has(operation.id)) continue
      try {
        if (operation.type === 'add') {
          if (!operation.text) {
            skipped += 1
            continue
          }
          if (findAgentMemoryByText(db, review.teammateId, operation.text)) {
            skipped += 1
            continue
          }
          createAgentMemory(db, {
            teamId: review.teamId,
            teammateId: review.teammateId,
            text: operation.text,
            origin: 'automatic',
            inclusion: operation.inclusion ?? 'searchable',
            sourceTurnId: review.lastAssistantMessageId,
            at,
            newId: newMemoryId,
          })
          applied += 1
          continue
        }

        if (!operation.memoryId) {
          skipped += 1
          continue
        }
        const current = getAgentMemory(db, review.teammateId, operation.memoryId)
        const snapshot = review.snapshot.get(operation.memoryId)
        if (!current || !snapshot || isProtected(current, snapshot)) {
          skipped += 1
          continue
        }
        if (operation.type === 'update') {
          if (operation.text) {
            updateAgentMemoryText(db, {
              teammateId: review.teammateId,
              memoryId: current.id,
              text: operation.text,
              expectedRevision: current.revision,
              at,
            })
          }
          if (operation.inclusion) {
            const refreshed = getAgentMemory(db, review.teammateId, current.id)
            if (refreshed) {
              setAgentMemoryInclusion(db, {
                teammateId: review.teammateId,
                memoryId: refreshed.id,
                inclusion: operation.inclusion,
                expectedSelectionRevision: refreshed.selectionRevision,
                actor: 'agent',
                at,
              })
            }
          }
          applied += 1
          continue
        }
        // forget
        if (deleteAgentMemory(db, {
          teammateId: review.teammateId,
          memoryId: current.id,
          expectedRevision: current.revision,
        })) {
          applied += 1
        } else {
          skipped += 1
        }
      } catch (err) {
        logger.warn('MemoryReview', 'Skipped an operation that could not be applied', {
          reviewId,
          operationId: operation.id,
          error: String(err),
        })
        skipped += 1
      }
    }
    return { applied, skipped }
  }

  function isProtected(current: AgentMemorySummary, snapshot: MemorySnapshot): boolean {
    return (
      current.origin === 'manual'
      || current.userControlled
      || snapshot.origin === 'manual'
      || snapshot.userControlled
      || current.revision !== snapshot.revision
      || current.updatedAt !== snapshot.updatedAt
    )
  }

  function discard(reviewId: string): boolean {
    const review = pendingById.get(reviewId)
    if (!review) return false
    pendingById.delete(reviewId)
    pendingByTeammate.delete(review.teammateId)
    return true
  }

  function dispose(): void {
    for (const teammateId of [...idleTimers.keys()]) clearIdleTimer(teammateId)
    pendingById.clear()
    pendingByTeammate.clear()
    inFlight.clear()
  }

  return {
    noteMessagesAppended,
    noteChatCleared,
    flush,
    getPending: reviewId => pendingById.get(reviewId) ?? null,
    apply,
    discard,
    dispose,
  }
}
