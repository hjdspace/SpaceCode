/**
 * 上下文用量与自动压缩的跨进程契约（issue #166）。
 *
 * 主进程是唯一的测量者：它从引擎帧里读到真实 usage，按会话算出占用与压缩状态，
 * 再通过 `claude-code:context_usage` 广播给渲染层。渲染层只读投影，不再自己猜；
 * 拿不到主进程记录时才退回 `isEstimated` 的估算（见 `@/utils/contextUsage`）。
 */
import type { ContextApiUsage } from '@/types/contextUsage'
import { getContextFillFromApiUsage } from '@/utils/contextUsage'

export type { ContextApiUsage }

/** 占用达到窗口的 80% 触发自动压缩。 */
export const CONTEXT_AUTO_COMPACT_RATIO = 0.8
/** 压缩后仍 ≥70% 视为「没压动」，连续两次就停止尝试。 */
export const CONTEXT_COMPACTION_RESET_RATIO = 0.7
/** 连续失败（含超时）达到这个次数后停止自动压缩。 */
export const CONTEXT_COMPACTION_MAX_FAILURES = 2
/** 连续无效压缩达到这个次数后停止自动压缩。 */
export const CONTEXT_COMPACTION_MAX_INEFFECTIVE = 2
/** 单次压缩的最长等待时间；超时按失败计。 */
export const CONTEXT_COMPACTION_TIMEOUT_MS = 120_000
/**
 * 防抖增长量：距上次触发至少再涨这么多 token 才再次触发。
 * provider 自己压完时最后一条 usage 仍是压缩前的值，没有这道闸门会立刻二次触发。
 */
export const CONTEXT_COMPACTION_DEBOUNCE_GROWTH = 10_000
/** 预测式触发的估算口径：4 字符/token。 */
export const CONTEXT_MESSAGE_CHARS_PER_TOKEN = 4

export type ContextCompactionStatus = 'idle' | 'running' | 'completed' | 'stopped' | 'ineffective'

export type ContextCompactionTrigger = 'threshold' | 'predictive' | 'manual'

export interface ContextCompactionRuntimeState {
  status: ContextCompactionStatus
  trigger?: ContextCompactionTrigger
  consecutiveFailures: number
  consecutiveIneffective: number
  /** 最近一次失败原因（超时为 'timeout'）。 */
  lastError?: string
  updatedAt: number
}

/** 主进程按会话广播的用量快照。 */
export interface ContextUsageRuntimeState {
  sessionId: string
  model: string
  totalTokens: number
  contextWindow: number
  /** 0–100 的整数百分比。 */
  percentage: number
  /** true = 没有读到真实 usage，数值来自消息长度估算。 */
  isEstimated: boolean
  updatedAt: number
  compaction: ContextCompactionRuntimeState
}

/** 引擎帧上的 usage 可能是 Anthropic snake_case，也可能是 pi 的驼峰。 */
export interface RawRuntimeUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}

/** 归一成 Anthropic 口径；全零 / 缺帧返回 null（不能把芯片打回 0%）。 */
export function normalizeRuntimeUsage(
  raw: RawRuntimeUsage | null | undefined,
): ContextApiUsage | null {
  if (!raw) return null
  const usage: ContextApiUsage = {
    input_tokens: raw.input_tokens ?? raw.input ?? 0,
    output_tokens: raw.output_tokens ?? raw.output ?? 0,
    cache_read_input_tokens: raw.cache_read_input_tokens ?? raw.cacheRead ?? 0,
    cache_creation_input_tokens: raw.cache_creation_input_tokens ?? raw.cacheWrite ?? 0,
  }
  return getContextFillFromApiUsage(usage) > 0 ? usage : null
}

/** 上下文占用 token 数（含缓存与输出，口径与渲染层一致）。 */
export function usageFillTokens(usage: ContextApiUsage): number {
  return getContextFillFromApiUsage(usage)
}

/** 4 字符/token 的粗略估算，用于预测下一轮输入。 */
export function estimateTokensFromText(text: string): number {
  if (!text) return 0
  return Math.ceil(text.length / CONTEXT_MESSAGE_CHARS_PER_TOKEN)
}

export function computeUsagePercentage(totalTokens: number, contextWindow: number): number {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return 0
  if (!Number.isFinite(totalTokens) || totalTokens <= 0) return 0
  return Math.min(100, Math.round((totalTokens / contextWindow) * 100))
}
