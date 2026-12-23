// src/stores/turn/turnStateMachine.ts
// Turn 状态机深模块 — 拥有 turnStates Map + beginTurn / ensureTurn / endTurn。
// 静默不代表完成：等待用户输入或长任务时保持 turn，直到引擎结束或用户停止。

import type { Ref } from 'vue'
import type { SessionSink } from '../turnSink'
import type { TurnState } from './types'
import { createSettledTurn } from './types'
import { createUuid } from '@/utils/uuid'

/** Turn 成功结算后的冷却期（ms）：在此期间 ensureTurn 拒绝创建新 turn。
 *  引擎在 result 事件后可能发送残留 stream_event / assistant 事件（如
 *  message_stop、子代理转录尾包），这些事件不应创建幽灵 turn 重新激活
 *  loading 状态，否则 UI 会再次显示"正在回复"并可能触发重复桌面通知。 */
const TURN_SETTLED_COOLDOWN_MS = 5_000

export interface TurnStateMachineOptions {
  sink: SessionSink
  traceEvent: (event: {
    sessionId: string
    messageId?: string
    actor: 'user' | 'assistant' | 'tool' | 'system'
    type: string
    status?: 'started' | 'running' | 'completed' | 'failed'
    title?: string
  }) => void
  loadingSessions: Ref<Map<string, boolean>>
  streamingContents: Ref<Map<string, string>>
  pendingSendMessages: Set<string>
  userAbortedSessions: Set<string>
}

export interface TurnStateMachine {
  turnStates: Map<string, TurnState>
  beginTurn: (
    sessionId: string,
    opts: { isAutonomous: boolean; noAutoRetry?: boolean; resolve?: () => void; reject?: (e: unknown) => void },
  ) => TurnState
  endTurn: (sessionId: string, ts: TurnState) => void
  ensureTurn: (sessionId: string) => TurnState
}

export function createTurnStateMachine(opts: TurnStateMachineOptions): TurnStateMachine {
  const {
    sink,
    traceEvent,
    loadingSessions,
    streamingContents,
    pendingSendMessages,
    userAbortedSessions,
  } = opts

  const turnStates = new Map<string, TurnState>()
  // 记录每个 session 最近一次 turn 成功结算的时间戳，用于 ensureTurn 冷却期判断
  const settledAt = new Map<string, number>()

  const beginTurn = (sessionId: string, opts: { isAutonomous: boolean; noAutoRetry?: boolean; resolve?: () => void; reject?: (e: unknown) => void }): TurnState => {
    const assistantMessageId = createUuid()
    const ts: TurnState = {
      assistantMessageId,
      accumulatedContent: '',
      currentTextContent: '',
      accumulatedReasoning: '',
      currentReasoningContent: '',
      currentTextEventId: null,
      currentReasoningEventId: null,
      streamingHandledThinking: false,
      sendStartTime: Date.now(),
      isAutonomous: opts.isAutonomous,
      ...(opts.noAutoRetry ? { noAutoRetry: true } : {}),
      settled: false,
      resolve: opts.resolve,
      reject: opts.reject,
      currentStreamingToolId: null,
      streamingToolJson: new Map(),
    }
    turnStates.set(sessionId, ts)
    // 清除冷却期标记：新 turn 开始，之前的结算冷却不再有效
    settledAt.delete(sessionId)

    loadingSessions.value.set(sessionId, true)
    streamingContents.value.set(sessionId, '')
    const s = sink.get(sessionId)
    if (s) {
      s.processStatus = 'active'
      // ★ 清理历史助手消息上残留的 engine 重试状态：retryState 是 turn 级
      // 瞬态，新 turn 开始即全部失效。前端 auto-retry 会保留带内容的失败
      // 助手消息，其 metadata.retryState 若不清除，会被 AgentTimeline /
      // MessageList 误读为仍在重试，让已完成或续跑中的会话显示幽灵
      // "正在回复"指示。
      for (const m of s.messages) {
        if (m.role === 'assistant' && m.metadata?.retryState) {
          const { retryState: _staleRetryState, ...rest } = m.metadata
          m.metadata = rest
        }
      }
    }

    traceEvent({
      sessionId,
      messageId: assistantMessageId,
      actor: 'assistant',
      type: 'assistant_turn',
      status: 'started',
      title: opts.isAutonomous ? 'Assistant turn started (autonomous)' : 'Assistant turn started',
    })

    sink.appendMessage(sessionId, {
      id: assistantMessageId,
      role: 'assistant',
      content: '',
    })

    return ts
  }

  const endTurn = (sessionId: string, ts: TurnState) => {
    turnStates.delete(sessionId)
    // 记录结算时间，供 ensureTurn 冷却期判断使用
    if (ts.settled) settledAt.set(sessionId, Date.now())
    // 注意：绝不退订持久监听器
  }

  // idle 时收到流式事件 → 视为新 turn 开始（后台 agent 自动续跑的关键路径）
  const ensureTurn = (sessionId: string): TurnState => {
    const existing = turnStates.get(sessionId)
    if (existing) return existing

    // ★ 冷却期保护：turn 成功结算后的短时间内，引擎可能发送残留事件
    // （message_stop、子代理转录尾包等）。这些事件不应创建幽灵 turn 重新
    // 激活 loading 状态，否则 UI 会再次显示"正在回复"并可能触发重复通知。
    const settledTime = settledAt.get(sessionId)
    if (settledTime && Date.now() - settledTime < TURN_SETTLED_COOLDOWN_MS) {
      return createSettledTurn()
    }

    // sendMessage 正在进行中（addMessage 已执行、beginTurn 尚未执行）：
    // 此时 session.messages.length > 0，但不应该创建 autonomous turn，
    // 因为用户发起的 turn 即将由 beginTurn 创建。
    // 丢弃此窗口期内的流式事件，防止 autonomous turn 消费事件或被提前结算。
    if (pendingSendMessages.has(sessionId)) {
      return createSettledTurn()
    }

    // ★ 用户主动 abort 后，丢弃引擎残留事件（子代理输出等），
    // 不创建 autonomous turn，防止会话「自动恢复运行」。
    // 标记在 sendMessage / retryLastMessage / resendForRetry 中清除。
    if (userAbortedSessions.has(sessionId)) {
      return createSettledTurn()
    }

    // 新建会话尚未有任何消息时，不因 CLI 初始化事件自动创建 turn，
    // 避免会话在用户发送消息前就显示转圈。
    // 后台 agent 自动续跑仅对已有消息的会话生效，不影响该路径。
    // 观察会话例外：它的消息由转录快照灌入，可能挂载时还没内容，
    // 但引擎已经在同一会话上跑 —— 丢掉首个事件会让输出从此接不上。
    const session = sink.get(sessionId)
    if (!session) {
      // 返回一个已结算的空 turn，使调用方因 ts.settled 提前返回
      return createSettledTurn()
    }
    if (session.messages.length === 0 && !session.observedSession) {
      return createSettledTurn()
    }

    return beginTurn(sessionId, { isAutonomous: true })
  }

  return { turnStates, beginTurn, endTurn, ensureTurn }
}
