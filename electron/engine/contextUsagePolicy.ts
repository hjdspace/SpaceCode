/**
 * 自动压缩策略（纯状态机，issue #166）。
 *
 * 只做判定，不碰引擎、不发请求 —— 追踪器负责执行，这里负责「该不该压、还能不能试」。
 * 数值口径：80% 触发、70% 以下重置、连续 2 次失败或无效停止。
 */
import {
  CONTEXT_AUTO_COMPACT_RATIO,
  CONTEXT_COMPACTION_DEBOUNCE_GROWTH,
  CONTEXT_COMPACTION_MAX_FAILURES,
  CONTEXT_COMPACTION_MAX_INEFFECTIVE,
  CONTEXT_COMPACTION_RESET_RATIO,
} from '@/shared/contextUsage'

/** 停止自动压缩的原因；null = 仍在尝试。 */
export type CompactionStoppedReason = 'failures' | 'ineffective' | null

export interface CompactionGuard {
  consecutiveFailures: number
  consecutiveIneffective: number
  stoppedReason: CompactionStoppedReason
  /** 上一次自动触发时的占用；防抖的基准。 */
  lastTriggeredTotal: number | null
}

export type CompactionDecision =
  | { compact: true; trigger: 'threshold' | 'predictive' }
  | { compact: false; reason: 'below-threshold' | 'debounce' | 'stopped' }

export function createCompactionGuard(): CompactionGuard {
  return {
    consecutiveFailures: 0,
    consecutiveIneffective: 0,
    stoppedReason: null,
    lastTriggeredTotal: null,
  }
}

function ratio(totalTokens: number, contextWindow: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0
  return totalTokens / contextWindow
}

/**
 * 每次读到新的真实 usage 时调用。
 * 占用回落到 70% 以下说明上下文已经轻了（用户 /compact、换会话、引擎自己压过），
 * 计数与停止状态一起清空，给下一段长对话重新尝试的机会。
 */
export function noteUsage(
  guard: CompactionGuard,
  totalTokens: number,
  contextWindow: number,
): CompactionGuard {
  if (ratio(totalTokens, contextWindow) >= CONTEXT_COMPACTION_RESET_RATIO) return guard
  return createCompactionGuard()
}

/** 回合结束后按占用判定是否自动压缩。 */
export function decideAutoCompaction(
  guard: CompactionGuard,
  totalTokens: number,
  contextWindow: number,
): CompactionDecision {
  if (guard.stoppedReason) return { compact: false, reason: 'stopped' }
  if (ratio(totalTokens, contextWindow) < CONTEXT_AUTO_COMPACT_RATIO) {
    return { compact: false, reason: 'below-threshold' }
  }
  return decideAfterThreshold(guard, totalTokens, 'threshold')
}

/** 发出下一条消息前，用「当前占用 + 预计输入」判定是否先压。 */
export function decidePredictiveCompaction(
  guard: CompactionGuard,
  currentTokens: number,
  predictedInputTokens: number,
  contextWindow: number,
): CompactionDecision {
  if (guard.stoppedReason) return { compact: false, reason: 'stopped' }
  const predictedTotal = currentTokens + Math.max(0, predictedInputTokens)
  if (ratio(predictedTotal, contextWindow) < CONTEXT_AUTO_COMPACT_RATIO) {
    return { compact: false, reason: 'below-threshold' }
  }
  return decideAfterThreshold(guard, predictedTotal, 'predictive')
}

function decideAfterThreshold(
  guard: CompactionGuard,
  totalTokens: number,
  trigger: 'threshold' | 'predictive',
): CompactionDecision {
  if (guard.lastTriggeredTotal != null) {
    const growth = totalTokens - guard.lastTriggeredTotal
    if (growth < CONTEXT_COMPACTION_DEBOUNCE_GROWTH) {
      return { compact: false, reason: 'debounce' }
    }
  }
  return { compact: true, trigger }
}

/** 记录一次触发，作为下一次防抖的基准。 */
export function markTriggered(guard: CompactionGuard, totalTokens: number): CompactionGuard {
  return { ...guard, lastTriggeredTotal: totalTokens }
}

export interface CompactionOutcome {
  guard: CompactionGuard
  status: 'completed' | 'ineffective' | 'idle' | 'stopped'
  shouldStop: boolean
}

/** 压缩失败（引擎报错或超时）：累计到上限就停止。 */
export function noteCompactionFailure(
  guard: CompactionGuard,
  _error: string | null,
): CompactionOutcome {
  const consecutiveFailures = guard.consecutiveFailures + 1
  const stopped = consecutiveFailures >= CONTEXT_COMPACTION_MAX_FAILURES
  return {
    guard: {
      ...guard,
      consecutiveFailures,
      stoppedReason: stopped ? 'failures' : guard.stoppedReason,
    },
    status: stopped ? 'stopped' : 'idle',
    shouldStop: stopped,
  }
}

/** 压缩成功：压到 70% 以下算有效；否则累计无效次数，到上限停止。 */
export function noteCompactionSuccess(
  guard: CompactionGuard,
  postTokens: number,
  contextWindow: number,
): CompactionOutcome {
  if (ratio(postTokens, contextWindow) < CONTEXT_COMPACTION_RESET_RATIO) {
    return {
      guard: { ...guard, consecutiveFailures: 0, consecutiveIneffective: 0, stoppedReason: null },
      status: 'completed',
      shouldStop: false,
    }
  }
  const consecutiveIneffective = guard.consecutiveIneffective + 1
  const stopped = consecutiveIneffective >= CONTEXT_COMPACTION_MAX_INEFFECTIVE
  return {
    guard: {
      ...guard,
      consecutiveFailures: 0,
      consecutiveIneffective,
      stoppedReason: stopped ? 'ineffective' : guard.stoppedReason,
    },
    status: stopped ? 'ineffective' : 'completed',
    shouldStop: stopped,
  }
}
