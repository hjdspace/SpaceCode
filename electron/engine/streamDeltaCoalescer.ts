/**
 * 主进程侧的流式增量合并器。
 *
 * SDK 的 stream_event 逐 token 到达（单会话每秒可达上百条）。渲染层虽然已按
 * 50ms 合并写回，但每条事件在此之前仍要经历一次 webContents.send 的结构化
 * 克隆，并广播给所有窗口 —— 多会话并行时这部分是主进程与各渲染进程的纯浪费。
 *
 * 只合并「追加语义」的三类 delta（text / thinking / input_json）：它们在同一
 * 内容块内只做字符串拼接，合并结果与逐条消费等价。任何其他事件到达、或会话
 * 空闲/退出时先 flush，保证渲染层看到的顺序与原文不变；合并后的事件复用最后
 * 一条事件的信封（uuid / parent_tool_use_id 等未知字段不会被丢掉）。
 */

export const STREAM_DELTA_COALESCE_MS = 30

type CoalescableDeltaType = 'text_delta' | 'thinking_delta' | 'input_json_delta'

/** 增量类型 → 载荷字段名 */
const DELTA_FIELD: Record<CoalescableDeltaType, string> = {
  text_delta: 'text',
  thinking_delta: 'thinking',
  input_json_delta: 'partial_json',
}

interface PendingDelta {
  deltaType: CoalescableDeltaType
  text: string
  /** 最后一条事件的原始信封（SDKMessage 或 { event } 包装） */
  envelope: Record<string, unknown>
  /** 最后一条事件的 event 对象 */
  event: Record<string, unknown>
  hasEnvelope: boolean
  timer: ReturnType<typeof setTimeout> | null
}

export type StreamDeltaEmitter = (sessionId: string, eventType: string, data: unknown) => void

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null
}

export class StreamDeltaCoalescer {
  private pending = new Map<string, PendingDelta>()

  constructor(
    private readonly emit: StreamDeltaEmitter,
    private readonly intervalMs: number = STREAM_DELTA_COALESCE_MS,
  ) {}

  /**
   * 尝试把一条事件并入待发送队列。
   * @returns true = 已被合并，调用方不要再派发；false = 不是可合并的增量，
   *          调用方应先 flush(sessionId) 再派发该事件。
   */
  accept(sessionId: string, eventType: string, data: unknown): boolean {
    if (eventType !== 'stream_event') return false
    const envelope = asRecord(data)
    if (!envelope) return false
    const inner = asRecord(envelope.event)
    const event = inner ?? envelope
    if (event.type !== 'content_block_delta') return false
    const delta = asRecord(event.delta)
    if (!delta) return false
    const deltaType = delta.type
    if (deltaType !== 'text_delta' && deltaType !== 'thinking_delta' && deltaType !== 'input_json_delta') {
      return false
    }
    const text = delta[DELTA_FIELD[deltaType]]
    if (typeof text !== 'string' || text.length === 0) return false

    const existing = this.pending.get(sessionId)
    if (existing && existing.deltaType !== deltaType) {
      // 类型切换（如 thinking → text）必须先把前一段送出去，保持顺序
      this.flush(sessionId)
    }

    const current = this.pending.get(sessionId)
    if (current) {
      current.text += text
      current.envelope = envelope
      current.event = event
      return true
    }

    const entry: PendingDelta = {
      deltaType,
      text,
      envelope,
      event,
      hasEnvelope: inner !== null,
      timer: null,
    }
    entry.timer = setTimeout(() => this.flush(sessionId), this.intervalMs)
    entry.timer.unref?.()
    this.pending.set(sessionId, entry)
    return true
  }

  /** 把某会话已合并的增量立刻派发出去。 */
  flush(sessionId: string): void {
    const entry = this.pending.get(sessionId)
    if (!entry) return
    if (entry.timer) clearTimeout(entry.timer)
    this.pending.delete(sessionId)

    const mergedDelta = { ...asRecord(entry.event.delta), [DELTA_FIELD[entry.deltaType]]: entry.text }
    const mergedEvent = { ...entry.event, delta: mergedDelta }
    const payload = entry.hasEnvelope ? { ...entry.envelope, event: mergedEvent } : mergedEvent
    this.emit(sessionId, 'stream_event', payload)
  }

  flushAll(): void {
    for (const sessionId of [...this.pending.keys()]) {
      this.flush(sessionId)
    }
  }

  /** 丢弃某会话待发送的增量（会话被显式终止/重建，尾部文本已无意义）。 */
  discard(sessionId: string): void {
    const entry = this.pending.get(sessionId)
    if (!entry) return
    if (entry.timer) clearTimeout(entry.timer)
    this.pending.delete(sessionId)
  }

  /** 丢弃所有待发送增量（进程退出/应用关闭时不再需要补发）。 */
  dispose(): void {
    for (const entry of this.pending.values()) {
      if (entry.timer) clearTimeout(entry.timer)
    }
    this.pending.clear()
  }

  /** 是否有待发送的增量（测试/诊断用）。 */
  hasPending(sessionId?: string): boolean {
    return sessionId === undefined ? this.pending.size > 0 : this.pending.has(sessionId)
  }
}
