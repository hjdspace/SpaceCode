/**
 * 主进程上下文用量追踪器（issue #166）。
 *
 * 按会话记录最近一次真实 usage、窗口大小与压缩生命周期；回合结束判断自动压缩，
 * 发送消息前按字数预测是否先压。所有外部能力（发命令、会话忙碌判定、计时器、
 * 状态广播）都从构造参数注入 —— 测试不需要起引擎，也不需要假造引擎实现。
 */
import {
  CONTEXT_COMPACTION_TIMEOUT_MS,
  computeUsagePercentage,
  estimateTokensFromText,
  normalizeRuntimeUsage,
  usageFillTokens,
  type ContextApiUsage,
  type ContextCompactionRuntimeState,
  type ContextCompactionTrigger,
  type ContextUsageRuntimeState,
  type RawRuntimeUsage,
} from '@/shared/contextUsage'
import { getContextWindowForModel, getMaxOutputTokensForModel } from '@/utils/contextUsage'
import { parseCompactDisplayTokens } from '@/utils/compactDisplay'
import {
  createCompactionGuard,
  decideAutoCompaction,
  decidePredictiveCompaction,
  markTriggered,
  noteCompactionFailure,
  noteCompactionSuccess,
  noteUsage,
  type CompactionGuard,
} from './contextUsagePolicy'

export type ManualCompactReason = 'busy' | 'already-running' | 'not-started' | 'failed'

export type ManualCompactResult =
  | { ok: true }
  | { ok: false; reason: ManualCompactReason }

export interface ContextUsageTrackerOptions {
  /** 向引擎发压缩命令（受控命令，不是渲染层伪造的 /compact 文本）。 */
  sendCompact: (sessionId: string) => Promise<void>
  /** 回合进行中（active / starting）：手动压缩必须被拒绝。 */
  isSessionRunning: (sessionId: string) => boolean
  /** 引擎是否还持有这条会话。 */
  hasSession: (sessionId: string) => boolean
  onState: (state: ContextUsageRuntimeState) => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (handle: unknown) => void
  warn?: (message: string) => void
}

interface SessionRecord {
  sessionId: string
  model: string
  contextWindow: number
  totalTokens: number
  isEstimated: boolean
  updatedAt: number
  guard: CompactionGuard
  compaction: ContextCompactionRuntimeState
  pendingUsage: ContextApiUsage | null
  streamUsageSeen: boolean
  timer: unknown
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : null
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function normalizeUsage(value: unknown): ContextApiUsage | null {
  return normalizeRuntimeUsage(asRecord(value) as RawRuntimeUsage | null)
}

/**
 * 合并同一 API 调用的两次 usage 帧：message_start 给输入侧，message_delta 给最终值。
 *
 * message_delta 报出正数的字段就是最终口径，必须覆盖 message_start —— 后者只是占位：
 * 兼容网关的代理层会按 chars/4 估算把整个 prompt 塞进 input_tokens（实测 1.01M vs 真实
 * 20.9k+642.6k 缓存）。原先逐字段取 Math.max 会让估算值赢下真实值，再经
 * getContextFillFromApiUsage 的嵌套口径判据误判，芯片直接顶到窗口 100%、还误触发自动压缩。
 * 字段保持「新值为正才覆盖」的语义：message_delta 对这些字段会发显式 0。
 */
function mergeUsage(base: ContextApiUsage, delta: ContextApiUsage): ContextApiUsage {
  const keepPositive = (next: number, prev: number): number => (next > 0 ? next : prev)
  return {
    input_tokens: keepPositive(delta.input_tokens, base.input_tokens),
    output_tokens: keepPositive(delta.output_tokens, base.output_tokens),
    cache_read_input_tokens: keepPositive(delta.cache_read_input_tokens, base.cache_read_input_tokens),
    cache_creation_input_tokens: keepPositive(
      delta.cache_creation_input_tokens,
      base.cache_creation_input_tokens,
    ),
  }
}

export class ContextUsageTracker {
  private readonly sessions = new Map<string, SessionRecord>()
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => unknown
  private readonly clearTimer: (handle: unknown) => void

  constructor(private readonly deps: ContextUsageTrackerOptions) {
    this.now = deps.now ?? (() => Date.now())
    this.setTimer = deps.setTimer ?? ((fn, ms) => {
      const handle = setTimeout(fn, ms)
      const unref = (handle as { unref?: () => void }).unref
      if (typeof unref === 'function') unref.call(handle)
      return handle
    })
    this.clearTimer = deps.clearTimer ?? ((handle) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  }

  /** 会话启动：记录模型与窗口（窗口覆盖来自用户设置，已由调用方解析）。 */
  noteSessionStart(
    sessionId: string,
    info: { model?: string; contextWindow?: number },
  ): void {
    const model = info.model?.trim() ?? ''
    const contextWindow = info.contextWindow && info.contextWindow > 0
      ? info.contextWindow
      : getContextWindowForModel(model)
    const existing = this.sessions.get(sessionId)
    if (existing) {
      if (model) existing.model = model
      existing.contextWindow = contextWindow
      existing.updatedAt = this.now()
      this.emit(existing)
      return
    }
    const record = this.createRecord(sessionId, model, contextWindow)
    this.sessions.set(sessionId, record)
    this.emit(record)
  }

  /** 引擎路由事件入口；认不出的事件直接忽略。 */
  handleEvent(sessionId: string, eventType: string, data: unknown): void {
    const record = this.ensureRecord(sessionId)
    switch (eventType) {
      case 'stream_event':
        this.handleStreamEvent(record, data)
        return
      case 'assistant':
        this.handleAssistant(record, data)
        return
      case 'result':
        record.streamUsageSeen = false
        this.evaluateAutoCompaction(record)
        return
      case 'system':
        this.handleSystem(record, data)
        return
      case 'user':
        this.handleUser(record, data)
        return
      case 'exit':
        this.handleExit(record)
        return
      default:
        return
    }
  }

  /**
   * 发送消息前跑一次预测式判定：当前占用 + 本条消息的估算输入超过 80% 就先压。
   * 用户自己发的斜杠命令不在此列（手动 /compact 会自己走完整流程）。
   */
  async noteUserMessage(sessionId: string, content: string): Promise<void> {
    if (!content || content.trimStart().startsWith('/')) return
    const record = this.sessions.get(sessionId)
    if (!record || record.compaction.status === 'running') return
    const decision = decidePredictiveCompaction(
      record.guard,
      record.totalTokens,
      estimateTokensFromText(content),
      record.contextWindow,
    )
    if (!decision.compact) return
    await this.startCompaction(record, decision.trigger)
  }

  /** 手动压缩：忙碌 / 已在压缩 / 会话不存在都给明确原因。 */
  async compactManually(sessionId: string): Promise<ManualCompactResult> {
    const record = this.sessions.get(sessionId)
    if (record?.compaction.status === 'running') return { ok: false, reason: 'already-running' }
    if (this.deps.isSessionRunning(sessionId)) return { ok: false, reason: 'busy' }
    if (!this.deps.hasSession(sessionId)) return { ok: false, reason: 'not-started' }
    const target = record ?? this.ensureRecord(sessionId)
    const started = await this.startCompaction(target, 'manual')
    return started ? { ok: true } : { ok: false, reason: 'failed' }
  }

  getState(sessionId: string): ContextUsageRuntimeState | null {
    const record = this.sessions.get(sessionId)
    return record ? this.toWireState(record) : null
  }

  getStates(): ContextUsageRuntimeState[] {
    return Array.from(this.sessions.values(), record => this.toWireState(record))
  }

  dispose(): void {
    for (const record of this.sessions.values()) {
      this.clearTimerFor(record)
    }
    this.sessions.clear()
  }

  private createRecord(sessionId: string, model: string, contextWindow: number): SessionRecord {
    return {
      sessionId,
      model,
      contextWindow,
      totalTokens: 0,
      isEstimated: true,
      updatedAt: this.now(),
      guard: createCompactionGuard(),
      compaction: {
        status: 'idle',
        consecutiveFailures: 0,
        consecutiveIneffective: 0,
        updatedAt: this.now(),
      },
      pendingUsage: null,
      streamUsageSeen: false,
      timer: null,
    }
  }

  private ensureRecord(sessionId: string): SessionRecord {
    const existing = this.sessions.get(sessionId)
    if (existing) return existing
    const record = this.createRecord(sessionId, '', getContextWindowForModel(''))
    this.sessions.set(sessionId, record)
    return record
  }

  private handleStreamEvent(record: SessionRecord, data: unknown): void {
    const payload = asRecord(data)
    if (!payload) return
    const event = asRecord(payload.event) ?? payload
    if (event.type === 'message_start') {
      const message = asRecord(event.message)
      const model = typeof message?.model === 'string' ? message.model.trim() : ''
      if (model) record.model = model
      record.streamUsageSeen = true
      record.pendingUsage = normalizeUsage(message?.usage)
      return
    }
    if (event.type === 'message_delta') {
      const delta = normalizeUsage(event.usage)
      if (!delta) return
      const merged = record.pendingUsage ? mergeUsage(record.pendingUsage, delta) : delta
      record.pendingUsage = merged
      this.recordUsage(record, merged)
    }
  }

  private handleAssistant(record: SessionRecord, data: unknown): void {
    const message = asRecord(asRecord(data)?.message)
    if (!message) return
    const model = typeof message.model === 'string' ? message.model.trim() : ''
    if (model) record.model = model
    // assistant 帧的 usage 是 message_start 的占位值；流式口径已经落过账时不再覆盖。
    if (record.streamUsageSeen) return
    const usage = normalizeUsage(message.usage)
    if (!usage || usage.output_tokens <= 0) return
    this.recordUsage(record, usage)
  }

  private handleSystem(record: SessionRecord, data: unknown): void {
    const payload = asRecord(data)
    if (!payload) return
    // 同一 subtype 还承担权限模式广播；那不是压缩信号。
    if (payload.permissionMode) return
    switch (payload.subtype) {
      case 'status':
        if (payload.status === 'compacting') {
          this.markExternalCompaction(record)
        } else if (record.compaction.status === 'running') {
          // status 结束但还没等到 boundary：先按完成收口，boundary 之后可再校正总量。
          this.completeCompaction(record, null)
        }
        return
      case 'compact_boundary': {
        const meta = asRecord(payload.compact_metadata)
        this.completeCompaction(record, numberOrNull(meta?.post_tokens))
        return
      }
      case 'compaction_start':
        this.markExternalCompaction(record)
        return
      case 'compaction_end': {
        const errorMessage = typeof payload.errorMessage === 'string' ? payload.errorMessage : ''
        if (payload.aborted === true || errorMessage) {
          if (record.compaction.status === 'running') {
            this.failCompaction(record, errorMessage || 'aborted')
          }
          return
        }
        this.completeCompaction(record, numberOrNull(payload.estimatedTokensAfter))
        return
      }
      default:
        return
    }
  }

  /**
   * claude-code 把 `/compact` 的结果写在 user 帧的回显里：
   * `<local-command-stdout>… Context: ~150k → ~32k tokens` 是压缩后的唯一可靠来源
   * （compact_boundary 只带 pre_tokens），失败则走 `<local-command-stderr>`。
   */
  private handleUser(record: SessionRecord, data: unknown): void {
    const content = asRecord(asRecord(data)?.message)?.content
    if (typeof content !== 'string' || !content) return
    if (content.includes('local-command-stderr')) {
      if (record.compaction.status !== 'running') return
      const errorMessage = content.replace(/<[^>]+>/g, ' ').trim() || 'compaction failed'
      this.failCompaction(record, errorMessage)
      return
    }
    if (!content.includes('local-command-stdout') || !content.includes('Context:')) return
    const parsed = parseCompactDisplayTokens(content)
    if (parsed?.postTokens == null) return
    this.completeCompaction(record, parsed.postTokens)
  }

  private handleExit(record: SessionRecord): void {
    if (record.compaction.status !== 'running') {
      this.clearTimerFor(record)
      return
    }
    this.failCompaction(record, 'process exited')
  }

  private recordUsage(record: SessionRecord, usage: ContextApiUsage): void {
    const total = usageFillTokens(usage)
    if (total <= 0) return
    // 单次调用的上下文占用不可能超过「窗口 + 本次输出上限」：prompt 本身受窗口约束，
    // 多出来的只有本次生成的 output。超过这个上限的样本是坏的（兼容网关把累计 prompt
    // 数塞进 input_tokens），采信它会让芯片钉在 100% 并误触发自动压缩 —— 跳过这一帧，
    // 保留上一次可信读数。
    const maxPlausibleFill = record.contextWindow + getMaxOutputTokensForModel(record.model)
    if (total > maxPlausibleFill) {
      this.deps.warn?.(
        `implausible usage sample ignored | sid=${record.sessionId} | fill=${total} > ${maxPlausibleFill}`,
      )
      return
    }
    record.totalTokens = total
    record.isEstimated = false
    record.updatedAt = this.now()
    record.guard = noteUsage(record.guard, total, record.contextWindow)
    if (record.compaction.status === 'completed') {
      record.compaction = { ...record.compaction, status: 'idle', updatedAt: this.now() }
    }
    this.emit(record)
  }

  private evaluateAutoCompaction(record: SessionRecord): void {
    const decision = decideAutoCompaction(record.guard, record.totalTokens, record.contextWindow)
    if (!decision.compact) return
    void this.startCompaction(record, decision.trigger)
  }

  /** 引擎/provider 自己发起的压缩（没经过我们的判定）：只负责观察与收口。 */
  private markExternalCompaction(record: SessionRecord): void {
    if (record.compaction.status === 'running') return
    record.compaction = {
      status: 'running',
      consecutiveFailures: record.guard.consecutiveFailures,
      consecutiveIneffective: record.guard.consecutiveIneffective,
      updatedAt: this.now(),
    }
    this.armTimer(record)
    this.emit(record)
  }

  /** 触发一次压缩；命令发不出去算失败，返回是否成功投递。 */
  private async startCompaction(
    record: SessionRecord,
    trigger: ContextCompactionTrigger,
  ): Promise<boolean> {
    if (record.compaction.status === 'running') return true
    record.guard = markTriggered(record.guard, record.totalTokens)
    record.compaction = {
      status: 'running',
      trigger,
      consecutiveFailures: record.guard.consecutiveFailures,
      consecutiveIneffective: record.guard.consecutiveIneffective,
      updatedAt: this.now(),
    }
    this.armTimer(record)
    this.emit(record)
    try {
      await this.deps.sendCompact(record.sessionId)
      return true
    } catch (err) {
      this.failCompaction(record, err instanceof Error ? err.message : String(err))
      return false
    }
  }

  private completeCompaction(record: SessionRecord, postTokens: number | null): void {
    this.clearTimerFor(record)
    const trigger = record.compaction.trigger
    if (postTokens == null || postTokens <= 0) {
      record.guard = { ...record.guard, consecutiveFailures: 0 }
      record.compaction = {
        status: 'completed',
        ...(trigger ? { trigger } : {}),
        consecutiveFailures: record.guard.consecutiveFailures,
        consecutiveIneffective: record.guard.consecutiveIneffective,
        updatedAt: this.now(),
      }
      this.emit(record)
      return
    }
    record.totalTokens = Math.min(postTokens, record.contextWindow)
    record.isEstimated = false
    record.updatedAt = this.now()
    const outcome = noteCompactionSuccess(record.guard, record.totalTokens, record.contextWindow)
    // 防抖基准落在压缩后的真实占用上：压不动时下一次要再涨够一个增长量才重试。
    record.guard = { ...outcome.guard, lastTriggeredTotal: record.totalTokens }
    record.compaction = {
      status: outcome.status === 'ineffective' ? 'ineffective' : 'completed',
      ...(trigger ? { trigger } : {}),
      consecutiveFailures: record.guard.consecutiveFailures,
      consecutiveIneffective: record.guard.consecutiveIneffective,
      updatedAt: this.now(),
    }
    this.emit(record)
  }

  private failCompaction(record: SessionRecord, error: string): void {
    this.clearTimerFor(record)
    const trigger = record.compaction.trigger
    const outcome = noteCompactionFailure(record.guard, error)
    record.guard = outcome.guard
    record.compaction = {
      status: outcome.status === 'stopped' ? 'stopped' : 'idle',
      ...(trigger ? { trigger } : {}),
      consecutiveFailures: record.guard.consecutiveFailures,
      consecutiveIneffective: record.guard.consecutiveIneffective,
      lastError: error,
      updatedAt: this.now(),
    }
    this.emit(record)
  }

  private armTimer(record: SessionRecord): void {
    this.clearTimerFor(record)
    record.timer = this.setTimer(() => this.onTimeout(record.sessionId), CONTEXT_COMPACTION_TIMEOUT_MS)
  }

  private clearTimerFor(record: SessionRecord): void {
    if (record.timer != null) {
      this.clearTimer(record.timer)
      record.timer = null
    }
  }

  private onTimeout(sessionId: string): void {
    const record = this.sessions.get(sessionId)
    if (!record || record.compaction.status !== 'running') return
    record.timer = null
    this.failCompaction(record, 'timeout')
  }

  private emit(record: SessionRecord): void {
    try {
      this.deps.onState(this.toWireState(record))
    } catch (err) {
      this.deps.warn?.(`context usage state listener failed | sid=${record.sessionId}: ${String(err)}`)
    }
  }

  private toWireState(record: SessionRecord): ContextUsageRuntimeState {
    return {
      sessionId: record.sessionId,
      model: record.model,
      totalTokens: record.totalTokens,
      contextWindow: record.contextWindow,
      percentage: computeUsagePercentage(record.totalTokens, record.contextWindow),
      isEstimated: record.isEstimated,
      updatedAt: record.updatedAt,
      compaction: { ...record.compaction },
    }
  }
}
