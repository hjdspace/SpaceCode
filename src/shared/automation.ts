/**
 * 本地脚本 API 契约（#168）—— HTTP 路由形状与主进程投影的单一真相源。
 *
 * OpenBot 的 automation-server 是「助手级」入口：脚本按名字找到队友、发消息、
 * 等答案、跑 routine、回答待处理提问/审批、改模型。SpaceCode 单机版只保留
 * loopback 一层（127.0.0.1 随机端口），不引入 Team API capability 协商、
 * relay 与云端基础设施。
 *
 * 这里只放跨进程共享的常量与只读投影；写入路径与状态机在主进程
 * `@electron/automation/*`，渲染层永远不接触数据库（ADR 0022）。
 */

/** 幂等键前缀：脚本投递与用户消息在同一张队列表里也不会互相命中。 */
export const AUTOMATION_IDEMPOTENCY_PREFIX = 'automation:'

/** 脚本请求体上限（32 KiB）：脚本只传一段话，不是上传通道。 */
export const AUTOMATION_BODY_MAX_BYTES = 32 * 1024

/** 单条消息 / routine payload 的字符上限。 */
export const AUTOMATION_PAYLOAD_MAX_LENGTH = 4000

/** 客户端消息 id 上限（幂等键的主体）。 */
export const AUTOMATION_CLIENT_MESSAGE_ID_MAX_LENGTH = 128

/** 默认每小时配额；默认关闭的开关打开后按这个值起算。 */
export const AUTOMATION_DEFAULT_RUNS_PER_HOUR = 30

/** 配额上限：防止配置出一个等于没有的限流。 */
export const AUTOMATION_MAX_RUNS_PER_HOUR = 1000

/** 幂等窗口：同一 clientMessageId 在 24h 内只产生一条投递。 */
export const AUTOMATION_IDEMPOTENCY_WINDOW_MS = 24 * 60 * 60 * 1000

/** 等待答案的默认超时；超时只停止等待，不停止工作。 */
export const AUTOMATION_DEFAULT_WAIT_TIMEOUT_MS = 120_000

/** 等待答案的最大超时。 */
export const AUTOMATION_MAX_WAIT_TIMEOUT_MS = 10 * 60 * 1000

/** 脚本可改的队友设置：只有模型与供应商账号，其余字段一律拒绝。 */
export const AUTOMATION_EDITABLE_AGENT_FIELDS = ['model', 'provider'] as const

/** 待处理项种类：工具审批 vs 引擎提问（AskUserQuestion 一类）。 */
export const AUTOMATION_PENDING_KINDS = ['approval', 'prompt'] as const
export type AutomationPendingKind = (typeof AUTOMATION_PENDING_KINDS)[number]

/** 投递状态机：queued → running ⇄ waiting → 终态。 */
export const AUTOMATION_DELIVERY_STATUSES = [
  'queued',
  'running',
  'waiting',
  'completed',
  'failed',
  'cancelled',
] as const
export type AutomationDeliveryStatus = (typeof AUTOMATION_DELIVERY_STATUSES)[number]

/** 投递种类：给队友发消息，或触发它的一条 routine（工作流）。 */
export type AutomationDeliveryKind = 'message' | 'routine'

/** 每个队友的自动化配置（团队投影的一部分）。 */
export interface AutomationAgentState {
  enabled: boolean
  runsPerHour: number
}

/** 团队投影里的 automation 段：键为 teammateId，缺失表示未开启。 */
export type AutomationAgentStates = Record<string, AutomationAgentState>

/** 一条投递的只读投影。 */
export interface AutomationDeliverySummary {
  id: string
  teammateId: string
  kind: AutomationDeliveryKind
  status: AutomationDeliveryStatus
  /** 脚本给的幂等键主体（不含前缀）；routine 投递为 null。 */
  clientMessageId: string | null
  /** 回合终态时的答案正文（failed 时为 null）。 */
  answer: string | null
  error: string | null
  /** routine 投递对应的 workflow run id。 */
  runId: string | null
  createdAt: string
  updatedAt: string
}

/** 待处理提问 / 审批的只读投影。 */
export interface AutomationPendingSummary {
  requestId: string
  teammateId: string
  deliveryId: string
  kind: AutomationPendingKind
  toolName: string
  /** 引擎的工具调用 id（AskUserQuestion 应答按它寻址）；没有时为 null。 */
  toolUseId: string | null
  input: Record<string, unknown>
  /**
   * owner-only：必须由人在界面点确认（例如计划批准）。脚本应答会得到明确拒绝，
   * 与 OpenBot「脚本以非 owner 身份应答」的边界一致。
   */
  ownerOnly: boolean
  createdAt: string
}

/** GET /v1/agents 的单项：只保留白名单字段。 */
export interface AutomationAgentPublic {
  id: string
  name: string
  title: string
  provider: string
  model: string
  status: string
}

/** 脚本等待答案的结果：done = 已终态；waiting = 停在待人应答；timeout = 只停止等待。 */
export interface AutomationWaitResult {
  delivery: AutomationDeliverySummary
  pending: AutomationPendingSummary[]
}

/** 错误信封里的稳定 code（HTTP 层映射到状态码）。 */
export const AUTOMATION_ERROR_CODES = [
  'unauthorized',
  'forbidden',
  'not_found',
  'invalid_request',
  'unsupported_media_type',
  'payload_too_large',
  'quota_exceeded',
  'owner_only',
  'unavailable',
] as const
export type AutomationErrorCode = (typeof AUTOMATION_ERROR_CODES)[number]
