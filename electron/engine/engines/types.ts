import type { BrowserWindow } from 'electron'
import type { EngineAvailability, EngineUnavailableReason, ExtensionDialogAnswer, ExtensionDialogCloseReason, ExtensionDialogMethod, PermissionUpdate, ThinkingUpdateTiming } from '@/shared/channels/claudeCode'
import type { EffortLevel } from '@/shared/effort'

// 引擎实现统一从本模块取协议类型；定义仍在 src/shared（IPC 单一真相源）。
export type { EngineAvailability, EngineUnavailableReason, ExtensionDialogAnswer, ExtensionDialogCloseReason, ExtensionDialogMethod, PermissionUpdate, ThinkingUpdateTiming }
export type { EffortLevel }

export type EngineType = 'claude-code' | 'pi'

export interface EngineSessionConfig {
  cwd: string
  provider?: string
  model?: string
  apiKey?: string
  baseUrl?: string
  thinkingEnabled?: boolean
  effortLevel?: EffortLevel
  systemPrompt?: string
  appendSystemPrompt?: string
  /**
   * 基础工具面（引擎 --tools）：undefined = 不裁剪（全部工具）；[] = 把全部工具
   * 从工具池移除，会话只能对话；非空 = 只保留列出的工具。
   * 与 --allowedTools（权限预批清单，SessionConfig.allowedTools）是两个概念：
   * 这里的裁剪发生在引擎工具池层面，被移除的工具连调用都不会发生（设计 §3.2 第 2 条）。
   * claude-code 映射为 `--tools`；pi 映射为 `--tools`（非空）或 `--no-tools`（空），
   * 见 PiSessionProcess 的能力边界注释。
   */
  allowedTools?: string[]
  /**
   * 关闭本会话的 MCP 注入（#95 per-session 投影）。
   *
   * true = 这条会话不继承统一 MCP 投影：claude-code 不注入 --mcp-config 并额外传
   * --strict-mcp-config（只信任启动参数，等于零服务器）；pi 跳过 projectMcpConfig
   * 并传 --no-mcp。undefined/false = 维持全局投影。
   */
  disableMcp?: boolean
  /**
   * per-session MCP 白名单（队友设置 → DM 会话）：只注入这里列出的服务器
   * （<userData>/mcp-servers.json 里 enabled 的条目 ∩ 本清单）。undefined = 不
   * 裁剪（继承全部已启用，主聊天口径）。应用内 loopback 服务器（待办/生图）
   * 不受裁剪——它们是宿主基础设施，不是用户可选项。空数组 = 不注入任何用户
   * MCP 服务器。仅 claude-code 引擎消费；pi 引擎暂不消费。
   */
  mcpServers?: string[]
  /**
   * 队友工具面（#160）：以该队友身份注入 spacecode-team MCP 服务器。
   * undefined = 不注入（普通编码会话）。只在 teammateDm 会话下由渲染层下发；
   * spawn 期冻结，配置变更下一次 spawn 生效。
   */
  teamAgentTeammateId?: string
  /**
   * 权限拒绝规则（引擎 --disallowedTools，spawn 时一次下发）。当前用于队友
   * 技能白名单：渲染层把「可选项中未选中的技能」映射成 `Skill(<name>)` 规则，
   * 引擎 SkillTool.checkPermissions 会拒绝这些技能的调用。仅 claude-code 引擎消费。
   */
  disallowedTools?: string[]
  /**
   * 是否追加 AskUserQuestion 指引（sessionProcess 的固定 append 段）。
   * undefined/true = 追加（主聊天）；false = 不追加（Router/Worker 不走向人提问）。
   */
  askUserQuestionGuidance?: boolean
  agent?: string
  engineType?: EngineType
  resumeSessionId?: string
  engineSource?: 'bundled' | 'installed'
  installedCliPath?: string
  /** 会话起始权限模式；sessionProcess 据此下发 --permission-mode（只有 bypass 才额外带 --dangerously-skip-permissions） */
  permissionMode?: PermissionMode
  /** Per-model context window overrides (modelId → token count). */
  modelContextWindows?: Record<string, number>
  /**
   * 当前 provider 的 haiku/sonnet/opus 槽位实际模型名。Anthropic 直连时
   * sessionProcess 把它写成 ANTHROPIC_DEFAULT_*_MODEL —— 安装版 CLI 不读
   * ~/.claude/settings.json 的 env，别名会回退到内置 Claude 型号。
   */
  modelSlots?: { haikuModel?: string; sonnetModel?: string; opusModel?: string }
  /** Per-model 最大输出 token（modelId → token count）：用户覆盖 > 端点探测缓存。 */
  modelMaxOutputTokens?: Record<string, number>
  /**
   * 界面在这条会话上能给用户选的模型真实 id（当前 provider 的 haiku/sonnet/opus 槽位）。
   *
   * 只有 pi 用得上：它的 compat provider 模型清单是宿主在 spawn 前手写的 models.json，
   * 而 `set_model` 只认这份启动时读到的快照、也没有重读命令。没登记进去的模型
   * 就换不过去（见 PiSessionProcess.compatRegistrableModelIds）。
   */
  selectableModels?: string[]
  /** 是否启用 RTK (Rust Token Killer) token 优化 */
  rtkEnabled?: boolean
  /**
   * 侧边任务上下文继承来源：主会话 id 及其引擎类型。startSession 时由
   * transcriptDigest 据此把主会话 transcript 压成快照文件（见 resolveSideTaskContextPath）。
   */
  sideTaskSourceSessionId?: string
  sideTaskSourceEngine?: EngineType
  /** 已解析出的快照文件路径；引擎在首条用户消息中包裹注入，注入后即清除（一次性）。 */
  sideTaskContextPath?: string
  /** 预热拉起的会话标记（仅 claude-code 池消费），见 SessionConfig.warmed。 */
  warmed?: boolean
}

export interface UnifiedEngineEvent {
  sessionId: string
  type:
    | 'assistant'
    | 'tool_use'
    | 'tool_result'
    | 'stream_event'
    | 'result'
    | 'system'
    | 'error'
    | 'exit'
    | 'log'
    | 'suspended'
    | 'eviction_blocked'
    | 'user'
    | 'compact'
    | 'api_retry'
    | 'permission_request'
    | 'permission_request_cancelled'
    | 'elicitation_request'
    | 'extension_dialog_request'
    | 'extension_dialog_closed'
  /** 事件负载由引擎透传，消费方按 type 收窄；主进程不改写。 */
  data: unknown
}

export interface EngineSessionStatus {
  sessionId: string
  engineSessionId: string | null
  status: 'starting' | 'active' | 'idle' | 'suspended' | 'exited'
  isRunning: boolean
  /**
   * 进程真正 spawn 时使用的工作目录。引擎只在这一刻认目录（相对路径解析、
   * JSONL 落在哪个项目目录），之后改会话记录都到不了运行中的进程 —— 渲染层
   * 靠它判断「记录说的目录」和「引擎实际读的目录」是否已经漂移。
   * null/undefined = 该引擎不报或还没起过进程。
   */
  cwd?: string | null
  /**
   * 进程是预热拉起的、且从未转发过任何用户消息。这种进程没有历史要保，
   * 渲染层可以按新的工作目录直接重起它。
   */
  warmed?: boolean
  permissionMode?: PermissionMode
  /** 引擎是否已确认运行在 permissionMode 上；null/undefined = 无从核验，按 spawn 参数采信 */
  permissionModeVerified?: boolean | null
  /**
   * 真正 spawn 的那个引擎二进制的版本。null = 还没解析过，或无从核验。
   * 打包版曾经跑的是用户机器上的 pi，版本号由不得 package.json (#52)。
   */
  engineVersion?: string | null
  /** engineVersion 是否满足宿主侧的能力下限；null/false 时界面不得声称该引擎能力可用 */
  engineVersionCompatible?: boolean | null
  /**
   * 界面所选的 agent 有没有真的落到这条会话上。null = 本会话没选 agent（不适用），
   * false = 选了但落不上，undefined = 该引擎不报这个状态。
   * 选了没落地时，界面不得只留一个 agent 徽章当作已经生效 (#46)。
   */
  agentApplied?: boolean | null
  /**
   * 子代理扩展（委派能力）这次有没有真的随 spawn 装进来。选了 agent 却是 false 时，
   * 界面不得把它当成「什么都能委派」—— 静默无效正是 #46 要消除的形态。
   * undefined = 该引擎不报这个状态。
   */
  agentExtensionLoaded?: boolean
}

export interface ImageAttachment {
  id: string
  name: string
  type: 'image'
  mimeType: string
  previewUrl: string
  data: string
}

export type PermissionMode = 'default' | 'plan' | 'acceptEdits' | 'bypassPermissions'

export type PermissionDecision =
  | {
      behavior: 'allow'
      updatedInput: Record<string, unknown>
      updatedPermissions?: PermissionUpdate[]
      decisionClassification?: 'user_temporary' | 'user_permanent' | 'user_reject'
    }
  | {
      behavior: 'deny'
      message: string
      interrupt?: boolean
      decisionClassification?: 'user_temporary' | 'user_permanent' | 'user_reject'
    }

/** #104：引擎侧会话级作业快照（能力接缝）。 */
export interface EngineSessionJobInfo {
  jobId: string
  kind: 'shell' | 'subagent'
  state: 'running' | 'completed' | 'unknown'
  outputPath?: string | null
  startedAt?: string | null
}

export interface EngineSessionJobsSnapshot {
  /**
   * false = 该引擎没有作业枚举能力，`jobs` 为空表示「未知」而不是「0 个」。
   * 宿主侧只能如实转述，不得把未知写成 0（#104）。
   */
  available: boolean
  jobs: EngineSessionJobInfo[]
}

export interface IEngine {
  readonly type: EngineType
  startSession(sessionId: string, config: EngineSessionConfig): Promise<void>
  sendMessage(sessionId: string, content: string, images?: ImageAttachment[]): Promise<void>
  abort(sessionId: string): Promise<void>
  stop(sessionId: string): Promise<void>
  suspendSession?(sessionId: string): void
  resumeSession?(sessionId: string): Promise<void>
  getSessionStatus(sessionId: string): EngineSessionStatus | null
  getActiveSessions(): EngineSessionStatus[]
  listAgents?(cwd?: string): Promise<AgentInfo[]>
  setMainWindow(window: BrowserWindow): void
  onRouteEvent?(listener: (sessionId: string, eventType: string, data: unknown) => void): () => void
  submitToolAnswer?(sessionId: string, toolCallId: string, answers: Record<string, string>): Promise<void>
  skipToolAnswer?(sessionId: string, toolCallId: string): Promise<void>

  // ── can_use_tool / control_request 协议（可选；目前仅 Claude Code 引擎实现）──
  respondPermission?(sessionId: string, requestId: string, decision: PermissionDecision): Promise<void>
  allowPermission?(
    sessionId: string,
    requestId: string,
    updatedInput?: Record<string, unknown>,
    decisionClassification?: 'user_temporary' | 'user_permanent',
    updatedPermissions?: PermissionUpdate[],
  ): Promise<void>
  denyPermission?(
    sessionId: string,
    requestId: string,
    message?: string,
    options?: { interrupt?: boolean },
  ): Promise<void>
  setPermissionMode?(sessionId: string, mode: PermissionMode): Promise<void>
  setModel?(sessionId: string, model: string | undefined): Promise<void>
  getMcpStatus?(sessionId: string): Promise<Record<string, unknown> | undefined>
  getContextUsage?(sessionId: string): Promise<Record<string, unknown> | undefined>
  getSettings?(sessionId: string): Promise<Record<string, unknown> | undefined>
  stopEngineTask?(sessionId: string, taskId: string): Promise<void>
  /** 引擎若真能枚举会话级后台作业就实现它；没有能力时由 Gateway 如实答 unknown。 */
  getSessionJobs?(sessionId: string): EngineSessionJobsSnapshot
  getPendingPermissionRequestIds?(sessionId: string): string[]
  /**
   * 应答一条在飞的扩展对话框（pi 的 `extension_ui_request`）。它不带 toolUseId，
   * 走的是引擎自己的对话框协议，与上面的 can_use_tool 是两条路。
   *
   * 会话已无此对话框时必须抛出：界面靠它把卡片退回可重试态，
   * 抹平成 resolve() 等于告诉用户「已经答上了」。
   */
  respondExtensionDialog?(sessionId: string, dialogId: string, answer: ExtensionDialogAnswer): void
  /**
   * 切换思考等级。失败必须抛出 —— 界面靠它把开关退回点击前的状态，
   * 抹平成 resolve(undefined) 就等于告诉用户「切成功了」。
   *
   * @returns now = 已落到进程；next-turn = 当前这一轮跑完才生效。
   */
  updateThinkingLevel?(sessionId: string, enabled: boolean): Promise<ThinkingUpdateTiming>
  /**
   * 运行中改推理深度。与 thinking 开关同构：`--effort` 同样只在 spawn 时读一次，
   * 生效时机由引擎答复，界面不能自己猜。
   */
  updateEffortLevel?(sessionId: string, level: EffortLevel): Promise<ThinkingUpdateTiming>
}

export interface AgentInfo {
  agentType: string
  description: string
  source: 'built-in' | 'user' | 'project' | 'plugin'
  model?: string
  color?: string
}
