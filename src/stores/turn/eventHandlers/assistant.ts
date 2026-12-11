// src/stores/turn/eventHandlers/assistant.ts
// 助手消息域：assistant 完整帧的消费与卡片/时间线投影。

import type { TurnState } from '../types'
import { createUuid } from '@/utils/uuid'
import { recordAgentToolCall } from '@/services/teamTranscriptService'
import { isSyntheticApiErrorAssistant, normalizeEngineUsage, writeAssistantApiUsage } from './helpers'
import type { EngineAssistantPayload, EngineTextBlock, EngineThinkingBlock, EngineToolUseBlock, EventHandlerContext } from './types'

export function createAssistantHandlers(ctx: EventHandlerContext) {
  const {
    sink,
    timeline,
    streamingContents,
    logger,
    contextUsage,
    syncCardProjection,
    visibleBlock,
    scheduleContentPatch,
  } = ctx
  const {
    getAssistantMessage,
    addTimelineEvent,
    updateTimelineEvent,
    ensureTextTimelineEvent,
    completeCurrentTextEvent,
    addToolTimelineEvent,
  } = timeline

  const handleAssistant = (sessionId: string, ts: TurnState, assistant: EngineAssistantPayload) => {
    logger.info('ChatStore', `[${sessionId.slice(0, 8)}] assistant event received`)

    // Claude engine writes retry failures as synthetic assistant messages. They
    // are represented by the system api_retry event and must not become chat
    // content (the payload can contain the raw provider JSON error).
    if (isSyntheticApiErrorAssistant(assistant)) {
      logger.debug('ChatStore', `[${sessionId.slice(0, 8)}] ignored synthetic API error assistant message`)
      return
    }

    if (typeof assistant.message?.model === 'string' && assistant.message.model.trim()) {
      ts.model = assistant.message.model
    }

    const apiUsage = assistant.message?.usage
    // claude-code / OpenAI 适配层的 assistant 帧在 content_block_stop 就 yield 了消息，
    // 上面的 usage 是 message_start 的占位值（output_tokens=0、cache 为 0；兼容网关
    // 还会塞累计 prompt 数，远超窗口）。这类引擎的最终 usage 已在 stream 域从
    // message_delta 落账，assistant 帧只允许在流式帧缺位时兜底（如 pi 的 message_end）。
    if (apiUsage && !ts.streamUsageSeen) {
      const normalized = normalizeEngineUsage(apiUsage)
      const s = sink.get(sessionId)
      const msg = s?.messages.find(m => m.id === ts.assistantMessageId)
      // 仍要求本次调用已有输出 token：pi 的 message_start 帧先带一份全零 usage，
      // 那一刻落账会把芯片打回 0。
      if (msg && normalized && normalized.output_tokens > 0) {
        writeAssistantApiUsage(msg, normalized)
        try {
          // 真实 API usage 已到：撤掉压缩结束时的占位总量，快照回到按 usage 计算
          contextUsage.clearCompactionResult?.(sessionId)
          contextUsage.applyFallback(sessionId)
        } catch {
          // Non-fatal
        }
      }
    }

    if (assistant.message?.content) {
      const content = assistant.message.content
      if (Array.isArray(content)) {
        const hasExistingTimeline = !!getAssistantMessage(sessionId, ts)?.timelineEvents?.length

        if (!hasExistingTimeline) {
          for (const block of content) {
            if (block.type === 'text' && block.text) {
              completeCurrentTextEvent(sessionId, ts)
              const textEventId = ensureTextTimelineEvent(sessionId, ts)
              ts.accumulatedContent += block.text
              streamingContents.value.set(sessionId, ts.accumulatedContent)
              const msg = getAssistantMessage(sessionId, ts)
              // 上一个 text 事件已在上面收口，ensure 拿到的是新事件：本块从 block.text 起算，
              // 累计只用于整条消息的投影，不能跨块继承。
              ts.currentTextContent = block.text
              updateTimelineEvent(sessionId, ts, textEventId, {
                content: visibleBlock(ts, block.text),
                status: 'running'
              })
              if (msg) syncCardProjection(sessionId, ts, msg, false)
            } else if (block.type === 'thinking') {
              if (ts.streamingHandledThinking) continue
              const thinkingText = block.thinking || block.text || ''
              if (thinkingText) {
                completeCurrentTextEvent(sessionId, ts)
                const s = sink.get(sessionId)
                if (s) {
                  const msg = s.messages.find(m => m.id === ts.assistantMessageId)
                  if (msg) {
                    if (!msg.reasoning) {
                      msg.reasoning = { content: '', startTime: Date.now(), isExpanded: true }
                    }
                    ts.accumulatedReasoning += thinkingText
                    ts.currentReasoningContent += thinkingText
                    if (!ts.currentReasoningEventId) {
                      ts.currentReasoningEventId = createUuid()
                      addTimelineEvent(sessionId, ts, {
                        id: ts.currentReasoningEventId,
                        type: 'reasoning',
                        timestamp: msg.reasoning.startTime,
                        status: 'running',
                        content: ''
                      })
                    }
                    const reasoningEvent = msg.timelineEvents?.find(event => event.id === ts.currentReasoningEventId)
                    updateTimelineEvent(sessionId, ts, ts.currentReasoningEventId, {
                      content: reasoningEvent?.content || '',
                      status: 'completed'
                    })
                    if (!msg.reasoning.endTime) {
                      msg.reasoning.endTime = Date.now()
                      msg.reasoning.isExpanded = false
                    }
                    scheduleContentPatch(sessionId, ts)
                    ts.streamingHandledThinking = true
                  }
                }
              }
            } else if (block.type === 'tool_use' && block.id) {
              addToolTimelineEvent(sessionId, ts, block.id)
            }
          }

          if (ts.accumulatedContent) {
            const message = getAssistantMessage(sessionId, ts)
            const view = message
              ? syncCardProjection(sessionId, ts, message, false)
              : { content: ts.accumulatedContent, blockText: '' }
            sink.patchMessage(sessionId, ts.assistantMessageId, { content: view.content })
          }
        } else {
          const textContent = content
            .filter((c): c is EngineTextBlock => c.type === 'text')
            .map((c) => c.text || '')
            .join('')

          if (textContent && textContent.length > ts.accumulatedContent.length) {
            const deltaText = textContent.slice(ts.accumulatedContent.length)
            ts.accumulatedContent = textContent
            streamingContents.value.set(sessionId, ts.accumulatedContent)
            const previousEventId = ts.currentTextEventId
            const textEventId = ensureTextTimelineEvent(sessionId, ts)
            const msg = getAssistantMessage(sessionId, ts)
            // ensure 可能另起一个新事件（上一块已收口）：那种情况下本块原始文本只有增量
            ts.currentTextContent = textEventId === previousEventId
              ? `${ts.currentTextContent}${deltaText}`
              : deltaText
            const view = msg ? syncCardProjection(sessionId, ts, msg, false) : null
            updateTimelineEvent(sessionId, ts, textEventId, {
              content: view ? view.blockText : deltaText,
              status: 'running'
            })
            sink.patchMessage(sessionId, ts.assistantMessageId, { content: view ? view.content : textContent })
          }

          const reasoningContent = content
            .filter((c): c is EngineThinkingBlock => c.type === 'thinking')
            .map((c) => c.thinking || c.text || '')
            .join('')

          if (reasoningContent && !ts.streamingHandledThinking) {
            const s = sink.get(sessionId)
            if (s) {
              const msg = s.messages.find(m => m.id === ts.assistantMessageId)
              if (msg) {
                if (!msg.reasoning) {
                  msg.reasoning = { content: '', startTime: Date.now(), isExpanded: true }
                }
                msg.reasoning.content += reasoningContent
                if (!ts.currentReasoningEventId) {
                  ts.currentReasoningEventId = createUuid()
                  addTimelineEvent(sessionId, ts, {
                    id: ts.currentReasoningEventId,
                    type: 'reasoning',
                    timestamp: msg.reasoning.startTime,
                    status: 'running',
                    content: ''
                  })
                }
                const reasoningEvent = msg.timelineEvents?.find(event => event.id === ts.currentReasoningEventId)
                updateTimelineEvent(sessionId, ts, ts.currentReasoningEventId, {
                  content: `${reasoningEvent?.content || ''}${reasoningContent}`,
                  status: 'completed'
                })
                if (!msg.reasoning.endTime) {
                  msg.reasoning.endTime = Date.now()
                  msg.reasoning.isExpanded = false
                }
                ts.streamingHandledThinking = true
                sink.persist(sessionId)
              }
            }
          }
        }

        const toolUses = content.filter((c): c is EngineToolUseBlock => c.type === 'tool_use')
        for (const toolUse of toolUses) {
          const s = sink.get(sessionId)
          if (s) {
            const msg = s.messages.find(m => m.id === ts.assistantMessageId)
            if (msg) {
              const existingTool = msg.toolCalls?.find(tc => tc.id === toolUse.id)
              if (!existingTool) {
                msg.toolCalls = [...(msg.toolCalls || []), {
                  id: toolUse.id, name: toolUse.name, input: toolUse.input || {},
                  status: 'running', startTime: Date.now()
                }]
                recordAgentToolCall(s, msg.toolCalls[msg.toolCalls.length - 1])
                addToolTimelineEvent(sessionId, ts, toolUse.id)
                sink.persist(sessionId)
              } else if (toolUse.input && Object.keys(toolUse.input).length > 0 && msg.toolCalls) {
                // 流式期间可能只填充了部分 input，用完整数据覆盖
                const idx = msg.toolCalls.findIndex(tc => tc.id === toolUse.id)
                if (idx >= 0) {
                  const updatedToolCalls = [...msg.toolCalls]
                  updatedToolCalls[idx] = {
                    ...updatedToolCalls[idx],
                    input: toolUse.input
                  }
                  msg.toolCalls = updatedToolCalls
                  sink.persist(sessionId)
                }
              }
            }
          }
        }
      }
    }
  }

  return { handleAssistant }
}
