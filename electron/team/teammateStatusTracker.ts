/**
 * 主进程 turn 事件 → 队友状态信号（#161）。
 *
 * 引擎事件（`EngineFactory.onRouteEvent`）是唯一事实源。tracker 按会话聚合
 * 出属主队友的「等待 / 工作中 / 失败 / 挂起 / 空闲」，再交给门面写状态；
 * 多窗口、H5 与 IM 适配器共享同一份事实。
 */
import type { TeammateStatusSignal } from './teammateStatus'

export type TeammateRouteEvent = (sessionId: string, eventType: string, data: unknown) => void

export interface TeammateStatusTrackerDeps {
  /** 订阅引擎统一路由事件；返回退订函数。 */
  subscribe: (listener: TeammateRouteEvent) => () => void
  /** 会话 → 队友的兜底解析（会话启动钩子未覆盖时使用）。 */
  resolveTeammateId: (sessionId: string) => string | null
  applyStatus: (signal: TeammateStatusSignal) => void
}

export interface TeammateStatusTracker {
  registerSession(sessionId: string, teammateId: string): void
  /** 用户主动中止：随后的 result/exit 不算失败，收口回 idle。 */
  noteAbort(sessionId: string): void
  dispose(): void
}

interface AttentionEntry {
  kind: 'permission' | 'question'
  /** 权限审批对应的 toolUseId；提问类为 null。 */
  toolUseId: string | null
}

interface SessionFacts {
  teammateId: string
  active: boolean
  failed: boolean
  suspended: boolean
  aborted: boolean
  attention: Map<string, AttentionEntry>
  anonymousKeySeq: number
}

const RELEVANT_EVENTS = new Set([
  'assistant',
  'tool_use',
  'tool_result',
  'user',
  'permission_request',
  'permission_request_cancelled',
  'elicitation_request',
  'extension_dialog_request',
  'extension_dialog_closed',
  'result',
  'error',
  'exit',
  'suspended',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readString(source: unknown, key: string): string | null {
  if (!isRecord(source)) return null
  const value = source[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function isMessageStart(data: unknown): boolean {
  if (!isRecord(data)) return false
  const event = data.event
  return isRecord(event) && event.type === 'message_start'
}

/** 从 user 帧里提取 tool_result 的 tool_use_id（claude 的工具结果走 user 帧）。 */
function readUserToolResultIds(data: unknown): string[] {
  if (!isRecord(data)) return []
  const message = data.message
  if (!isRecord(message) || !Array.isArray(message.content)) return []
  const ids: string[] = []
  for (const block of message.content) {
    if (!isRecord(block) || block.type !== 'tool_result') continue
    if (typeof block.tool_use_id === 'string' && block.tool_use_id) {
      ids.push(block.tool_use_id)
    }
  }
  return ids
}

export function createTeammateStatusTracker(
  deps: TeammateStatusTrackerDeps,
): TeammateStatusTracker {
  const sessions = new Map<string, SessionFacts>()
  /** 已确认不是队友 DM 的会话：避免普通会话每条事件都查库。 */
  const unresolvedSessions = new Set<string>()

  function registerSession(sessionId: string, teammateId: string): void {
    if (!sessionId || !teammateId) return
    unresolvedSessions.delete(sessionId)
    const existing = sessions.get(sessionId)
    if (existing) {
      existing.teammateId = teammateId
      return
    }
    sessions.set(sessionId, {
      teammateId,
      active: false,
      failed: false,
      suspended: false,
      aborted: false,
      attention: new Map(),
      anonymousKeySeq: 0,
    })
  }

  function factsFor(sessionId: string): SessionFacts | null {
    const known = sessions.get(sessionId)
    if (known) return known
    if (unresolvedSessions.has(sessionId)) return null
    const teammateId = deps.resolveTeammateId(sessionId)
    if (!teammateId) {
      unresolvedSessions.add(sessionId)
      return null
    }
    registerSession(sessionId, teammateId)
    return sessions.get(sessionId) ?? null
  }

  function emitAggregate(teammateId: string): void {
    let attention = false
    let active = false
    let failed = false
    let allSuspended = true
    let sessionCount = 0
    for (const facts of sessions.values()) {
      if (facts.teammateId !== teammateId) continue
      sessionCount += 1
      if (facts.attention.size > 0) attention = true
      if (facts.active) active = true
      if (facts.failed) failed = true
      if (!facts.suspended) allSuspended = false
    }
    const cause = attention
      ? 'attention'
      : active
        ? 'turn-start'
        : failed
          ? 'error'
          : sessionCount > 0 && allSuspended
            ? 'suspended'
            : 'turn-settled'
    deps.applyStatus({ teammateId, cause })
    // failed 是「本次失败」的一次性事实：同一队友的其他会话收口时不能
    // 把陈旧失败反复重播成新的 failed 通知；下一次 error 会重新置位。
    if (cause === 'error') {
      for (const facts of sessions.values()) {
        if (facts.teammateId === teammateId) facts.failed = false
      }
    }
  }

  function addAttention(
    facts: SessionFacts,
    key: string | null,
    entry: AttentionEntry,
  ): void {
    const attentionKey = key ?? `anonymous-${facts.anonymousKeySeq++}`
    facts.attention.set(attentionKey, entry)
    facts.suspended = false
    emitAggregate(facts.teammateId)
  }

  function removeAttention(facts: SessionFacts, predicate: (entry: AttentionEntry) => boolean): boolean {
    let removed = false
    for (const [key, entry] of facts.attention) {
      if (!predicate(entry)) continue
      facts.attention.delete(key)
      removed = true
    }
    if (removed) emitAggregate(facts.teammateId)
    return removed
  }

  function beginTurn(facts: SessionFacts, resetAborted = true): void {
    const wasActive = facts.active
    facts.active = true
    facts.failed = false
    facts.suspended = false
    // 中止后引擎还会补发 tool_result / user 帧：这些不算新回合，
    // 不能把 noteAbort 的标记冲掉，否则收口的 is_error 会被误报成失败。
    if (resetAborted) facts.aborted = false
    // attention 只在审批/提问真正被回答时清除（tool_result / user 帧），
    // 不因为新的 assistant 帧提前清掉：并行工具可能仍有未决审批。
    if (!wasActive) emitAggregate(facts.teammateId)
  }

  function settle(facts: SessionFacts, isError: boolean): void {
    facts.active = false
    // 主动中止通常以 is_error 的 result 收口，不能把用户操作记成失败。
    facts.failed = isError && !facts.aborted
    facts.suspended = false
    facts.aborted = false
    facts.attention.clear()
    emitAggregate(facts.teammateId)
  }

  function handleEvent(sessionId: string, eventType: string, data: unknown): void {
    // 先把逐 delta 的 stream_event 挡在解析之外：普通会话不为收尾事件查库。
    if (eventType === 'stream_event') {
      if (!isMessageStart(data)) return
      const facts = factsFor(sessionId)
      if (facts) beginTurn(facts)
      return
    }
    if (!RELEVANT_EVENTS.has(eventType)) return
    const facts = factsFor(sessionId)
    if (!facts) return

    switch (eventType) {
      case 'assistant':
      case 'tool_use':
        beginTurn(facts)
        return
      case 'tool_result': {
        beginTurn(facts, false)
        const toolUseId = readString(data, 'tool_use_id')
          ?? readString(isRecord(data) ? data.tool_result : null, 'tool_use_id')
        if (toolUseId) {
          removeAttention(
            facts,
            entry => entry.kind === 'permission'
              && (entry.toolUseId === null || entry.toolUseId === toolUseId),
          )
        }
        return
      }
      case 'user': {
        // claude 的 tool_result 走 user 帧：按 tool_use_id 精确移除对应审批。
        beginTurn(facts, false)
        const toolUseIds = new Set(readUserToolResultIds(data))
        if (toolUseIds.size > 0) {
          removeAttention(
            facts,
            entry => entry.kind === 'permission'
              && (entry.toolUseId === null || toolUseIds.has(entry.toolUseId)),
          )
        }
        return
      }
      case 'permission_request':
        addAttention(facts, readString(data, 'requestId'), {
          kind: 'permission',
          toolUseId: readString(data, 'toolUseId'),
        })
        return
      case 'elicitation_request':
        addAttention(facts, readString(data, 'requestId'), {
          kind: 'question',
          toolUseId: null,
        })
        return
      case 'extension_dialog_request':
        addAttention(facts, readString(data, 'dialogId'), {
          kind: 'question',
          toolUseId: null,
        })
        return
      case 'permission_request_cancelled': {
        const requestId = readString(data, 'requestId')
        if (requestId && facts.attention.delete(requestId)) {
          emitAggregate(facts.teammateId)
        }
        return
      }
      case 'extension_dialog_closed': {
        const dialogId = readString(data, 'dialogId')
        if (dialogId && facts.attention.delete(dialogId)) emitAggregate(facts.teammateId)
        return
      }
      case 'result':
        settle(facts, isRecord(data) && data.is_error === true)
        return
      case 'error':
        settle(facts, true)
        return
      case 'exit': {
        const code = isRecord(data) && typeof data.code === 'number' ? data.code : null
        const signal = readString(data, 'signal')
        if (facts.active) {
          // 只有「非零退出且不是主动中止 / 挂起」才是真失败；
          // 正常退出、被信号杀掉、驱逐或切模型重启都按中性收口。
          const isFailure = code !== null && code !== 0
            && !facts.aborted
            && !facts.suspended
            && !signal
          settle(facts, isFailure)
        } else {
          sessions.delete(sessionId)
          emitAggregate(facts.teammateId)
        }
        return
      }
      case 'suspended':
        if (facts.active) return
        facts.suspended = true
        emitAggregate(facts.teammateId)
        return
      default:
        return
    }
  }

  function noteAbort(sessionId: string): void {
    const facts = factsFor(sessionId)
    if (!facts) return
    facts.aborted = true
  }

  const unsubscribe = deps.subscribe(handleEvent)

  return {
    registerSession,
    noteAbort,
    dispose(): void {
      unsubscribe()
      sessions.clear()
      unresolvedSessions.clear()
    },
  }
}
