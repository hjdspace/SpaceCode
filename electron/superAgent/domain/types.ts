/**
 * Super Agent 单写者领域状态机的命令输入/输出类型与公开接口（T03 #73）。
 *
 * 只放类型声明，不含行为；实现按领域拆在同级各命令簇模块。
 */
import type {
  SuperAgentAcceptMode,
  SuperAgentAssignment,
  SuperAgentAssignmentEndReason,
  SuperAgentAttention,
  SuperAgentDecision,
  SuperAgentDomainState,
  SuperAgentEndedBy,
  SuperAgentEval,
  SuperAgentExecutionMode,
  SuperAgentExecutionPolicy,
  SuperAgentInput,
  SuperAgentInputKind,
  SuperAgentMandate,
  SuperAgentMandateBasis,
  SuperAgentMandateStrength,
  SuperAgentOutboxMessage,
  SuperAgentOutboxPayload,
  SuperAgentPlanItem,
  SuperAgentPolicy,
  SuperAgentPolicyRule,
  SuperAgentReport,
  SuperAgentReportKind,
  SuperAgentSourceAdmission,
  SuperAgentThread,
  SuperAgentTicket,
  SuperAgentTicketOutcome,
  SuperAgentTicketPlan,
  SuperAgentTicketStage,
  SuperAgentTrigger,
  SuperAgentTriggerAddress,
} from '../model'

export interface TriggerDraft {
  /** Source 事件键；同一键重复投递只返回原 Trigger。 */
  key: string
  source: string
  /** 空数组表示由 Ticket 创建自己的 Thread（Desktop 显式派工）。 */
  threadIds: string[]
  actor: string
  human: boolean
  addressed?: SuperAgentTriggerAddress | null
  channel?: string | null
  url?: string | null
  text: string
  at?: string
  meta?: Record<string, unknown>
}

export interface TriggerIntakeResult {
  trigger: SuperAgentTrigger
  duplicate: boolean
}

export interface CreateTicketInput {
  /** UI 幂等键。 */
  requestId: string
  title: string
  repoRoot: string
  trigger: TriggerDraft
  scopePaths?: string[]
  policyVersion?: number
  strength?: SuperAgentMandateStrength
  basis?: SuperAgentMandateBasis
  /** 依赖的工单；只有全部满足后 Scheduler 才会启动本票。 */
  dependsOn?: string[]
  /** 同一批依赖计划的标识。 */
  planId?: string | null
  /** 分析票：Worker 产出结构化计划，宿主再展开成多张工单。 */
  planning?: boolean
  /** 给人看的任务消息（Worker 首条气泡）；缺省用 Trigger 原文。 */
  displayText?: string
  at?: string
  /**
   * PA-16 / #145：建单来源。只有 'router' 和 'desktop' 是合法值；
   * 缺省 'desktop'（桌面直接派工）。其他值抛 unauthorizedTicketCreation。
   */
  creator?: 'router' | 'desktop'
}

export interface CreateTicketResult {
  ticket: SuperAgentTicket
  mandate: SuperAgentMandate
  thread: SuperAgentThread
  duplicate: boolean
}

export interface StartAssignmentInput {
  ticketId: string
  at?: string
}

/** 显式派工（T05 #75）：「新建工单」独立动作产生的 Decision/Mandate/pending Assignment。 */
export interface DispatchInput {
  /** UI 幂等键；同一键重复派工返回原结果，载荷不同视为冲突。 */
  requestId: string
  title: string
  repoRoot: string
  /** 工单目标描述；超预算部分由 Scheduler 落 Spill（见 context.ts）。 */
  text: string
  /**
   * PA-16 / #145：建单来源。只有 'router' 和 'desktop' 是合法值；
   * 缺省 'desktop'（桌面直接派工）。其他值抛 unauthorizedTicketCreation。
   */
  creator?: 'router' | 'desktop'
  /**
   * Router 的路由说明（≤30 字）。
   *
   * 不授权、不持久：它只进 Worker 首轮消息的旁注段（scheduler 的 dispatchContext
   * 与 contextPaths 同一通道），也不参与幂等指纹 —— 同一 requestId 换了一条旁注
   * 仍是同一张工单，旁注不足以构成"不同事实"。
   */
  note?: string
  model?: string
  /** 人明确要求续聊的已结束工单；新工单继承它的 Worker session。 */
  resumeTicketId?: string
  /** 依赖的工单；只有全部满足后 Scheduler 才会启动本票。 */
  dependsOn?: string[]
  /** 同一批依赖计划的标识。 */
  planId?: string | null
  /** 分析票：Worker 产出结构化计划，宿主再展开成多张工单。 */
  planning?: boolean
  /** 给人看的任务消息（Worker 首条气泡）；缺省用 text。 */
  displayText?: string
  /** 授权强度与依据；计划展开用 followup，普通派工缺省 explicit/addressed。 */
  strength?: SuperAgentMandateStrength
  basis?: SuperAgentMandateBasis
  actor: string
  /** 派工时携带的 @ 上下文（相对路径），注入 Worker 首轮消息。 */
  contextPaths?: string[]
  attachments?: string[]
  policyVersion?: number
  at?: string
}

export interface DispatchResult {
  ticket: SuperAgentTicket
  decision: SuperAgentDecision
  mandate: SuperAgentMandate
  assignment: SuperAgentAssignment
  duplicate: boolean
}

/** 分析票落库其依赖计划；同一计划重复落库幂等，已展开后不允许替换。 */
export interface RecordTicketPlanInput {
  ticketId: string
  planId: string
  items: SuperAgentPlanItem[]
  at?: string
}

export interface RecordTicketPlanResult {
  plan: SuperAgentTicketPlan
  duplicate: boolean
}

/** 标记计划已展开为工单；重复标记幂等，防止同一计划重复建单。 */
export interface MarkTicketPlanExpandedInput {
  ticketId: string
  planId: string
  ticketIds: string[]
  at?: string
}

export interface MarkTicketPlanExpandedResult {
  plan: SuperAgentTicketPlan
  duplicate: boolean
}

export interface LaunchAssignmentInput {
  assignmentId: string
  at?: string
}

export interface EndAssignmentInput {
  assignmentId: string
  reason: SuperAgentAssignmentEndReason
  at?: string
}

export interface AddInputCommand {
  ticketId: string
  /** UI 幂等键。 */
  requestId: string
  kind: SuperAgentInputKind
  human: boolean
  context?: boolean
  /**
   * 宿主修复输入专用：允许在 protocol-failure 的 failed 闸门下唤醒同一执行。
   * 只由 Router.status 使用（补 Report，不是新授权）；不要暴露给人消息路径。
   */
  wake?: boolean
  note?: string | null
  text?: string | null
  triggerId?: string | null
  at?: string
}

export interface AddInputResult {
  input: SuperAgentInput
  /** 被 blocked/failed 闸门拦下：只落库，不投递。 */
  gated: boolean
  delivered: boolean
  duplicate: boolean
}

export interface FailDeliveryInput {
  inputId: string
  error: string
  at?: string
}

/** T08 #78：人对 Attention 气泡的就地回答 —— 落成领域 Input 并投递给对应 Worker。 */
export interface AnswerAttentionCommand {
  attentionId: string
  /** UI 幂等键。 */
  requestId: string
  text: string
  at?: string
}

/** T08 #78：回答结果。Attention 保持 open，直到 Worker 用 answers 认领。 */
export interface AnswerAttentionResult {
  attention: SuperAgentAttention
  input: SuperAgentInput
  /** 被 blocked/failed 闸门拦下：只落库，不投递。 */
  gated: boolean
  delivered: boolean
  duplicate: boolean
}

/** T23 #94：Worker 引擎权限请求 —— 落成持久 Attention，按 sessionId+requestId 幂等。 */
export interface RequestPermissionCommand {
  ticketId: string
  assignmentId: string
  sessionId: string
  requestId: string
  question: string
  at?: string
}

export interface RequestPermissionResult {
  attention: SuperAgentAttention
  duplicate: boolean
}

/** T23 #94：权限回答已经投递给原引擎请求，关闭对应 Attention。 */
export interface AnswerPermissionCommand {
  attentionId: string
  at?: string
}

export interface AnswerPermissionResult {
  attention: SuperAgentAttention
  duplicate: boolean
}

/** T23 #94：引擎撤回权限请求（中止/退出），对应 Attention 撤回。 */
export interface WithdrawPermissionInput {
  sessionId: string
  requestId: string
}

/** T09 #79：可证明未接受才允许重投 —— 把已投未读的 Input 退回 pending。 */
export interface RequeueInputInput {
  inputId: string
  at?: string
}

/** T09 #79：接受事实落盘后才标 delivered —— 把 pending 的 Input 标为已投递。 */
export interface DeliverInputInput {
  inputId: string
  at?: string
}

/** T09 #79：投递结果未知（无法证明已接受或未接受）时标记 uncertain。 */
export interface MarkInputUncertainInput {
  inputId: string
  reason?: string
  at?: string
}

export interface MarkInputUncertainResult {
  input: SuperAgentInput
  /** 本次产生（或已存在）的 delivery Attention；工单结束时为 null。 */
  attentionId: string | null
  duplicate: boolean
}

/** T11 #81：重启恢复专用 —— latest interrupted 的 busy 工单建 generation+1。 */
export interface TicketRecoveryInput {
  ticketId: string
  at?: string
}

/** T11 #81：Executor 步取走输入的对账游标。 */
export interface MarkInputReadInput {
  inputId: string
  at?: string
}

export interface ReportCommand {
  ticketId: string
  assignmentId: string
  reportId: string
  kind: SuperAgentReportKind
  summary: string
  at?: string
  question?: string | null
  askedBy?: string | null
  answers?: string[]
  details?: string | null
  artifacts?: string[]
}

export interface ReportResult {
  report: SuperAgentReport
  duplicate: boolean
  /** 本次创建、回答或撤回的 Attention；没有则为 null。 */
  attentionId: string | null
}

export interface EndTicketCommand {
  ticketId: string
  outcome: SuperAgentTicketOutcome
  by: SuperAgentEndedBy
  reason: string
  at?: string
}

export interface EndTicketResult {
  ticket: SuperAgentTicket
  releasedInputIds: string[]
  withdrawnAttentionIds: string[]
}

/**
 * T19 #89：Thread 终止（PR 合并/关闭）—— 按 followsDone 结束跟随工单。
 *  - 命中范围：来源 Thread（ticket.threadId）或 follows 该 Thread 的开放工单；
 *  - 结束结果 merged/closed 原样落库，不压成 completed（阶段展示才等价已完成）；
 *  - 幂等：重复报告同一 Thread 终止时已结束工单直接跳过。
 */
export interface FollowsDoneInput {
  /** 被终止的 Thread（如 github:pr:owner/repo:123）。 */
  threadId: string
  /** 合并 → merged；关闭未合并 → closed。 */
  outcome: 'merged' | 'closed'
  /** 结束人；缺省 'user'（外部 PR 事件在宿主看来是人）。 */
  by?: SuperAgentEndedBy
  /** 结束原因码；缺省 pr-merged / pr-closed。 */
  reason?: string
  at?: string
}

export interface FollowsDoneEndedTicket {
  ticket: SuperAgentTicket
  releasedInputIds: string[]
  withdrawnAttentionIds: string[]
}

export interface FollowsDoneResult {
  threadId: string
  outcome: 'merged' | 'closed'
  /** 本次结束的工单；重放同一终止（已全部结束）返回空数组。 */
  endedTickets: FollowsDoneEndedTicket[]
}

/** T10 #80：接受验收 —— review 的显式出口。 */
export interface TicketAcceptInput {
  ticketId: string
  at?: string
}

/** T10 #80：停止出口 —— Mandate 撤回、在途 Assignment 收尾、工单 stopped。 */
export interface TicketStopInput {
  ticketId: string
  reason?: string
  at?: string
}

/** T10 #80：继续追问 —— review 的人消息复用原 Assignment 回到 working。 */
export interface TicketMessageInput {
  ticketId: string
  /** UI 幂等键。 */
  requestId: string
  text: string
  at?: string
}

/** T10 #80：人工重试 —— 只对 person/delivery、person/blocked、person/failed 开放。 */
export interface RetryTicketInput {
  ticketId: string
  at?: string
}

export interface RetryTicketResult {
  ticket: SuperAgentTicket
  /** 新代次 Assignment（generation+1，pending 待 Scheduler 启动）。 */
  assignment: SuperAgentAssignment
}

/** T10 #80：review 超时提醒水位外发（持久化 scheduled effect，见 reviewReminder.ts）。 */
export interface MarkReviewRemindedInput {
  ticketId: string
  at?: string
}

/** T12 #82：执行策略变更 —— worktree 由 mode 派生，运行中不热切换的闸门在上层。 */
export interface SetExecutionPolicyInput {
  mode: SuperAgentExecutionMode
  /** 缺省：serial → 1，parallel → 2；上限由设置里的并行上限约束（默认 10）。 */
  maxWorkers?: number
  at?: string
}

export interface SetExecutionPolicyResult {
  policy: SuperAgentExecutionPolicy
  /** 相同策略重复设置不推进 seq。 */
  changed: boolean
}

/** T16 #86：Policy 变更 —— 缺省子项保持原值；任一变化 version+1 并丢弃重排运行中 Eval。 */
export interface SetPolicyInput {
  acceptMode?: SuperAgentAcceptMode
  rules?: SuperAgentPolicyRule[]
  admissions?: SuperAgentSourceAdmission[]
  at?: string
}

export interface SetPolicyResult {
  policy: SuperAgentPolicy
  /** 无变化时幂等：不推进 version，也不丢弃 Eval。 */
  changed: boolean
  /** 因版本变化被丢弃并重排的 Eval。 */
  discardedEvalIds: string[]
}

/** T16 #86：程序层过滤落库 —— Trigger 记原因码并退出 Eval 候选。 */
export interface FilterTriggerInput {
  triggerId: string
  reason: string
}

/** T16 #86：按 Thread 建批 —— 批次 = 该 Thread 当前全部 pending 候选，Gate 重新判定。 */
export interface StartEvalInput {
  threadId: string
  at?: string
}

/** T16 #86：候选送达 Router —— deadline 从这一刻起算。 */
export interface DeliverEvalInput {
  evalId: string
  at?: string
}

/** T16 #86：deadline 到点检查 —— 暂停期间/未到点为 no-op，返回实际处置结果。 */
export interface ExpireEvalInput {
  evalId: string
  at?: string
}

export interface ExpireEvalResult {
  eval: SuperAgentEval
  outcome: 'requeued' | 'unavailable' | 'ignored'
}

/** T16 #86：Router 提交语义裁决 —— 重新校验 Policy 版本、去重与 bot 限制。 */
export interface SubmitEvalDecisionInput {
  evalId: string
  action: 'accept' | 'stop' | 'ignore' | 'unavailable'
  /** auto 模式 accept 建单所需（Mandate scope 根目录）。 */
  repoRoot?: string
  /** 命中的 Policy 规则名；提交时校验必须存在于当前 Policy。 */
  matchedRules?: string[]
  /** 模型给出的判断依据（#99 协议必填，用于审计）。 */
  reason?: string
  at?: string
}

export interface SubmitEvalDecisionResult {
  eval: SuperAgentEval
  /** auto 模式 accept 创建的工单；其余为 null。 */
  ticket: SuperAgentTicket | null
  /** accept 建单时的审计 Decision；其余为 null。 */
  decision: SuperAgentDecision | null
  /** 已裁决的 Eval 重复提交时返回原结果。 */
  duplicate: boolean
}

/** T20 #90：unavailable Eval 重新评估 —— 批次 Trigger 回队、连续超时计数清零。 */
export interface ReevaluateEvalInput {
  evalId: string
  at?: string
}

export interface ReevaluateEvalResult {
  eval: SuperAgentEval
  /** 实际回队的 Trigger（已被其他工单消费的不抢归属）。 */
  requeuedTriggerIds: string[]
}

/** T20 #90：unavailable Eval 显式忽略 —— Trigger 释放不回队，不阻塞 Thread。 */
export interface DismissEvalInput {
  evalId: string
  at?: string
}

/** T16 #86：续接前重校验 —— 按 Mandate 来源 Trigger 在当前 Policy 下重新过 Gate。 */
export interface RevalidateTicketResult {
  valid: boolean
  /** 失效原因码（Gate 过滤原因 / 'revoked'），有效为 null。 */
  reason: string | null
}

/** T17 #87：Worker 交回一条人消息 —— 放弃本工单对该消息的裁决权（订阅保留）。 */
export interface HandbackInputInput {
  ticketId: string
  inputId: string
  /** #100：交回原因（Worker 必须给出，落审计）。 */
  reason?: string
  at?: string
}

export interface HandbackInputResult {
  input: SuperAgentInput
  /** 交回后仍持有该消息的存活 owner。 */
  ownersRemaining: string[]
  /** 是否已回流 Eval（最后一个 owner 交回时恰一次）。 */
  requeued: boolean
}

/** T17 #87：Worker 发现 Thread 无关 —— 退掉自己的订阅并交回该 Thread 的人消息。 */
export interface MarkUnrelatedInput {
  ticketId: string
  threadId: string
  /** #100：退订原因（Worker 必须给出，落审计）。 */
  reason?: string
  at?: string
}

export interface MarkUnrelatedResult {
  ticket: SuperAgentTicket
  thread: SuperAgentThread
  /** 本次交回的人消息 Input。 */
  releasedInputIds: string[]
  /** 其中已回流 Eval 的（最后一个 owner 交回）。 */
  requeuedInputIds: string[]
}

/** #100：Worker 参考相关 Issue/PR —— 只登记为上下文订阅（不授权、不唤醒）。 */
export interface FollowForContextInput {
  ticketId: string
  /** 已存在的 Thread（Worker 只能引用它见过的/attach 进来的 Thread）。 */
  threadId: string
  reason?: string
  at?: string
}

export interface FollowForContextResult {
  ticket: SuperAgentTicket
  thread: SuperAgentThread
  /** 本次是否新建了仅上下文订阅；已是 contextOnly / 已有可裁决订阅时为 false。 */
  subscriptionCreated: boolean
}

/** T17 #87：Router attach —— 显式引用的消息挂接工单并订阅整条 Thread。 */
export interface AttachTicketInput {
  ticketId: string
  triggerId: string
  at?: string
}

export interface AttachTicketResult {
  ticket: SuperAgentTicket
  trigger: SuperAgentTrigger
  /** 新增的工单输入；重复 attach（已消费）为 null。 */
  input: SuperAgentInput | null
  duplicate: boolean
}

/**
 * T25 #98：人消息唤醒已结束（非人工停止）工单 —— 按原 Mandate 重开并落
 * `resumed` Input，不新建 Eval / Assignment。
 */
export interface WakeTicketInput {
  ticketId: string
  triggerId: string
  /** fan-out 幂等键。 */
  requestId: string
  at?: string
}

export interface WakeTicketResult {
  /** 是否重开并落恢复事实。 */
  woken: boolean
  /** 未重开原因（`stopped` / `not-human` / `open` / `handedBack` / Gate 原因码等）。 */
  reason: string | null
  ticket: SuperAgentTicket
  /** 恢复产生的 Input；未恢复为 null。 */
  input: SuperAgentInput | null
  duplicate: boolean
}

/**
 * T25 #97：显式 PR 引用 —— 让工单跟随一个外部 Thread（follows）并订阅它，
 * 后续评审/评论会经 Ingestor fan-out 唤醒该工单；幂等，重复引用不重复绑定。
 */
export interface FollowThreadInput {
  ticketId: string
  /** 外部 Thread（如 `github:pr:owner/repo:42`）。 */
  threadId: string
  /** Thread 所属 Source id（如 github-pr）；首次建立 Thread 时使用。 */
  source: string
  at?: string
}

export interface FollowThreadResult {
  ticket: SuperAgentTicket
  thread: SuperAgentThread
}

/**
 * T18 #88：Outbox 入列。受控 reply 的授权链在此校验（§6.4）：
 * acknowledgement 指向本工单人消息且未结束；answer 指向 Worker 认领过的
 * 人问题；result 只在 ready/completed/merged/dropped 允许且 progress 不得
 * 冒充；attention 必须匹配当前 open Attention 文本。
 */
export interface EnqueueOutboxInput {
  /** 稳定外发 ID：永久去重的幂等键，重复入列返回原消息。 */
  messageId: string
  ticketId: string
  /** 投递通道；内部 effect 用 'internal'。 */
  channel: string
  payload: SuperAgentOutboxPayload
  at?: string
}

export interface EnqueueOutboxResult {
  message: SuperAgentOutboxMessage
  /** messageId（或同一 Attention 的 attention 回复）重复入列时为 true。 */
  duplicate: boolean
}

/** T18 #88：Channel 回写（receipt）。sent 带 platform message id 供崩溃对账。 */
export interface SettleOutboxInput {
  messageId: string
  outcome: 'sent' | 'waiting' | 'gone'
  /** sent 的平台回执；waiting/gone 的错误摘要（仅供日志）。 */
  receipt?: string | null
  error?: string | null
  at?: string
}

export interface SettleOutboxResult {
  message: SuperAgentOutboxMessage
  /** 消息已终态（sent/dropped/withdrawn）后重复回写时为 true。 */
  duplicate: boolean
}

export interface SuperAgentDomainOptions {
  now?: () => Date
  newId?: (kind: string) => string
  /**
   * T16 #86：Eval 的 deadline 时限（候选送达 Router 起算）。缺省 60 秒。
   */
  evalTtlMs?: number
  /**
   * T17 #87：已结束（非 stopped）工单订阅的保留时长 —— 期满后订阅被清理，
   * Source 不再为该 Thread 轮询。缺省两周（§6.2）。
   */
  subscriptionTtlMs?: number
  /**
   * T11 #81：从持久化快照重水化。缺失字段补默认（前向兼容），
   * 未知字段按结构透传保留（§9.4 未见过的字段必须可被忽略）。
   */
  initialState?: SuperAgentDomainState
  /**
   * 并行 Worker 上限的可配置安全阀（设置项）。缺省为 10；读取时实时求值，
   * 设置改动对后续策略变更生效。
   */
  parallelMaxWorkersCap?: () => number
}

export interface SuperAgentDomain {
  readonly state: SuperAgentDomainState
  intakeTrigger(draft: TriggerDraft): TriggerIntakeResult
  createTicket(input: CreateTicketInput): CreateTicketResult
  dispatch(input: DispatchInput): DispatchResult
  startAssignment(input: StartAssignmentInput): SuperAgentAssignment
  launchAssignment(input: LaunchAssignmentInput): SuperAgentAssignment
  endAssignment(input: EndAssignmentInput): SuperAgentAssignment
  addInput(command: AddInputCommand): AddInputResult
  /** T08 #78：就地回答 Attention，回答作为领域 Input 投递给对应 Worker。 */
  answerAttention(command: AnswerAttentionCommand): AnswerAttentionResult
  /** T23 #94：引擎权限请求落成持久 Attention（同一 sessionId+requestId 只建一条）。 */
  requestPermission(command: RequestPermissionCommand): RequestPermissionResult
  /** T23 #94：权限应答已送到引擎后关闭 Attention（重复关闭幂等）。 */
  answerPermission(command: AnswerPermissionCommand): AnswerPermissionResult
  /** T23 #94：引擎撤回权限请求时撤回对应 Attention。 */
  withdrawPermission(input: WithdrawPermissionInput): SuperAgentAttention | null
  requeueInput(input: RequeueInputInput): SuperAgentInput
  deliverInput(input: DeliverInputInput): SuperAgentInput
  markInputUncertain(input: MarkInputUncertainInput): MarkInputUncertainResult
  failDelivery(input: FailDeliveryInput): SuperAgentTicket
  report(command: ReportCommand): ReportResult
  endTicket(command: EndTicketCommand): EndTicketResult
  /** T10 #80：接受验收（→ completed，by user）。 */
  ticketAccept(input: TicketAcceptInput): EndTicketResult
  /** T10 #80：停止出口（→ stopped，Mandate 撤回，后续自动事件不得重开）。 */
  ticketStop(input: TicketStopInput): EndTicketResult
  /** T10 #80：继续追问 —— 复用原 Assignment 回到 working。 */
  ticketMessage(input: TicketMessageInput): AddInputResult
  /** 分析票落库依赖计划；只有 planning 票可落，展开后不允许替换。 */
  recordTicketPlan(input: RecordTicketPlanInput): RecordTicketPlanResult
  /** 标记依赖计划已展开为工单（幂等）。 */
  markTicketPlanExpanded(input: MarkTicketPlanExpandedInput): MarkTicketPlanExpandedResult
  /** T10 #80：人工重试 —— 新建 generation+1 的 pending Assignment。 */
  retryTicket(input: RetryTicketInput): RetryTicketResult
  /**
   * T11 #81：重启恢复 —— 最新代次为 interrupted 的 busy 工单新建
   * generation+1 的 pending 恢复 Assignment。只有主进程重启这一恢复
   * 路径使用；人工重试走 retryTicket。
   */
  recoverTicket(input: TicketRecoveryInput): RetryTicketResult
  /** T11 #81：Executor 步取走输入时标已读（对账游标：已 read 不重复投递）。 */
  markInputRead(input: MarkInputReadInput): SuperAgentInput
  /** T11 #81：项目暂停（持久事实）—— 暂停期间新 Input 只落库不投递。 */
  pauseProject(input?: { at?: string }): SuperAgentDomainState
  /** T11 #81：恢复暂停 —— 后续 launch/delivery 由上层续跑。 */
  resumeProject(input?: { at?: string }): SuperAgentDomainState
  /** T10 #80：review 超时提醒水位外发（只前进，离开 review/结束拒绝）。 */
  markReviewReminded(input: MarkReviewRemindedInput): SuperAgentTicket
  /**
   * T12 #82：执行策略变更（持久领域事实）。worktree 由 mode 派生：并行强制
   * per-ticket worktree，串行回到共享根目录；上限校验 serial=1、parallel=2–可配置上限。
   * 运行中不热切换（有 Worker 活动时拒绝）的闸门在 service/scheduler 层。
   */
  setExecutionPolicy(input: SetExecutionPolicyInput): SetExecutionPolicyResult
  /**
   * T16 #86：Policy 变更（持久领域事实）。任一子项变化 version+1，并丢弃
   * 运行中（queued/delivered）Eval，把批次 Trigger 按新版本重排回队；
   * 无变化幂等，不推进 version。
   */
  setPolicy(input: SetPolicyInput): SetPolicyResult
  /** T16 #86：程序层过滤落库 —— Trigger 记原因码并退出 Eval 候选（幂等）。 */
  filterTrigger(input: FilterTriggerInput): SuperAgentTrigger
  /**
   * T16 #86：按 Thread 建批进入语义 Eval（串行：同一 Thread 同时最多一个）。
   * off 模式拒绝；批次 = 该 Thread 全部 pending Trigger，经当前 Policy 重新过
   * Gate（inferred 聚合规则见实现）。未送达不计时。
   */
  startEval(input: StartEvalInput): SuperAgentEval
  /** T16 #86：候选送达 Router —— deadline 从这一刻起算（未送达的 Eval 不超时）。 */
  deliverEval(input: DeliverEvalInput): SuperAgentEval
  /**
   * T16 #86：deadline 到点检查。暂停期间不超时；未到点 no-op。超时重排 2 次，
   * 第 3 次记 unavailable（Trigger 扣住等待人工处置，不回队）。
   */
  expireEval(input: ExpireEvalInput): ExpireEvalResult
  /**
   * T16 #86：Router 提交语义裁决。重新校验 Policy 版本（旧版本不得落地）、
   * 触发器去重与 bot 限制；observe 只记录「本会接受」，auto 建单并落
   * Decision → Mandate → pending Assignment 审计链。
   */
  submitEvalDecision(input: SubmitEvalDecisionInput): SubmitEvalDecisionResult
  /** T20 #90：unavailable Eval 重新评估 —— Trigger 回队、计数清零、落处置审计。 */
  reevaluateEval(input: ReevaluateEvalInput): ReevaluateEvalResult
  /** T20 #90：unavailable Eval 显式忽略 —— Trigger 释放不回队、落处置审计。 */
  dismissEval(input: DismissEvalInput): SuperAgentEval
  /**
   * T16 #86：续接前 revalidate —— 按 Mandate 的来源 Trigger 在当前 Policy 下
   * 重新过 Gate；失效（名单移除/scope 收紧/bot 化/已撤回）则续接被拒。
   */
  revalidateTicket(ticketId: string): RevalidateTicketResult
  /**
   * T17 #87：当前仍可裁决这条人消息的工单（存活非 contextOnly 订阅 +
   * 未交回、未认领的人消息输入）。人消息先归这些工单，Router 只能 stop。
   */
  followupOwners(triggerId: string): string[]
  /** T17 #87：Trigger 是否已被存活的可裁决订阅消费（fast path 生效，不进 Eval）。 */
  fastPathConsumed(triggerId: string): boolean
  /**
   * T17 #87：Worker 交回人消息 —— 交回一次（重复拒绝），订阅保留；
   * 最后一个 owner 交回后消息回流 Eval 恰一次。
   */
  handbackInput(input: HandbackInputInput): HandbackInputResult
  /**
   * T17 #87：Worker 退掉自己对某 Thread 的订阅（只退自己；来源 Thread 与
   * follows 除外）并交回该 Thread 未裁决的人消息。
   */
  markUnrelated(input: MarkUnrelatedInput): MarkUnrelatedResult
  /**
   * #100：Worker 引用相关 Issue/PR 的 Thread —— 只登记上下文订阅（消息到达
   * 但不授权、不唤醒、不产生 follow-up 归属）；幂等，不把可裁决订阅降级。
   */
  followForContext(input: FollowForContextInput): FollowForContextResult
  /**
   * T17 #87：Router attach —— 订阅 Trigger 的全部 Thread 并把消息挂接为工单
   * 输入；人消息归存活 owner 期间被代码拒绝（只能 stop）。
   */
  attachTicket(input: AttachTicketInput): AttachTicketResult
  /**
   * T25 #98：人消息唤醒已结束（非人工停止）工单 —— revalidate 原 Mandate，
   * 通过后重开并落 `resumed` Input；不新建 Eval / Assignment。
   */
  wakeTicket(input: WakeTicketInput): WakeTicketResult
  /**
   * T25 #97：显式 PR 引用 —— 工单跟随外部 Thread（follows）并加入可裁决订阅，
   * 后续 PR 评审/评论可唤醒；重复引用幂等。
   */
  followThread(input: FollowThreadInput): FollowThreadResult
  /**
   * T17 #87：清理过期订阅 —— stopped 立即失效，已结束工单最多保留
   * subscriptionTtlMs（缺省两周）；之后 Source 不再为该 Thread 轮询。
   */
  pruneExpiredSubscriptions(input?: { at?: string }): string[]
  /**
   * T19 #89：Thread 终止（PR 合并/关闭）—— 按来源或 follows 关系结束开放
   * 工单，outcome 落 merged/closed（不压成 completed），follows 保留审计。
   * 幂等：已结束的工单跳过，重放同一终止返回空 endedTickets。
   */
  followsDone(input: FollowsDoneInput): FollowsDoneResult
  /**
   * T18 #88：Outbox 入列（先持久化后执行）。受控 reply 授权链在此校验；
   * messageId 永久去重，同一 open Attention 的 attention 回复只入列一次。
   */
  enqueueOutboxMessage(input: EnqueueOutboxInput): EnqueueOutboxResult
  /** T18 #88：Channel 回写 —— sent 记平台回执、waiting 指数退避、gone 记 dropped。 */
  settleOutboxMessage(input: SettleOutboxInput): SettleOutboxResult
  stageOf(ticketId: string): SuperAgentTicketStage
}
