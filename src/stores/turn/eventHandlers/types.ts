// src/stores/turn/eventHandlers/types.ts
// 事件处理的对外接口。原先住在 eventHandlers.ts 顶部，拆分后独立成模块，
// 供 index.ts 与各 handler 域共用。

import type { Ref } from 'vue'
import type { SessionSink } from '../../turnSink'
import type { TurnState } from '../types'
import type { TurnStateMachine } from '../turnStateMachine'
import type { TimelineAssembler } from '../timelineAssembler'
import type { UseAutoRetryReturn } from '@/composables/useAutoRetry'
import type { ErrorCategory, ToolCall, Message, ArtifactSummaryEntry, SessionType } from '@/types'
import type { errorHandler as defaultErrorHandler } from '@/services/errorHandler'
import type { CompactionHandlers } from './compaction'

export interface Logger {
  debug: (scope: string, message: string, data?: unknown) => void
  info: (scope: string, message: string, data?: unknown) => void
  warn: (scope: string, message: string, data?: unknown) => void
  error: (scope: string, message: string, data?: unknown) => void
}

export interface TraceEventFn {
  (event: {
    sessionId: string
    messageId?: string
    actor: 'user' | 'assistant' | 'tool' | 'system'
    type: string
    status?: 'started' | 'running' | 'completed' | 'failed'
    title?: string
    input?: unknown
    output?: unknown
    artifacts?: Array<{ kind: string; path?: string; content?: string }>
    evidence?: Array<{ kind: string; result?: string; detail: string }>
    metadata?: Record<string, unknown>
    error?: { message: string; stack?: string }
  }): void
}

// ── 引擎事件 payload（EngineEvent.data 的具体形态）──────────────────
// claude-code / pi 引擎适配层把 SDK 帧透传到渲染层（见 electron/engine/engines/PiEventMapper）。
// 这些类型只描述渲染层实际消费的字段；引擎多带的字段运行时原样存在、类型上省略。

/** token 用量统计。claude-code 用 Anthropic 的 usage 形态；pi 的 Usage 是 input/output/cacheRead/cacheWrite。 */
export interface EngineUsage {
  input_tokens?: number
  output_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  /** pi：与 input_tokens 等价的驼峰字段（pi-ai Usage） */
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}

export interface EngineTextBlock {
  type: 'text'
  text?: string
}

export interface EngineThinkingBlock {
  type: 'thinking'
  thinking?: string
  /** 兼容字段：部分引擎把思考文本放在 text 里 */
  text?: string
}

export interface EngineToolUseBlock {
  type: 'tool_use'
  id: string
  name: string
  input?: Record<string, unknown>
}

export type EngineContentBlock = EngineTextBlock | EngineThinkingBlock | EngineToolUseBlock

/** assistant 事件 payload：完整助手消息帧。 */
export interface EngineAssistantPayload {
  isApiErrorMessage?: boolean
  message?: {
    model?: string
    content?: string | EngineContentBlock[]
    usage?: EngineUsage
  }
}

/** pi 的 tool_execution_update partialResult 快照：bash 形如 { content: [{ type: 'text', text }] }。 */
export interface EnginePartialToolResult {
  content?: string | Array<{ type?: string; text?: string }>
  text?: string
}

/** stream_event 帧的内嵌事件（RawMessageStreamEvent 口径 + pi 的 tool_execution_delta）。 */
export type EngineStreamEvent =
  | { type: 'message_start'; message?: { model?: string; usage?: EngineUsage } }
  | {
      type: 'content_block_start'
      content_block?: { type: 'text' } | { type: 'thinking' } | { type: 'tool_use'; id?: string; name?: string }
    }
  | {
      type: 'content_block_delta'
      delta?:
        | { type: 'text_delta'; text?: string }
        | { type: 'thinking_delta'; thinking?: string }
        | { type: 'input_json_delta'; partial_json?: string }
        | { type: 'tool_execution_delta'; toolCallId?: string; partialResult?: EnginePartialToolResult }
    }
  | { type: 'content_block_stop' }
  /** 真实收尾 usage 只在 message_delta 上（assistant 帧的 usage 是 message_start 的占位值）。 */
  | { type: 'message_delta'; usage?: EngineUsage }
  | { type: 'message_stop' }

/**
 * stream_event 帧的 payload。SDK 包装帧只带 event 字段（{ type: 'stream_event', event }），
 * 旧适配路径可能把裸事件直接作为 data —— 两种形态取并集，
 * stream.ts 用 `streamEvent.event || streamEvent` 兼容。
 */
export type EngineStreamEventPayload = EngineStreamEvent & { event?: EngineStreamEvent }

/** tool_use 事件 payload：扁平帧为主（pi），tool_use 嵌套为旧引擎兼容形态。 */
export interface EngineToolUsePayload {
  id?: string
  name?: string
  input?: Record<string, unknown>
  tool_use?: { id?: string; name?: string; input?: Record<string, unknown> }
}

/** tool_result 事件 payload（扁平帧必有 tool_use_id，见 PiEventMapper）。 */
export interface EngineToolResultPayload {
  tool_use_id: string
  is_error?: boolean
  output?: unknown
  content?: unknown
  tool_result?: { tool_use_id: string; is_error?: boolean; output?: unknown; content?: unknown }
}

/** user 消息帧 content 里的 tool_result 块（claude 协议：工具回包走 user 帧）。 */
export interface EngineToolResultBlock {
  type: 'tool_result'
  tool_use_id: string
  content?: unknown
  is_error?: boolean
}

/** user 事件 payload：完整用户消息帧，tool_result 块由 handleUser 消费。 */
export interface EngineUserMessagePayload {
  message?: {
    content?: string | Array<EngineToolResultBlock | { type?: string }>
  }
}

/** result 事件 payload：一轮回复的收口帧。 */
export interface EngineResultPayload {
  is_error?: boolean
  result?: string
  model?: string
  num_turns?: number
  stop_reason?: string
  usage?: EngineUsage
  /** 主进程补发的终态失败：不触发渲染层自动重试（手动重试仍可用） */
  noAutoRetry?: boolean
}

/** system 事件 payload：subtype 区分 init / auto_retry_end / api_retry / task_notification 等系统帧。 */
export interface EngineSystemPayload {
  subtype?: string
  /** subtype === 'init'：MCP 握手结果名单 */
  mcp_servers?: Array<{ name?: string; status?: string }>
  /** subtype === 'auto_retry_end' */
  success?: boolean
  /** subtype === 'api_retry'（旧适配层为 api_error）。pi 适配层发的是字符串，此时 message/status 取不到，走 String(errorObj) 兜底 */
  error?: { message?: string; status?: number }
  error_status?: number
  retryAttempt?: number
  attempt?: number
  maxRetries?: number
  max_retries?: number
  retryInMs?: number
  retry_delay_ms?: number
  /** subtype === 'status'：引擎状态帧（'compacting' 表示压缩中，压缩结束后清空/置空） */
  status?: string | null
  /** subtype === 'task_started' / 'task_progress' / 'task_notification'：子代理任务 id（agentId） */
  task_id?: string
  /** subtype === 'status'：与 status 同帧广播的权限模式。没有运行中的压缩时它只是模式变更通知 */
  permissionMode?: string
  /** subtype === 'compact_boundary'（claude-code）：压缩完成边界，带触发方式与压缩前后 token */
  compact_metadata?: {
    trigger?: 'manual' | 'auto'
    pre_tokens?: number
    /** SDK schema 里有；本仓引擎的 mappers 目前只发 pre_tokens，缺省时靠 /compact 回显文本补 */
    post_tokens?: number
  }
  /** subtype === 'compaction_start' / 'compaction_end'（pi）：manual / threshold / overflow */
  reason?: string
  aborted?: boolean
  errorMessage?: string
  /** pi compaction_end.result.tokensBefore */
  tokensBefore?: number
  /** pi compaction_end.result.estimatedTokensAfter */
  estimatedTokensAfter?: number
}

/** h5 / 流水线推送的远端用户消息 payload（__h5RemoteUserMessage 标记在分发层消费）。 */
export interface RemoteUserMessagePayload {
  __h5RemoteUserMessage?: boolean
  role?: string
  content?: string
  message?: { content?: string | Array<{ type?: string; text?: string }> }
  startTurn?: boolean
  title?: string
  projectPath?: string
  activate?: boolean
  sessionType?: SessionType
  history?: unknown[]
  model?: string
  permissionMode?: string
  messageId?: string
  /** 推送来源：'cron' = 定时任务调度器发起（回合生命周期归调度器） */
  origin?: 'cron'
}

export interface ClaudeCodeApi {
  abort: (sessionId: string) => void
}

export interface ArtifactsApi {
  list: (workingDir: string, options?: { scanWorkspaceRoot?: boolean; filterGitignored?: boolean }) => Promise<{ artifacts: ArtifactSummaryEntry[] }>
}

export type ModelFailoverResult =
  | { status: 'switched' }
  | { status: 'exhausted'; models: string[] }
  | null

export interface EventReducerOptions {
  sink: SessionSink
  stateMachine: TurnStateMachine
  timeline: TimelineAssembler
  streamingContents: Ref<Map<string, string>>
  loadingSessions: Ref<Map<string, boolean>>
  pendingSendMessages: Set<string>
  userAbortedSessions: Set<string>
  logger: Logger
  traceEvent: TraceEventFn
  selectSession: (sessionId: string) => void
  getCurrentSessionId: () => string | undefined
  updateTaskStateFromToolResult: (toolCalls: ToolCall[], resultToolUseId: string | undefined, resultOutput: string) => void
  loadTurnCheckpoints: (sessionId: string, projectPathOverride?: string, force?: boolean) => void
  getModel: () => string | undefined
  getProvider: () => string | undefined
  getBaseUrl: () => string | undefined
  autoRetry: UseAutoRetryReturn
  initiateAutoRetry: (
    sessionId: string,
    ts: TurnState,
    errorCategory: ErrorCategory,
    errorTitle: string,
    errorMessage: string,
    retryDelayHint?: number,
    errorCode?: string,
  ) => Promise<void>
  /**
   * 模型失败切换（#170）：本回合尚未产生有效工作时，切到下一个备用模型并重放。
   * 'switched' = 已接管（异步重放中）；'exhausted' = 备用模型全部试过，
   * 由 handleError 落汇总错误；null = 不适用，走原有自动重试 / 错误卡片。
   */
  tryModelFailover?: (
    sessionId: string,
    ts: TurnState,
    error: unknown,
    fallbackCategory?: ErrorCategory,
  ) => ModelFailoverResult
  contextUsage: {
    applyFallback: (sessionId: string) => void
    refresh: (sessionId: string) => void
    /** 压缩结束：引擎回报的压缩后上下文 token 数；下一次真实 API usage 到达前由它接管快照。 */
    applyCompactionResult?: (sessionId: string, totalTokens: number) => void
    /** 新的真实 API usage 已落账：撤掉压缩后的占位值。 */
    clearCompactionResult?: (sessionId: string) => void
  }
  errorHandler: typeof defaultErrorHandler
  getClaudeCode: () => ClaudeCodeApi | null
  getArtifactsApi: () => ArtifactsApi | null
  /**
   * 仓库根的取值口径 —— 会话工作目录可能是子目录，而 git 侧的所有路径口径
   * （scm.fileStats / getFullDiff）都以项目根为准。回合窗口扫描必须用同一个基准，
   * 否则同一文件会出现两份路径。
   */
  getProjectRoot: () => string | null
  /**
   * 写文件工具落盘后记账，供会话改动的展示层分辨"被其他会话覆盖过"。
   * 与 getProjectRoot 一样走注入：turn store 不直接依赖面板态 store。
   */
  fileWriteLedger: {
    recordToolWrite: (args: {
      projectRoot: string | null
      sessionId: string
      toolName: string
      input: Record<string, unknown> | undefined
      workingDirectory?: string
    }) => void
  }
  /**
   * 把新生成的交付物送进右侧预览（办公文档走 officecli，HTML 走内置浏览器）。
   * 由调用方注入，因为这住在 turn store 里，而面板状态归 appStore。
   */
  openArtifactPreview?: (filePath: string) => void
  /** Returns true if task-complete notification sound is enabled. */
  isSoundOnTaskComplete: () => boolean
  /** Returns true if desktop system notification on task-complete is enabled. */
  isDesktopNotifyOnTaskComplete: () => boolean
  /** Returns the display title of a session (used in desktop notifications). */
  getSessionTitle: (sessionId: string) => string
  /**
   * Turn 成功结算后的回调（endTurn 之后触发）。
   * 用于 goal 续跑等跨 turn 编排 — 传入本轮最终输出文本。
   */
  onTurnCompleted?: (sessionId: string, finalText: string) => void
  /**
   * Turn 结局订阅点 — 区分 settled / failed / aborted 三种结局。
   * 编排引擎订阅此信号作为节点完成信号源。
   */
  onTurnOutcome?: (sessionId: string, outcome: 'settled' | 'failed' | 'aborted') => void
  /**
   * 工具结果回包后回调：turn store 据此判断「插话」请求是否已到安全点
   * （所有在跑工具收尾），到点则中止当前回合让排队消息接棒。
   */
  onToolSettled?: (sessionId: string, ts: TurnState) => void
}

export interface EventReducer {
  handleRemoteUserMessage: (sessionId: string, data: RemoteUserMessagePayload) => void
  handleStreamEvent: (sessionId: string, ts: TurnState, streamEvent: EngineStreamEventPayload) => void
  handleAssistant: (sessionId: string, ts: TurnState, assistant: EngineAssistantPayload) => void
  handleToolUse: (sessionId: string, ts: TurnState, toolUse: EngineToolUsePayload) => void
  handleToolResult: (sessionId: string, ts: TurnState, toolResult: EngineToolResultPayload) => void
  handleUser: (sessionId: string, ts: TurnState, userMsg: EngineUserMessagePayload) => void
  handleResult: (sessionId: string, ts: TurnState, result: EngineResultPayload) => void
  handleError: (sessionId: string, ts: TurnState, error: unknown) => void
  handleExit: (sessionId: string, ts: TurnState, data: number | null | { code?: number | null; signal?: string | null; stderr?: string }) => void
  /**
   * 引擎有真实产出时通知收口域：撤销"空转 result 后无后续"的兜底计时器。
   * 计时器只该在引擎彻底沉默时生效，不能把长工具运行当成沉默。
   */
  noteTurnActivity: (sessionId: string) => void
  /** 上下文压缩帧（system / /compact 回显文本）的消费入口。 */
  compaction: CompactionHandlers
}

/** 正文/时间线写入的公共工具，由 content 域创建后注入各 handler。 */
export interface ContentHelpers {
  syncCardProjection: (sessionId: string, ts: TurnState, message: Message, final: boolean) => { content: string; blockText: string }
  flushContentPatch: (sessionId: string, ts: TurnState, final?: boolean) => void
  scheduleContentPatch: (sessionId: string, ts: TurnState) => void
  scheduleEarlyInputPatch: (sessionId: string, ts: TurnState, toolId: string) => void
  flushEarlyInputPatch: (sessionId: string, ts: TurnState, toolId: string) => void
  /** 单个 text 块的可见正文：与整条消息同一套围栏判定，只是不产卡片记录。 */
  visibleBlock: (ts: TurnState, rawBlock: string, final?: boolean) => string
}

/**
 * 各 handler 域共享的运行时上下文。
 * 除 EventReducerOptions 原样透传外，还携带由 index.ts 组装的闭包状态
 * （turn map、已预览集合、记账/预览函数）与 content 域的写入工具。
 */
export interface EventHandlerContext extends EventReducerOptions, ContentHelpers {
  turnStates: Map<string, TurnState>
  beginTurn: TurnStateMachine['beginTurn']
  endTurn: TurnStateMachine['endTurn']
  /** 流水线观察会话：引擎由主进程流水线驱动，渲染层只是镜像。 */
  isObserved: (sessionId: string) => boolean
  /** 已经自动预览过的交付物，避免每轮结束都把同一个文件重新弹一次。 */
  autoPreviewedPaths: Set<string>
  recordWriteToLedger: (sessionId: string, toolName: string, input: Record<string, unknown> | undefined) => void
  maybeAutoPreviewArtifact: (sessionId: string, toolName: string, toolInput: Record<string, unknown>) => void
}
