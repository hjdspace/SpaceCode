// @vitest-environment node
/**
 * 主进程侧的流式增量合并：逐 token 的 text/thinking/input_json delta 先合并再广播。
 *
 * 这里钉住的是「合并后与逐条消费等价」的三条前提：
 *  - 同一类型的连续增量合并成一条，载荷是原文拼接；
 *  - 任何非增量事件到达前必须先 flush，顺序不能反；
 *  - 类型切换（thinking → text）同样先 flush 前一段。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StreamDeltaCoalescer } from '../streamDeltaCoalescer'

function deltaEnvelope(delta: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { type: 'stream_event', ...extra, event: { type: 'content_block_delta', delta } }
}

const textDelta = (text: string, extra: Record<string, unknown> = {}) =>
  deltaEnvelope({ type: 'text_delta', text }, extra)

const thinkingDelta = (thinking: string) =>
  deltaEnvelope({ type: 'thinking_delta', thinking })

describe('StreamDeltaCoalescer', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('同一类型的连续增量合并成一条，载荷按原文拼接', () => {
    const emit = vi.fn()
    const coalescer = new StreamDeltaCoalescer(emit, 30)

    expect(coalescer.accept('s1', 'stream_event', textDelta('Hel'))).toBe(true)
    expect(coalescer.accept('s1', 'stream_event', textDelta('lo'))).toBe(true)
    expect(emit).not.toHaveBeenCalled()

    vi.advanceTimersByTime(30)

    expect(emit).toHaveBeenCalledTimes(1)
    const [sessionId, eventType, payload] = emit.mock.calls[0]
    expect(sessionId).toBe('s1')
    expect(eventType).toBe('stream_event')
    expect(payload).toEqual({
      type: 'stream_event',
      event: {
        type: 'content_block_delta',
        delta: { type: 'text_delta', text: 'Hello' },
      },
    })
  })

  it('保留最后一条事件的信封字段（uuid 等不被丢）', () => {
    const emit = vi.fn()
    const coalescer = new StreamDeltaCoalescer(emit, 30)

    coalescer.accept('s1', 'stream_event', textDelta('a', { uuid: 'u1', parent_tool_use_id: 'p1' }))
    coalescer.accept('s1', 'stream_event', textDelta('b', { uuid: 'u2' }))
    coalescer.flush('s1')

    const payload = emit.mock.calls[0][2] as Record<string, unknown>
    expect(payload.uuid).toBe('u2')
    expect(payload.event).toMatchObject({ delta: { text: 'ab' } })
  })

  it('非增量事件不能被合并，flush 后可立即派发', () => {
    const emit = vi.fn()
    const coalescer = new StreamDeltaCoalescer(emit, 30)

    coalescer.accept('s1', 'stream_event', textDelta('a'))
    expect(coalescer.accept('s1', 'result', { ok: true })).toBe(false)
    expect(coalescer.hasPending('s1')).toBe(true)

    coalescer.flush('s1')
    expect(emit).toHaveBeenCalledTimes(1)
    expect(coalescer.hasPending('s1')).toBe(false)
  })

  it('增量类型切换时先把上一段送出（thinking → text）', () => {
    const emit = vi.fn()
    const coalescer = new StreamDeltaCoalescer(emit, 30)

    coalescer.accept('s1', 'stream_event', thinkingDelta('想一下'))
    coalescer.accept('s1', 'stream_event', textDelta('答'))

    // thinking 段在类型切换时立即 flush，text 段仍等节流窗口
    expect(emit).toHaveBeenCalledTimes(1)
    expect((emit.mock.calls[0][2] as any).event.delta).toMatchObject({
      type: 'thinking_delta',
      thinking: '想一下',
    })

    vi.advanceTimersByTime(30)
    expect(emit).toHaveBeenCalledTimes(2)
  })

  it('input_json_delta 与 text 分开合并（不同会话互不影响）', () => {
    const emit = vi.fn()
    const coalescer = new StreamDeltaCoalescer(emit, 30)

    coalescer.accept('s1', 'stream_event', deltaEnvelope({ type: 'input_json_delta', partial_json: '{"a"' }))
    coalescer.accept('s1', 'stream_event', deltaEnvelope({ type: 'input_json_delta', partial_json: ':1}' }))
    coalescer.accept('s2', 'stream_event', textDelta('另一条会话'))

    vi.advanceTimersByTime(30)

    expect(emit).toHaveBeenCalledTimes(2)
    const bySession = new Map(emit.mock.calls.map(call => [call[0], call[2]]))
    expect((bySession.get('s1') as any).event.delta.partial_json).toBe('{"a":1}')
    expect((bySession.get('s2') as any).event.delta.text).toBe('另一条会话')
  })

  it('dispose 丢弃待发送增量且不再触发回调', () => {
    const emit = vi.fn()
    const coalescer = new StreamDeltaCoalescer(emit, 30)

    coalescer.accept('s1', 'stream_event', textDelta('a'))
    coalescer.dispose()
    vi.advanceTimersByTime(100)

    expect(emit).not.toHaveBeenCalled()
    expect(coalescer.hasPending()).toBe(false)
  })

  it('空文本/未知 delta 类型不进入合并队列', () => {
    const emit = vi.fn()
    const coalescer = new StreamDeltaCoalescer(emit, 30)

    expect(coalescer.accept('s1', 'stream_event', textDelta(''))).toBe(false)
    expect(coalescer.accept('s1', 'stream_event', deltaEnvelope({ type: 'tool_execution_delta' }))).toBe(false)
    expect(coalescer.hasPending()).toBe(false)
  })
})
