// src/stores/turn/timelineAssembler.ts
// Timeline 装配深模块 — 管理 assistant 消息上的 text / reasoning / tool 时间线事件。
// 从 index.ts 抽出：6 个函数依赖 sink.get(sessionId) + TurnState，无其他闭包依赖。

import type { Message, MessageTimelineEvent } from '@/types'
import type { SessionSink } from '../turnSink'
import type { TurnState } from './types'
import { createUuid } from '@/utils/uuid'

type CompactionMeta = NonNullable<MessageTimelineEvent['compaction']>

export interface TimelineAssembler {
  getAssistantMessage: (sessionId: string, ts: TurnState) => Message | undefined
  addTimelineEvent: (sessionId: string, ts: TurnState, event: NonNullable<Message['timelineEvents']>[number]) => void
  updateTimelineEvent: (sessionId: string, ts: TurnState, eventId: string, updates: Partial<NonNullable<Message['timelineEvents']>[number]>) => void
  ensureTextTimelineEvent: (sessionId: string, ts: TurnState) => string
  completeCurrentTextEvent: (sessionId: string, ts: TurnState) => void
  completeCurrentReasoningEvent: (sessionId: string, ts: TurnState) => void
  addToolTimelineEvent: (sessionId: string, ts: TurnState, toolCallId: string) => void
  /** 是否已有仍在运行的压缩标记（用于压缩心跳帧去重）。 */
  hasRunningCompaction: (sessionId: string, ts: TurnState) => boolean
  /**
   * 用完成帧的信息收口最近一条压缩标记，返回它的 id（未命中为 null）。
   * 只认最后一条事件：压缩刚结束时它就在时间线末尾，后面的模型输出会把它顶走，
   * 那时再来的帧属于下一次压缩，必须新建而不是改写历史。
   */
  finishCompactionEvent: (sessionId: string, ts: TurnState, patch?: CompactionMeta) => string | null
  /** 按 id 回填一条压缩标记（收口后才到的 boundary / 回显文本用）。找不到返回 false。 */
  patchCompactionEvent: (sessionId: string, ts: TurnState, eventId: string, updates: Partial<MessageTimelineEvent>) => boolean
  /**
   * 兜底收口仍处于 running 的压缩标记（报错 / 用户中止 / 进程退出时事件没走完）。
   * 搜索整条时间线而不是只看末尾 —— 异常终结时标记未必是最后一条。
   */
  completeRunningCompaction: (sessionId: string, ts: TurnState, patch?: CompactionMeta) => boolean
}

export function createTimelineAssembler(sink: SessionSink): TimelineAssembler {
  const getAssistantMessage = (sessionId: string, ts: TurnState): Message | undefined => {
    const s = sink.get(sessionId)
    return s?.messages.find(m => m.id === ts.assistantMessageId)
  }

  const addTimelineEvent = (sessionId: string, ts: TurnState, event: NonNullable<Message['timelineEvents']>[number]) => {
    const msg = getAssistantMessage(sessionId, ts)
    if (!msg) return
    if (msg.timelineEvents?.some(e => e.id === event.id)) return
    msg.timelineEvents = [...(msg.timelineEvents || []), event]
  }

  const updateTimelineEvent = (sessionId: string, ts: TurnState, eventId: string, updates: Partial<NonNullable<Message['timelineEvents']>[number]>) => {
    const msg = getAssistantMessage(sessionId, ts)
    if (!msg?.timelineEvents) return
    // 直接修改 event 属性，不创建新数组。
    // 流式期间每个 text_delta/thinking_delta 都会调用此方法，
    // 使用 map 创建新数组会导致 O(n) 复制 + 触发大量响应式更新。
    // Vue 3 的 reactive 代理会正确追踪属性修改。
    const event = msg.timelineEvents.find(e => e.id === eventId)
    if (event) {
      Object.assign(event, updates)
    }
  }

  const ensureTextTimelineEvent = (sessionId: string, ts: TurnState): string => {
    if (ts.currentTextEventId) return ts.currentTextEventId
    ts.currentTextEventId = createUuid()
    addTimelineEvent(sessionId, ts, {
      id: ts.currentTextEventId,
      type: 'text',
      timestamp: Date.now(),
      status: 'running',
      content: ''
    })
    return ts.currentTextEventId
  }

  const completeCurrentTextEvent = (sessionId: string, ts: TurnState) => {
    if (!ts.currentTextEventId) return
    updateTimelineEvent(sessionId, ts, ts.currentTextEventId, { status: 'completed' })
    ts.currentTextEventId = null
  }

  // reasoning 占位事件收口。thinking 块结束后（流式协议只发 content_block_stop，
  // 且后续可能没有任何 thinking 类事件）必须显式置为 completed，否则事件会以
  // running 状态跨轮残留，导致工具结束后的"等待 LLM 下一轮"间隙被 UI 误判为
  // 仍有活动进行，"正在回复"等待指示不显示。
  const completeCurrentReasoningEvent = (sessionId: string, ts: TurnState) => {
    if (!ts.currentReasoningEventId) return
    updateTimelineEvent(sessionId, ts, ts.currentReasoningEventId, { status: 'completed' })
    ts.currentReasoningEventId = null
    // msg.reasoning.endTime 必须与事件同步收口：它是无 reasoning timeline 事件的
    // 渲染路径（MessageItem.reasoningIsThinking 回退分支）判断"是否仍在思考"的
    // 唯一信号，只等 result 事件的话，块结束到回合结算之间会一直显示"思考中"。
    const msg = getAssistantMessage(sessionId, ts)
    if (msg?.reasoning && !msg.reasoning.endTime) {
      msg.reasoning.endTime = Date.now()
      msg.reasoning.isExpanded = false
    }
  }

  const addToolTimelineEvent = (sessionId: string, ts: TurnState, toolCallId: string) => {
    completeCurrentTextEvent(sessionId, ts)
    completeCurrentReasoningEvent(sessionId, ts)
    addTimelineEvent(sessionId, ts, {
      id: `tool-${toolCallId}`,
      type: 'tool_call',
      timestamp: Date.now(),
      status: 'running',
      toolCallId
    })
  }

  const hasRunningCompaction = (sessionId: string, ts: TurnState): boolean => {
    const events = getAssistantMessage(sessionId, ts)?.timelineEvents
    return !!events?.some(e => e.type === 'compaction' && e.status === 'running')
  }

  const finishCompactionEvent = (sessionId: string, ts: TurnState, patch?: CompactionMeta): string | null => {
    const events = getAssistantMessage(sessionId, ts)?.timelineEvents
    const last = events?.[events.length - 1]
    if (!last || last.type !== 'compaction' || last.status !== 'running') return null
    last.status = 'completed'
    if (patch) last.compaction = { ...last.compaction, ...patch }
    return last.id
  }

  const patchCompactionEvent = (
    sessionId: string,
    ts: TurnState,
    eventId: string,
    updates: Partial<MessageTimelineEvent>,
  ): boolean => {
    const event = getAssistantMessage(sessionId, ts)?.timelineEvents?.find(e => e.id === eventId)
    if (!event || event.type !== 'compaction') return false
    Object.assign(event, updates, {
      compaction: { ...event.compaction, ...updates.compaction },
    })
    return true
  }

  const completeRunningCompaction = (sessionId: string, ts: TurnState, patch?: CompactionMeta): boolean => {
    const events = getAssistantMessage(sessionId, ts)?.timelineEvents
    let hit = false
    for (const event of events ?? []) {
      if (event.type !== 'compaction' || event.status !== 'running') continue
      event.status = 'completed'
      if (patch) event.compaction = { ...event.compaction, ...patch }
      hit = true
    }
    return hit
  }

  return {
    getAssistantMessage,
    addTimelineEvent,
    updateTimelineEvent,
    ensureTextTimelineEvent,
    completeCurrentTextEvent,
    completeCurrentReasoningEvent,
    addToolTimelineEvent,
    hasRunningCompaction,
    finishCompactionEvent,
    patchCompactionEvent,
    completeRunningCompaction,
  }
}
