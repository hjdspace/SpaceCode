// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { translateEngineEvent } from '../engineTranslator'
import type { ServerMessage } from '../../im/adapters/common/types'
import type { UnifiedEngineEvent } from '../../engine/engines/types'

function ev(type: UnifiedEngineEvent['type'], data: unknown): UnifiedEngineEvent {
  return { sessionId: 's1', type, data }
}

describe('translateEngineEvent', () => {
  describe('stream_event', () => {
    it('message_start 映射为 thinking 状态', () => {
      expect(
        translateEngineEvent(ev('stream_event', { event: { type: 'message_start' } })),
      ).toEqual<ServerMessage[]>([{ type: 'status', state: 'thinking' }])
    })

    it('负载平铺（无 event 包裹）时同样识别 message_start', () => {
      expect(translateEngineEvent(ev('stream_event', { type: 'message_start' }))).toEqual<
        ServerMessage[]
      >([{ type: 'status', state: 'thinking' }])
    })

    it('content_block_start 文本块映射为 text 内容开始', () => {
      expect(
        translateEngineEvent(
          ev('stream_event', {
            event: { type: 'content_block_start', content_block: { type: 'text' } },
          }),
        ),
      ).toEqual<ServerMessage[]>([{ type: 'content_start', blockType: 'text' }])
    })

    it('content_block_start 工具块映射为 tool_use 内容开始（带名称与 id）', () => {
      expect(
        translateEngineEvent(
          ev('stream_event', {
            event: {
              type: 'content_block_start',
              content_block: { type: 'tool_use', name: 'Bash', id: 'toolu_1' },
            },
          }),
        ),
      ).toEqual<ServerMessage[]>([
        { type: 'content_start', blockType: 'tool_use', toolName: 'Bash', toolUseId: 'toolu_1' },
      ])
    })

    it('content_block_start 未知块类型不产出消息', () => {
      expect(
        translateEngineEvent(
          ev('stream_event', {
            event: { type: 'content_block_start', content_block: { type: 'thinking' } },
          }),
        ),
      ).toEqual<ServerMessage[]>([])
    })

    it('text_delta 映射为文本增量', () => {
      expect(
        translateEngineEvent(
          ev('stream_event', {
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '你好' } },
          }),
        ),
      ).toEqual<ServerMessage[]>([{ type: 'content_delta', text: '你好' }])
    })

    it('text_delta 空文本被丢弃', () => {
      expect(
        translateEngineEvent(
          ev('stream_event', {
            event: { type: 'content_block_delta', delta: { type: 'text_delta', text: '' } },
          }),
        ),
      ).toEqual<ServerMessage[]>([])
    })

    it('input_json_delta 映射为工具输入增量', () => {
      expect(
        translateEngineEvent(
          ev('stream_event', {
            event: {
              type: 'content_block_delta',
              delta: { type: 'input_json_delta', partial_json: '{"command":"ls"' },
            },
          }),
        ),
      ).toEqual<ServerMessage[]>([{ type: 'content_delta', toolInput: '{"command":"ls"' }])
    })

    it('content_block_stop 与未知流事件类型不产出消息', () => {
      expect(
        translateEngineEvent(ev('stream_event', { event: { type: 'content_block_stop' } })),
      ).toEqual<ServerMessage[]>([])
      expect(
        translateEngineEvent(ev('stream_event', { event: { type: 'whatever' } })),
      ).toEqual<ServerMessage[]>([])
    })

    it('data 缺失时不抛错且不产出消息', () => {
      expect(translateEngineEvent(ev('stream_event', undefined))).toEqual<ServerMessage[]>([])
    })
  })

  describe('assistant', () => {
    it('content 数组中的 tool_use 块映射为 tool_use_complete', () => {
      expect(
        translateEngineEvent(
          ev('assistant', {
            message: {
              content: [
                { type: 'text', text: '我来看一下' },
                { type: 'tool_use', name: 'Read', id: 'toolu_2', input: { path: 'a.ts' } },
              ],
            },
          }),
        ),
      ).toEqual<ServerMessage[]>([
        { type: 'tool_use_complete', toolName: 'Read', toolUseId: 'toolu_2', input: { path: 'a.ts' } },
      ])
    })

    it('content 数组只有文本块时不产出消息', () => {
      expect(
        translateEngineEvent(ev('assistant', { message: { content: [{ type: 'text', text: '好' }] } })),
      ).toEqual<ServerMessage[]>([])
    })

    it('content 不是数组时不产出消息', () => {
      expect(translateEngineEvent(ev('assistant', { message: { content: '纯文本' } }))).toEqual<
        ServerMessage[]
      >([])
    })
  })

  describe('tool_result', () => {
    it('字符串 content 原样透传', () => {
      expect(translateEngineEvent(ev('tool_result', { tool_use_id: 'tu', content: '执行完成' }))).toEqual<
        ServerMessage[]
      >([{ type: 'tool_result', toolUseId: 'tu', content: '执行完成', isError: false }])
    })

    it('对象 content 序列化为 JSON', () => {
      expect(
        translateEngineEvent(ev('tool_result', { tool_use_id: 'tu', content: { ok: true, n: 1 } })),
      ).toEqual<ServerMessage[]>([
        { type: 'tool_result', toolUseId: 'tu', content: '{"ok":true,"n":1}', isError: false },
      ])
    })

    it('content 缺失时序列化为空字符串字面量', () => {
      expect(translateEngineEvent(ev('tool_result', { tool_use_id: 'tu' }))).toEqual<ServerMessage[]>([
        { type: 'tool_result', toolUseId: 'tu', content: '""', isError: false },
      ])
    })

    it('is_error 透传为 true', () => {
      expect(
        translateEngineEvent(ev('tool_result', { tool_use_id: 'tu', content: 'x', is_error: true })),
      ).toEqual<ServerMessage[]>([
        { type: 'tool_result', toolUseId: 'tu', content: 'x', isError: true },
      ])
    })
  })

  describe('permission_request', () => {
    it('camelCase 字段完整透传（含 description）', () => {
      expect(
        translateEngineEvent(
          ev('permission_request', {
            requestId: 'req-1',
            toolName: 'Bash',
            input: { command: 'rm -rf /tmp/x' },
            description: '删除临时目录',
          }),
        ),
      ).toEqual<ServerMessage[]>([
        {
          type: 'permission_request',
          requestId: 'req-1',
          toolName: 'Bash',
          input: { command: 'rm -rf /tmp/x' },
          description: '删除临时目录',
        },
      ])
    })

    it('snake_case 字段（request_id / tool_name）作为兜底', () => {
      expect(
        translateEngineEvent(
          ev('permission_request', { request_id: 'req-2', tool_name: 'Edit', input: { file: 'a' } }),
        ),
      ).toEqual<ServerMessage[]>([
        {
          type: 'permission_request',
          requestId: 'req-2',
          toolName: 'Edit',
          input: { file: 'a' },
          description: undefined,
        },
      ])
    })

    it('字段全缺时落到空字符串与空对象', () => {
      expect(translateEngineEvent(ev('permission_request', {}))).toEqual<ServerMessage[]>([
        { type: 'permission_request', requestId: '', toolName: '', input: {} },
      ])
    })
  })

  it('permission_request_cancelled 不产出消息', () => {
    expect(translateEngineEvent(ev('permission_request_cancelled', {}))).toEqual<ServerMessage[]>([])
  })

  describe('result', () => {
    it('is_error 时产出 error + idle 两条', () => {
      expect(translateEngineEvent(ev('result', { is_error: true, result: '配额超限' }))).toEqual<
        ServerMessage[]
      >([
        { type: 'error', message: '配额超限', code: 'ENGINE_RESULT_ERROR', retryable: false },
        { type: 'status', state: 'idle' },
      ])
    })

    it('is_error 且 result 非字符串时用固定兜底文案', () => {
      expect(translateEngineEvent(ev('result', { is_error: true, result: 42 }))).toEqual<
        ServerMessage[]
      >([
        { type: 'error', message: 'Engine request failed', code: 'ENGINE_RESULT_ERROR', retryable: false },
        { type: 'status', state: 'idle' },
      ])
    })

    it('成功回合产出 message_complete + idle，用量字段完整映射', () => {
      expect(
        translateEngineEvent(
          ev('result', {
            usage: {
              input_tokens: 100,
              output_tokens: 50,
              cache_read_input_tokens: 700,
              cache_creation_input_tokens: 30,
            },
          }),
        ),
      ).toEqual<ServerMessage[]>([
        {
          type: 'message_complete',
          usage: {
            inputTokens: 100,
            outputTokens: 50,
            cacheReadInputTokens: 700,
            cacheCreationInputTokens: 30,
          },
        },
        { type: 'status', state: 'idle' },
      ])
    })

    it('成功回合缺 usage 时用量为 0', () => {
      expect(translateEngineEvent(ev('result', {}))).toEqual<ServerMessage[]>([
        { type: 'message_complete', usage: { inputTokens: 0, outputTokens: 0 } },
        { type: 'status', state: 'idle' },
      ])
    })

    it('只有 cache_read 时 cache_creation 不出现在用量里', () => {
      const messages = translateEngineEvent(
        ev('result', { usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 9 } }),
      )
      expect(messages[0]).toEqual({
        type: 'message_complete',
        usage: { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 9 },
      })
    })
  })

  describe('system', () => {
    it('subtype=compact 映射为 compacting 状态', () => {
      expect(translateEngineEvent(ev('system', { subtype: 'compact' }))).toEqual<ServerMessage[]>([
        { type: 'status', state: 'compacting' },
      ])
    })

    it('其他 subtype 不产出消息', () => {
      expect(translateEngineEvent(ev('system', { subtype: 'init' }))).toEqual<ServerMessage[]>([])
      expect(translateEngineEvent(ev('system', {}))).toEqual<ServerMessage[]>([])
    })
  })

  describe('error', () => {
    it('负载是字符串时直接作为 message，code 落到 UNKNOWN', () => {
      expect(translateEngineEvent(ev('error', '连接中断'))).toEqual<ServerMessage[]>([
        { type: 'error', message: '连接中断', code: 'UNKNOWN', retryable: undefined },
      ])
    })

    it('对象负载优先取 message，code 取 code 字段，retryable 透传', () => {
      expect(
        translateEngineEvent(ev('error', { message: '超时', code: 'E_TIMEOUT', retryable: true })),
      ).toEqual<ServerMessage[]>([{ type: 'error', message: '超时', code: 'E_TIMEOUT', retryable: true }])
    })

    it('无 message 时退到 detail，code 退到 reason', () => {
      expect(translateEngineEvent(ev('error', { detail: '细节', reason: 'rate_limited' }))).toEqual<
        ServerMessage[]
      >([{ type: 'error', message: '细节', code: 'rate_limited', retryable: undefined }])
    })

    it('message 与 detail 全缺时用 Unknown error 兜底', () => {
      expect(translateEngineEvent(ev('error', { code: 'X' }))).toEqual<ServerMessage[]>([
        { type: 'error', message: 'Unknown error', code: 'X', retryable: undefined },
      ])
    })
  })

  it('api_retry 字段完整透传', () => {
    expect(
      translateEngineEvent(ev('api_retry', { attempt: 2, maxRetries: 5, retryDelayMs: 1500 })),
    ).toEqual<ServerMessage[]>([{ type: 'api_retry', attempt: 2, maxRetries: 5, retryDelayMs: 1500 }])
  })

  it('api_retry 字段缺失时落到 0', () => {
    expect(translateEngineEvent(ev('api_retry', {}))).toEqual<ServerMessage[]>([
      { type: 'api_retry', attempt: 0, maxRetries: 0, retryDelayMs: 0 },
    ])
  })

  it('user 与 log 不转发给适配器', () => {
    expect(translateEngineEvent(ev('user', { content: 'hi' }))).toEqual<ServerMessage[]>([])
    expect(translateEngineEvent(ev('log', { line: 'debug' }))).toEqual<ServerMessage[]>([])
  })

  it('exit 映射为 idle 状态', () => {
    expect(translateEngineEvent(ev('exit', {}))).toEqual<ServerMessage[]>([{ type: 'status', state: 'idle' }])
  })

  it('未知事件类型忽略', () => {
    expect(translateEngineEvent(ev('suspended', {}))).toEqual<ServerMessage[]>([])
    expect(translateEngineEvent(ev('compact', {}))).toEqual<ServerMessage[]>([])
  })
})
