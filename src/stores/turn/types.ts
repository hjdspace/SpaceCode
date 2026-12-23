// src/stores/turn/types.ts
// Turn 模块共享的类型、常量与工厂函数。
// 从 index.ts 抽出，供 timelineAssembler / turnStateMachine / index 共用。

import type { Attachment } from '@/composables/types'
import type { TodoReferenceItem } from '@/shared/todoReference'

// 单个会话当前进行中的 turn 状态。turnStates 中无此 sessionId 条目 === 该会话 idle。
export interface TurnState {
  assistantMessageId: string
  /** 本轮流式响应实际使用的模型（由 message_start/assistant 事件提供） */
  model?: string
  accumulatedContent: string
  /** 当前 text 块的内容，避免工具调用前后多个 text 块之间重复时间线文本。 */
  currentTextContent: string
  /** 累积本轮所有 thinking 块的内容，按节流窗口写入响应式消息。 */
  accumulatedReasoning: string
  /** 当前 thinking 块的内容，避免多个 thinking 块之间重复时间线文本。 */
  currentReasoningContent: string
  currentTextEventId: string | null
  currentReasoningEventId: string | null
  streamingHandledThinking: boolean
  sendStartTime: number
  isAutonomous: boolean
  /**
   * 本回合禁止渲染层自动重试重发。定时任务调度器发起的执行由调度器管生命周期：
   * 渲染层若自动重试会绕过调度器的超时与执行记录，把任务重复跑一遍。
   */
  noAutoRetry?: boolean
  settled: boolean
  resolve?: () => void
  reject?: (e: unknown) => void
  /** 流式期间正在生成的 tool_use ID（content_block_start → stop 窗口期） */
  currentStreamingToolId: string | null
  /** 累积每个工具的 input_json_delta 分片，content_block_stop 时整体解析 */
  streamingToolJson: Map<string, string>
  /**
   * 本回合真正发给引擎的 prompt（#170 换模型重放时用它，而不是反查聊天记录）。
   * 自主唤醒 / hideUserMessage 的正文不在消息列表里，反查会重放错内容。
   */
  prompt?: string
  /**
   * 用户请求在当前回合的安全点（所有在跑工具收尾后）中止本轮，
   * 好让待发送队列里的「立即发送」消息接棒成为新回合。
   */
  steerRequested?: boolean
  /**
   * 本轮 API 的真实 usage 是否已经通过流式帧（message_start / message_delta）到达。
   * claude-code 与 OpenAI 适配层在 message_delta 上报最终值，assistant 帧里的 usage
   * 是 message_start 的占位值（output_tokens 常为 0，兼容网关甚至会塞累计 prompt 数），
   * 据此拒绝在 assistant 帧上落账；pi 没有 message_* 流式帧，仍由 message_end 帧落账。
   */
  streamUsageSeen?: boolean
  /** 流式期间累积的 usage。message_start 只作缺字段兜底，message_delta 才触发落账。 */
  pendingApiUsage?: NormalizedApiUsage
}

/** usage 归一后的 Anthropic 四字段形态（pi 的驼峰字段由 helpers 折算）。 */
export interface NormalizedApiUsage {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

/**
 * 工具卡片的应答决定：
 * - `submit` 携带合并后的 updatedInput（AskUserQuestion 的 answers、ExitPlanMode 的 plan 等）；
 * - `skip` 表示用户不回答。
 */
export type ToolPromptDecision =
  | { kind: 'submit'; updatedInput: Record<string, unknown> }
  | { kind: 'skip'; message?: string }

/**
 * sendMessage 遇到同会话已有在飞回合时抛出：这条正文不会被派发给引擎。
 * 调用方应改用 steerPendingMessage（立即发送）或等回合收口后重发。
 */
export class TurnInFlightError extends Error {
  readonly code = 'turn-in-flight'

  constructor(sessionId: string) {
    super(`a turn is already in flight for session ${sessionId}`)
    this.name = 'TurnInFlightError'
  }
}

export const MAX_INMEMORY_TOOL_OUTPUT = 30_000

export const FILE_TOOLS = new Set(['Write', 'FileWrite', 'Edit', 'FileEdit', 'MultiEdit'])
export const COMMAND_TOOLS = new Set(['Bash'])
export const VERIFICATION_PATTERNS = [/^\s*(npm\s+test|bun\s+test|pnpm\s+test|yarn\s+test|pytest|cargo\s+test|go\s+test|jest|vitest|mocha|npx\s+playwright|ruff|eslint|biome|prettier|tsc|vue-tsc|npm\s+run\s+(test|lint|check|build|typecheck))/i]

// 构造"已结算"的空 TurnState 占位对象。用于 ensureTurn 在应丢弃事件的窗口期
// （sendMessage 进行中 / 用户 abort / 空会话）返回——所有必填字段填入安全默认值，
// 使对象真正满足 TurnState 接口，不再依赖 as 断言绕过类型检查。调用方仍应通过
// ts.settled 早返回；此 helper 仅作类型诚实性与防御性兜底，避免未来调用方
// 忘记 settled 守卫时访问到 undefined 字段。
export function createSettledTurn(): TurnState {
  return {
    assistantMessageId: '',
    accumulatedContent: '',
    currentTextContent: '',
    accumulatedReasoning: '',
    currentReasoningContent: '',
    currentTextEventId: null,
    currentReasoningEventId: null,
    streamingHandledThinking: false,
    sendStartTime: 0,
    isAutonomous: false,
    settled: true,
    currentStreamingToolId: null,
    streamingToolJson: new Map(),
  }
}

/** AI 回复期间排队的待发送消息（turn store 的 pendingMessages 队列元素）。 */
export interface PendingMessage {
  id: string
  content: string
  attachments: Attachment[]
  images: { id: string; name: string; type: 'image'; mimeType: string; previewUrl: string; data: string }[]
  displayLabel?: string
  /** 入队时抓取的待办快照：出队重放时不再经过输入框，标记只能靠它展开 */
  todoReferences?: TodoReferenceItem[]
  priority: 'now' | 'later'
  createdAt: number
  /**
   * true = 主进程 SQLite 投影条目（#162）：召回 / 删除 / 立即发送必须走
   * queue 命令，不许改内存队列 —— 真相在主进程，改内存只是掩盖。
   * 缺省 false = 旧内存条目（队列层不可用时的降级通路）。
   */
  persisted?: boolean
  /** 排第几（主进程按 queued_at 派生，1 起）；仅投影条目携带。 */
  position?: number | null
}
