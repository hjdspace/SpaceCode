import type { GenuiCardFallback, GenuiCardRecord, GenuiCardSubmissionMeta } from './genui'
import type { WorkRoutingState } from './workRouting'
import type { ModelFailureKind, ModelFailoverState, ModelRef } from '@/shared/modelFailover'

export enum ErrorCategory {
  RATE_LIMIT = 'rate_limit',
  SERVER_ERROR = 'server_error',
  AUTH_ERROR = 'auth_error',
  NETWORK_ERROR = 'network_error',
  TIMEOUT = 'timeout',
  PROCESS_ERROR = 'process_error',
  DATA_ERROR = 'data_error',
  CONFIG_ERROR = 'config_error',
  BASE_URL_ERROR = 'base_url_error',
  UNKNOWN = 'unknown',
}

export interface ClassifiedError {
  category: ErrorCategory
  title: string
  message: string
  technicalDetail: string
  retryable: boolean
  retryDelay?: number
  originalError: unknown
  timestamp: number
}

export interface ErrorContext {
  sessionId?: string
  provider?: string
  model?: string
  baseUrl?: string
  phase?: 'init' | 'send' | 'stream' | 'tool'
}

export interface ToastItem {
  id: string
  category: ErrorCategory
  title: string
  message: string
  autoDismiss: boolean
  dismissAfter: number
  createdAt: number
}

export interface ErrorLogEntry {
  id: string
  category: ErrorCategory
  title: string
  technicalDetail: string
  timestamp: number
  sessionId?: string
  resolved: boolean
}

export interface ImageAttachment {
  id: string
  name: string
  type: 'image'
  mimeType: string
  previewUrl: string
  data: string // Base64 encoded image data
}

export interface Attachment {
  name: string
  path: string
  isFolder: boolean
  /** 上传/粘贴的附件在输入框/消息里渲染为卡片；工作区内联 chip 不带此标记 */
  source?: 'workspace' | 'upload' | 'paste'
  /** 粘贴长文本的卡片标题（首行摘要）；缺省时卡片用 name */
  title?: string
  /** 粘贴长文本的 UTF-8 字节数，卡片副标题展示大小 */
  sizeBytes?: number
}

export interface Message {
  id: string
  role: 'user' | 'assistant' | 'system'
  content: string
  timestamp: number
  reasoning?: ReasoningBlock
  toolCalls?: ToolCall[]
  toolResults?: ToolResult[]
  timelineEvents?: MessageTimelineEvent[]
  metadata?: MessageMetadata
  attachments?: (Attachment | ImageAttachment)[]
  imageAttachments?: ImageAttachment[]
}

export interface MessageTimelineEvent {
  id: string
  type: 'reasoning' | 'text' | 'tool_call' | 'metadata' | 'compaction'
  timestamp: number
  status: 'pending' | 'running' | 'completed' | 'error'
  content?: string
  toolCallId?: string
  /**
   * 上下文压缩标记（type === 'compaction'）：引擎在压缩前后发的状态帧落成的
   * 时间线事件。运行中显示动效，结束后置灰，后续输出接在它下方。
   */
  compaction?: {
    /** manual / auto（claude-code trigger）或 manual / threshold / overflow（pi reason） */
    trigger?: string
    preTokens?: number
    postTokens?: number
    aborted?: boolean
    errorMessage?: string
  }
}

export interface ReasoningBlock {
  content: string
  startTime: number
  endTime?: number
  isExpanded?: boolean
}

export interface ToolCall {
  id: string
  name: string
  /** 引擎透传的工具入参，形状随工具而异；消费端按需收窄 */
  input: Record<string, unknown>
  output?: string
  status: 'pending' | 'running' | 'completed' | 'error'
  startTime?: number
  endTime?: number
  terminalId?: string
  isInteractive?: boolean
  /**
   * 后台任务在本次取数快照**之后**到达的终态，由 task_notification 回填。
   * 只作旁挂事实，绝不写进 output —— output 是模型当时看到的快照。
   */
  taskFinalStatus?: 'completed' | 'failed'
  /** 该终态通知的到达时间（ms） */
  taskFinalAt?: number
}

export interface ToolResult {
  id: string
  output: string
  isError?: boolean
}

/** 产物汇总卡片的单条文件项（与 electronAPI 的 ArtifactEntry 形态一致，随消息持久化）。 */
export interface ArtifactSummaryEntry {
  name: string
  path: string
  ext: string
  size: number
  mtime: number
}

/** 回合窗口内检测到、但无直接写文件事件归属的改动（见 MessageMetadata.commandFiles）。 */
export interface SessionCommandFile {
  /** 相对仓库根的路径，正斜杠 */
  path: string
  /** 检测到改动的时间（文件 mtime） */
  at: number
}

/** 自动重试状态：遇到可恢复错误时在聊天页展示错误信息 + "正在重试 (n/m)"。 */
export interface RetryState {
  /** 当前重试次数（1-based，0 表示尚未重试） */
  attempt: number
  /** 最大重试次数 */
  maxRetries: number
  /** 触发重试的错误分类（用于 UI 颜色 / 图标） */
  errorCategory: ErrorCategory
  /** 错误标题（如"请求过于频繁"），展示给用户 */
  errorTitle: string
  /** 错误描述（如"API 返回 429 速率限制错误"），展示给用户 */
  errorMessage: string
  /** 从实际错误中提取的展示用错误码（如 "429"、"500"、"网络错误"） */
  errorCode?: string
  /** 本次退避延迟（ms） */
  delayMs: number
  /** 重试发起时间戳 */
  startedAt: number
  /** 用户是否手动取消重试 */
  aborted: boolean
  /** 触发本次重试的助手消息 ID，用于在 onAssistant 中识别重试是否已成功完成 */
  assistantMessageId?: string
}

export interface MessageMetadata {
  model?: string
  // Cumulative-per-turn usage from SDK `result.usage`. Suitable for
  // session-wide totals (sums across messages give grand totals), but NOT
  // suitable for context-fill calculation because cache reads accumulate
  // across iterations within one turn.
  inputTokens?: number
  outputTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
  // Per-API-call usage from the LAST `assistant` event of the turn. This
  // mirrors what claude-code's `getCurrentUsage` returns and is the
  // authoritative source for context-fill calculation
  // (input + cache_creation + cache_read + output).
  apiCallUsage?: {
    input_tokens: number
    output_tokens: number
    cache_read_input_tokens: number
    cache_creation_input_tokens: number
  }
  duration?: number
  warning?: string
  error?: ClassifiedError
  kind?: 'task-notification' | 'teammate-message' | 'goal-notice' | 'skill-invocation'
  agentTaskId?: string
  agentName?: string
  teamName?: string
  status?: TeammateStatus
  /** 技能调用消息：记录被调用的技能名 */
  skillName?: string
  /** 本回合新生成/修改的产物文件（回合结算时按会话工作目录收集，见 utils/artifactScope）。 */
  artifacts?: ArtifactSummaryEntry[]
  /**
   * 本回合期间被改过、但没有直接 Write/Edit 事件可归属的文件
   * （Bash、格式化、子代理写入）。判据是文件 mtime 落在回合窗口内。
   *
   * 置信度低于工具事件：同仓库并行会话在窗口内的写入也会落在这里，
   * 由 fileWriteLedger 裁决最后写入者。存进消息 metadata 是为了重启后
   * 仍能还原 —— 这类信息无法从 JSONL 历史反推。
   */
  commandFiles?: SessionCommandFile[]
  /** 自动重试状态：供内部重试流程跟踪，不直接展示给用户 */
  retryState?: RetryState
  /**
   * 该助手消息里的生成式 UI 卡片记录，渲染在消息下方的沙箱 iframe 中。
   * 由助手正文的 ` ```schemaJson ` 围栏投影而来（见 lib/genui/cardProjection）。
   */
  genUiCards?: GenuiCardRecord[]
  /**
   * 没能成卡的围栏：正文保留原样代码块，这里只挂一条可见说明，
   * 让用户知道内容没有被静默丢弃（畸形 JSON / 非白名单组件 / 超限）。
   */
  genUiCardFallbacks?: GenuiCardFallback[]
  /**
   * 卡片提交产生的用户消息：正文里留着摘要 + 完整围栏 JSON（引擎据此拿到 payload），
   * 气泡只渲染摘要。metadata 缺失时气泡退回原文，内容不会被折叠吞掉（票 04）。
   */
  genUiSubmission?: GenuiCardSubmissionMeta
  /** 跨队友交接消息列表（PA-11）：折叠块渲染来自其他队友的 Mailbox 投递。 */
  handoffMessages?: HandoffEntry[]
  /**
   * 队友交接的寻址信息（#160）：自动回流与显式回复要靠它找到原消息与发件人。
   * HandoffEntry 只承载展示，这里承载协议字段。
   */
  teamDelivery?: TeamDeliveryMeta
  /** 频道消息作者 ID（PA-19 #148）：频道消息携带的作者标识。 */
  authorId?: string
  authorName?: string
  /** 频道消息作者类型（PA-19 #148）：human / agent / coordinator。 */
  authorKind?: string
  /** 频道 ID（PA-19 #148）：标识消息所属频道。 */
  channelId?: string
  /** 频道消息序号（PA-19 #148）：频道内单调递增。 */
  seq?: number
  /** 频道消息回复目标（PA-19 #148）：被回复消息的 id。 */
  replyToMessageId?: string | null
  /**
   * 模型失败切换提示（#170）：聊天流里渲染成一行可折叠的系统提示，
   * 「已切换到 X（原因）」/「已切回 Y」。不是错误卡片，也不弹 toast。
   */
  modelSwitch?: ModelSwitchMeta
}

/** 一次模型切换的可展示事实（#170）；正文由 i18n 按 kind 生成。 */
export interface ModelSwitchMeta {
  kind: 'switched' | 'restored'
  /** 切出 / 切回前使用的模型。 */
  from: ModelRef
  /** 切换后使用的模型。 */
  to: ModelRef
  reason: ModelFailureKind
}

export type ProcessStatus = 'none' | 'starting' | 'active' | 'idle' | 'suspended' | 'exited'

export type SessionEngineType = 'claude-code' | 'pi'

/**
 * 会话类型：普通聊天为 'chat'；Super Agent 的 Router 会话为 'superAgent'，
 * Worker 只读镜像会话为 'superAgentWorker'，均不进普通会话列表。
 * 队友直接对话（DM）为 'teammateDm'：特殊 chat session，复用整条聊天管线，
 * 按需 spawn / 空闲挂起（PA-08），入口只在侧边栏团队区的队友行。
 */
export type SessionType = 'chat' | 'superAgent' | 'superAgentWorker' | 'teammateDm'

export type AgentColor = 'red' | 'blue' | 'green' | 'yellow' | 'purple' | 'orange' | 'pink' | 'cyan'

export type TeammateStatus = 'running' | 'completed' | 'failed' | 'idle'

/**
 * 跨队友交接消息（PA-11）：在目标队友的 DM 中以折叠块呈现的 Mailbox 投递。
 * 由 PA-10 的 Router 抄送 / Mailbox 投递逻辑写入 MessageMetadata.handoffMessages。
 * UI 只渲染，不触发回复。
 */
export interface HandoffAttachment {
  name: string
  size: number
  mimeType: string
  path?: string
}

export interface HandoffEntry {
  /** 来源队友名字 */
  sourceName: string
  /** 来源队友头像色（AgentColor 或自定义 CSS 颜色） */
  sourceColor?: string
  /** 投递时间（ms epoch） */
  timestamp: number
  /** 正文 */
  body: string
  /** 引用片段（可选，来自被回复的消息） */
  quote?: string
  /** 附件列表 */
  attachments?: HandoffAttachment[]
  /** 是否在等这条消息的回复（#160）；undefined = 旧数据未标记。 */
  expectsReply?: boolean
}

/**
 * 一条队友投递的协议字段（#160）：展示走 handoffMessages，回复协议走这里。
 * 回合结束时的自动回流要按这些字段找到原消息、发件人与是否需要回复。
 */
export interface TeamDeliveryMeta {
  mailboxMessageId: string
  teamId: string
  fromTeammateId: string
  fromTeammateName: string
  expectsReply: boolean
  replyToMessageId: string | null
  /** 已经通过显式 send_message 或自动回流答过：不再重复回流。 */
  answered?: boolean
}

export interface TeamContext {
  teamName: string
  isLeader: boolean
  teammates: Record<string, {
    name: string
    agentType?: string
    status: TeammateStatus
    color: AgentColor
    messageCount: number
  }>
}

export interface Session {
  id: string
  title: string
  messages: Message[]
  teamContext?: TeamContext
  expandedView?: 'none' | 'tasks' | 'teammates'
  viewingAgentTaskId?: string
  teammateTranscripts?: Record<string, Message[]>
  createdAt: number
  updatedAt: number
  workingDirectory?: string
  engineSessionId?: string
  /**
   * 引擎侧存在该会话的 JSONL 转录（hydrate 可整体重建消息）。
   * 由 boot 时与引擎历史对账（recoverSessionsFromHistory）或 hydrate 成功时打标，
   * 落盘据此做转录瘦身：只持久化 JSONL 重建不了的部分（见 sessionPersistence）。
   */
  transcriptBacked?: boolean
  /** Engine that currently owns the live process for this session (if any). */
  engineType?: SessionEngineType
  /** Engine source (bundled vs installed) used when starting this session. */
  engineSource?: 'bundled' | 'installed'
  processStatus: ProcessStatus
  isTabOpen: boolean
  lastActivityAt: number
  /** Temporary: set when switching engines to resume the previous session on the new engine. */
  _resumeSessionId?: string
  /**
   * Temporary: 侧边任务继承的主会话 id 与其引擎类型。首启时下发给引擎用于
   * 压制 transcript 快照（见 electron/session/transcriptDigest），成功后即清除（一次性）。
   */
  _sideTaskSourceSessionId?: string
  _sideTaskSourceEngine?: SessionEngineType
  /** Work / Code / Design 模式归属（旧会话无此字段时视为 'code'）。 */
  mode?: 'work' | 'code' | 'design'
  /** 会话类型（旧会话无此字段时视为 'chat'）。 */
  sessionType?: SessionType
  /** Work 模式下绑定的专业助手 id。 */
  assistantId?: string
  /** 会话已派发过一次自动助手欢迎消息，防止重复触发。 */
  assistantWelcomeStarted?: boolean
  /**
   * 由升级后的新会话入口创建，允许首消息自动路由。
   * 升级前的空 work 会话没有此字段 → 视为遗留会话，拦截逻辑不追溯改变其行为。
   */
  workRoutable?: boolean
  /** 一次性的路由决策结果；字段存在 = 已决策，后续发送不再路由。 */
  workRouting?: WorkRoutingState
  /**
   * 本会话选定的引擎 agent。缺省 = 这个会话从没选过 agent。
   * 徽章与选择器都读它；全局选择只作为新建会话的默认值。
   */
  agent?: string
  /**
   * 会话自带的 system prompt（PA-08 队友 DM）：init 路径在无显式 overrides
   * 时把它送进 spawn。DM 每次发送前由 ensureDmSession 用队友最新指令刷新，
   * 使指令变更体现在下一次 spawn（spawn 期冻结的同一口径）。
   */
  systemPrompt?: string
  /**
   * 会话自带的推理档位（PA-08 队友 DM）：与 systemPrompt 同一落点，
   * spawn 时覆盖全局档位。
   */
  reasoningEffort?: import('@/shared/effort').EffortLevel
  /**
   * 该 DM 会话属于哪个队友（PA-08）：sessionType='teammateDm' 的从属字段，
   * 归档队友据此把 DM 转只读（PA-07 遗留验收项）。
   */
  dmTeammateId?: string
  /** Channel-scoped teammate work session. Null/undefined means a personal DM. */
  dmChannelId?: string | null
  /**
   * 队友 DM 的「新话题」线程（同一队友可有多个话题会话）。
   * 规范 DM 会话不带此标记；按队友寻址时优先取规范会话，话题会话只按 sessionId 寻址。
   */
  dmTopic?: boolean
  /** 用户在当前会话中选择的模型（来自输入框下拉框）。 */
  model?: string
  /**
   * 队友的备用模型快照（#170）：失败切换按顺序读它。队友侧变动在下次打开
   * DM 时刷新（spawn 期冻结的同一口径）。
   */
  backupModels?: ModelRef[]
  /**
   * 当前生效的模型失败切换状态（#170）。undefined = 没有切换过 / 已被用户重置。
   * `usageLimitReturnAt` 到期后，下一条用户消息会先切回主模型。
   */
  modelFailover?: ModelFailoverState
  /**
   * 本会话的权限模式。缺省 = 该会话从没主动切过，取全局默认。
   * 刻意按会话存：一个会话切模式不得改写另一个会话正在跑的模式。
   */
  permissionMode?: import('@/shared/channels/claudeCode').PermissionMode
  /**
   * 队友技能白名单（PA-08 队友 DM 的能力边界）：spawn 时把可选项中未选中的
   * 技能映射成 `Skill(<name>)` deny 规则经 --disallowedTools 下发，引擎拒绝
   * 未列技能的调用。undefined = 非队友会话，不做裁剪；数组（含空）= 白名单。
   * 每次发送前由 ensureDmSession 用队友最新配置刷新（下一次 spawn 生效）。
   */
  skills?: string[]
  /**
   * 队友 MCP 白名单：spawn 时只把 <userData>/mcp-servers.json 里 enabled 且
   * 命中本清单的服务器注入 --mcp-config。undefined = 不裁剪；数组 = 白名单。
   * 应用内 loopback 服务器（待办/生图）不受裁剪。
   */
  mcpServers?: string[]
  /** Provider/base URL used by the live engine process for this session. */
  provider?: string
  baseUrl?: string
  /**
   * 上次 startSession 实际下发的启动配置指纹（systemPrompt / agent / 凭据）。
   * 只存哈希，不存提示词栈原文与 API Key 明文；运行中会话据此判断是否需要重启。
   */
  startupFingerprint?: SessionStartupFingerprint
  /**
   * 引擎回报「没能按这个 agent 运行」时，记下那个 agent 的名字。缺省 = 没有未生效的账要还。
   * 存名字而不是布尔：徽章展示的是本会话所选的 agent，只有同名时才许给它加未生效的样式，
   * 否则就是把 A 会话的失败挂到 B 会话的名字上 (#46/#57)。
   */
  agentUnapplied?: string
  /** 侧边任务会话：不落盘、不出现在会话列表，关闭应用即消失。 */
  ephemeral?: boolean
  /** 已归档：退出侧栏会话列表，只在设置的归档管理里可见，可取消归档。 */
  archived?: boolean
  /** 归档时刻。刻意不动 updatedAt —— 取消归档后会话要回到原来的新鲜度位置。 */
  archivedAt?: number
  /**
   * 流水线观察面板挂进来的只读镜像会话：引擎仍由主进程流水线驱动，
   * 这里只消费同一会话的事件做流式渲染。不落盘、不可交互，
   * 也不得触发桌面通知或渲染层自动重试。
   */
  observedSession?: boolean
}

export interface SessionStartupFingerprint {
  systemPrompt: string
  agent: string
  /** 代理模式下引擎侧是占位 Key，凭据由本地代理层对账，故为 undefined。 */
  credential?: string
  /** 队友能力白名单（skills/mcpServers 拼接）的哈希；旧会话无此字段 = 未知，漂移即重启对账。 */
  capabilities?: string
}

export interface FileNode {
  name: string
  path: string
  type: 'file' | 'directory'
  children?: FileNode[]
  isExpanded?: boolean
}

export interface DiffInfo {
  oldPath: string
  newPath: string
  oldContent: string
  newContent: string
  hunks: DiffHunk[]
}

export interface DiffHunk {
  oldStart: number
  newStart: number
  lines: DiffLine[]
}

export interface DiffLine {
  type: 'add' | 'remove' | 'context'
  content: string
  oldNumber?: number
  newNumber?: number
}

// ─── Slash Command Types ─────────────────────────────────────────

// Re-export CommandKind from constants to avoid duplication
export type { CommandKind } from '@/lib/constants/commands'

export interface SlashCommand {
  name: string
  description: string
  icon: string
  kind?: 'immediate' | 'sdk_command' | 'codepilot_command' | 'agent_skill' | 'slash_command' | 'mcp_tool'
  immediate?: boolean
  aliases?: string[]
  source?: 'builtin' | 'bundled' | 'global' | 'project' | 'plugin' | 'mcp'
}

export interface CommandBadge {
  command: string
  label: string
  description: string
  kind: 'immediate' | 'sdk_command' | 'codepilot_command' | 'agent_skill' | 'slash_command' | 'mcp_tool'
  source?: 'builtin' | 'bundled' | 'global' | 'project' | 'plugin' | 'mcp'
}

// ─── Agent Types ──────────────────────────────────────────────────

export interface AgentInfo {
  agentType: string
  description: string
  source: 'built-in' | 'user' | 'project' | 'plugin'
  model?: string
  color?: string
}

export * from './turnCheckpoint'
export * from './rewind'
