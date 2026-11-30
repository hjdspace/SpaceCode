/**
 * EngineTranslator — Translate engine events to ServerMessage format
 *
 * Converts UnifiedEngineEvent types from the IEngine abstraction
 * into the ServerMessage protocol that IM adapters understand.
 */

import type { ServerMessage, TokenUsage } from '../im/adapters/common/types'
import type { UnifiedEngineEvent } from '../engine/engines/types'

/**
 * 引擎事件负载的最小读取形状：字段随 UnifiedEngineEvent.type 而定、均可选；
 * 负载由引擎透传不改写，这里只读。引擎各版本的 wire 字段类型不可考，
 * 个别不确定字段经调用处显式断言收窄。
 */
type EngineEventPayload = {
  event?: EngineEventPayload
  message?: { content?: unknown; [key: string]: unknown }
  content_block?: { type?: string; name?: string; id?: string }
  delta?: { type?: string; text?: string; partial_json?: string }
  content?: unknown
  tool_use_id?: string
  is_error?: unknown
  result?: unknown
  requestId?: string
  request_id?: string
  toolName?: string
  tool_name?: string
  input?: unknown
  description?: string
  usage?: {
    input_tokens?: number
    output_tokens?: number
    cache_read_input_tokens?: number
    cache_creation_input_tokens?: number
  }
  subtype?: string
  detail?: string
  code?: string
  reason?: string
  retryable?: boolean
  attempt?: number
  maxRetries?: number
  retryDelayMs?: number
  [key: string]: unknown
}

/**
 * Translate a UnifiedEngineEvent into zero or more ServerMessages.
 * Returns an array because some engine events map to multiple protocol messages.
 */
export function translateEngineEvent(event: UnifiedEngineEvent): ServerMessage[] {
  const { type } = event
  // type-assertion: 负载由引擎透传，形状随 type 而定；按上面的可空记录读取
  const data = event.data as EngineEventPayload
  const messages: ServerMessage[] = []

  switch (type) {
    case 'stream_event': {
      const streamEvent = data?.event ?? data
      const streamType = streamEvent?.type
      if (streamType === 'message_start') {
        messages.push({ type: 'status', state: 'thinking' })
      } else if (streamType === 'content_block_start') {
        const blockType = streamEvent?.content_block?.type
        if (blockType === 'text') {
          messages.push({ type: 'content_start', blockType: 'text' })
        } else if (blockType === 'tool_use') {
          messages.push({
            type: 'content_start',
            blockType: 'tool_use',
            toolName: streamEvent?.content_block?.name,
            toolUseId: streamEvent?.content_block?.id,
          })
        }
      } else if (streamType === 'content_block_delta') {
        const delta = streamEvent?.delta
        if (delta?.type === 'text_delta' && delta.text) {
          messages.push({ type: 'content_delta', text: delta.text })
        } else if (delta?.type === 'input_json_delta' && delta.partial_json) {
          messages.push({ type: 'content_delta', toolInput: delta.partial_json })
        }
      } else if (streamType === 'content_block_stop') {
        // No action needed — tool_use_complete comes from assistant message
      }
      break
    }

    case 'assistant': {
      const content = data?.message?.content
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === 'tool_use') {
            messages.push({
              type: 'tool_use_complete',
              toolName: block.name,
              toolUseId: block.id,
              input: block.input,
            })
          }
        }
      }
      break
    }

    case 'tool_result': {
      messages.push({
        type: 'tool_result',
        toolUseId: data?.tool_use_id ?? '',
        content: typeof data?.content === 'string' ? data.content : JSON.stringify(data?.content ?? ''),
        isError: (data?.is_error ?? false) as boolean,
      })
      break
    }

    case 'permission_request': {
      messages.push({
        type: 'permission_request',
        requestId: data?.requestId ?? data?.request_id ?? '',
        toolName: data?.toolName ?? data?.tool_name ?? '',
        // type-assertion: input 是引擎透传的 tool 入参对象
        input: (data?.input ?? {}) as Record<string, unknown>,
        description: data?.description,
      })
      break
    }

    case 'permission_request_cancelled': {
      // Permission request was cancelled (e.g., tool completed without response)
      // No specific ServerMessage type — adapter should clear pending state
      break
    }

    case 'result': {
      if (data?.is_error) {
        messages.push({
          type: 'error',
          message: typeof data.result === 'string' ? data.result : 'Engine request failed',
          code: 'ENGINE_RESULT_ERROR',
          retryable: false,
        })
        messages.push({ type: 'status', state: 'idle' })
        break
      }

      const usage: TokenUsage = {
        inputTokens: data?.usage?.input_tokens ?? 0,
        outputTokens: data?.usage?.output_tokens ?? 0,
      }
      if (data?.usage?.cache_read_input_tokens) {
        usage.cacheReadInputTokens = data.usage.cache_read_input_tokens
      }
      if (data?.usage?.cache_creation_input_tokens) {
        usage.cacheCreationInputTokens = data.usage.cache_creation_input_tokens
      }
      messages.push({ type: 'message_complete', usage })
      messages.push({ type: 'status', state: 'idle' })
      break
    }

    case 'system': {
      const subtype = data?.subtype
      if (subtype === 'compact') {
        messages.push({ type: 'status', state: 'compacting' })
      }
      break
    }

    case 'error': {
      // 拦截类错误带 reason + detail（issue #55）：IM 侧没有 i18n，给原始 detail 保底。
      messages.push({
        type: 'error',
        // type-assertion: error 帧的 message 字段实际是字符串（reason/detail 兜底在同排）
        message: typeof data === 'string' ? data : ((data?.message as string | undefined) ?? data?.detail ?? 'Unknown error'),
        code: data?.code ?? data?.reason ?? 'UNKNOWN',
        retryable: data?.retryable,
      })
      break
    }

    case 'api_retry': {
      messages.push({
        type: 'api_retry',
        attempt: data?.attempt ?? 0,
        maxRetries: data?.maxRetries ?? 0,
        retryDelayMs: data?.retryDelayMs ?? 0,
      })
      break
    }

    case 'user': {
      // Tool results may come as user messages — already handled by tool_result
      break
    }

    case 'exit': {
      messages.push({ type: 'status', state: 'idle' })
      break
    }

    case 'log': {
      // Internal log — not forwarded to adapter
      break
    }

    default: {
      // Unknown event type — ignore
      break
    }
  }

  return messages
}
