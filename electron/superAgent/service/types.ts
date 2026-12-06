/**
 * Super Agent 服务层的公共类型、选项与项目运行时状态（从 service.ts 拆出）。
 *
 * 只放类型声明与服务接口，不含行为实现。
 */
import type { SuperAgentAttentionAnswerCommand, SuperAgentAttentionAnswerResult, SuperAgentAttentionBoard, SuperAgentAttentionEvent, SuperAgentAuthorizationPolicySetCommand, SuperAgentAuthorizationPolicySetResult, SuperAgentAuthorizationPolicyView, SuperAgentBindResult, SuperAgentCheckpointInfo, SuperAgentCheckpointRollbackCommand, SuperAgentCheckpointRollbackResult, SuperAgentDispatchCommand, SuperAgentDispatchResult, SuperAgentErrorPayload, SuperAgentEvalReevaluateCommand, SuperAgentEvalReevaluateResult, SuperAgentExecutionPolicyView, SuperAgentHealthCategory, SuperAgentHealthReport, SuperAgentHealthRetryCommand, SuperAgentPolicySetCommand, SuperAgentProblemDismissCommand, SuperAgentQueueSnapshot, SuperAgentRouterMessageCommand, SuperAgentRouterMessageResult, SuperAgentRouterState, SuperAgentSnapshot, SuperAgentSourceCandidate, SuperAgentSourcesView, SuperAgentTakeoverChangedEvent, SuperAgentTakeoverState, SuperAgentTicketAcceptCommand, SuperAgentTicketActionResult, SuperAgentTicketBoard, SuperAgentTicketMessageCommand, SuperAgentTicketMessageResult, SuperAgentTicketProgress, SuperAgentTicketRetryCommand, SuperAgentTicketRetryResult, SuperAgentTicketStopCommand, SuperAgentTicketUpdateEvent, SuperAgentWorkerMessageCommand, SuperAgentWorkerMessageResult, SuperAgentWorkerMirror } from '@/shared/channels/superAgent'
import type { EnqueueOutboxInput, SuperAgentDomain } from '../domain'
import type { SuperAgentOutboxMessage, SuperAgentOutboxStatus, SuperAgentReportKind } from '../model'
import { SuperAgentCheckpointStore } from '../checkpoint'
import { SuperAgentAttentionProjector } from '../attentionProjector'
import { SuperAgentHealthFailureInput, SuperAgentHealthTracker } from '../health'
import { SuperAgentProgressProjector } from '../progressProjector'
import { SuperAgentReviewReminder } from '../reviewReminder'
import type { createSuperAgentScheduler, WorkerLauncher } from '../scheduler'
import { SuperAgentOutbox, SuperAgentOutboxChannel, SuperAgentOutboxLimits } from '../outbox'
import { StartupRecoveryResult } from '../recovery'
import { ProjectStore, ProjectStoreDeps } from '../store'
import { SuperAgentSourcesConfig } from '../sources/config'
import { SourceIngestor } from '../sources/ingestor'
import type { ExternalSource } from '../sources/types'
import type { SuperAgentDomainState } from '../model'
import type { WorkspaceProbe } from '../workspace'
import { SuperAgentExecutor } from '../executor'
import { SuperAgentBackgroundJobs } from '../backgroundJobs'
import { SuperAgentRouterRunner } from '../routerRunner'
import { SuperAgentEvalDriver } from '../evalDriver'
import type { SuperAgentEngineBridge } from '../engineBridge'
import type { SuperAgentTeammateRosterEntry } from '../prompts'

export interface ProjectState {
  seq: number
  router: { sessionId: string; running: boolean } | null
  health: SuperAgentHealthTracker
  domain: SuperAgentDomain
  scheduler: ReturnType<typeof createSuperAgentScheduler>
  /** T06 #76：卡片投影（ticket.updated / ticket.progress 的主进程归一化源）。 */
  projector: SuperAgentProgressProjector
  /** T08 #78：Attention 投影（attention.asked/answered/withdrawn 广播源）。 */
  attentionProjector: SuperAgentAttentionProjector
  /** 正在被只读镜像观察的 ticketId；Executor 接入后据此决定是否广播转录事件。 */
  observedWorkers: Set<string>
  /** T09 #79：当前接管态；每项目同时至多一个，交还/关闭标签时清空。 */
  takeover: { ticketId: string; at: string } | null
  /** T10 #80：review 超时提醒引擎（持久水位 + 周期扫描）。 */
  reviewReminder: SuperAgentReviewReminder
  /**
   * #104：Worker 后台作业注册表（turn 结束后的槽位保留、30 分钟上限、完成唤醒）。
   * 真源是引擎事件（引擎无枚举能力时如实 unknown，见 backgroundJobs.ts 的能力边界）。
   */
  backgroundJobs: SuperAgentBackgroundJobs
  /** #104：刚投递完成后台完成 Input、等新 turn 收尾的工单（防提前释放 hold）。 */
  pendingBackgroundWake: Set<string>
  /**
   * T18 #88：Outbox durable Effect runner。channel 接缝未配置时为 null
   * （消息仍可入列持久化，Channel 适配器接入后续做）。
   */
  outbox: SuperAgentOutbox | null
  /** T11 #81：项目状态 Store（userDataDir 未提供时为 null，纯内存）。 */
  store: ProjectStore<SuperAgentDomainState> | null
  /** T11 #81：open → draining（停止接受命令，有界等在途）→ closed（锁已释放）。 */
  phase: 'open' | 'draining' | 'closed'
  /** T11 #81：本次打开时的启动恢复结果（无持久化时为 null）。 */
  startupRecovery: StartupRecoveryResult | null
  /** T12 #82：检查点存储引用（scheduler 保存、checkpointRollback 回退共用）。 */
  checkpoints: SuperAgentCheckpointStore
  /**
   * Worker 运行时（launcher/投递/停止的真身）。Executor 需要 project 的
   * domain 与 scheduler，只能在 project 落地后挂上；挂上前工单保持排队。
   */
  executor: SuperAgentExecutor | null
  /** Router 运行时：会话归属主进程，建单由回复尾部的协议块驱动。 */
  routerRunner: SuperAgentRouterRunner | null
  /**
   * #99：候选 → Router 评估 → Decision 的闭环驱动；Entities 只有配了引擎接缝
   * （Router 可用）才存在，否则候选只登记不评估。
   */
  evalDriver: SuperAgentEvalDriver | null
  /** T24 #93：Source 轮询器；未配置或装配失败时为 null（不启动任何轮询）。 */
  sourceIngestor: SourceIngestor | null
  /** T24 #93：候选登记（有界）；只暴露事实，不在 service 内建单。 */
  sourceCandidates: SuperAgentSourceCandidate[]
}

export interface SuperAgentServiceOptions {
  /** 健康项变化时回调（IPC 层据此广播 health.changed）。 */
  onHealthChanged?: (repoRoot: string, report: SuperAgentHealthReport) => void
  /** T21：Router 轮次起止时回调（IPC 层据此广播 router-status）。 */
  onRouterStatusChanged?: (repoRoot: string, router: SuperAgentRouterState) => void
  /** Worker 运行起止与领域状态变化；不携带转录，不推进领域 seq。 */
  onWorkerUpdated?: (repoRoot: string, mirror: SuperAgentWorkerMirror) => void
  /**
   * T21：引擎接缝（Executor / RouterRunner 共用）。由生产入口
   * `createBroadcastingSuperAgentService` 注入真实通路；未注入时不建运行时，
   * 工单保持排队、Router 不建会话 —— 领域用例不必加载引擎链路，也不假装启动。
   */
  bridge?: SuperAgentEngineBridge
  /** T20 #90：处置窗口对账用的时钟；测试注入接缝。 */
  now?: () => Date
  /** 队列变化时回调（IPC 层据此广播 queue-changed）。 */
  onQueueChanged?: (repoRoot: string, snapshot: SuperAgentQueueSnapshot) => void
  /** T06 #76：领域事实变化时回调（IPC 层据此广播 ticket-updated）。 */
  onTicketUpdated?: (repoRoot: string, event: SuperAgentTicketUpdateEvent) => void
  /** T06 #76：节流后的轻量进度回调（IPC 层据此广播 ticket-progress）。 */
  onTicketProgress?: (repoRoot: string, progress: SuperAgentTicketProgress) => void
  /** T09 #79：接管/交还时回调（IPC 层据此广播 takeover-changed）。 */
  onTakeoverChanged?: (repoRoot: string, event: SuperAgentTakeoverChangedEvent) => void
  /** T08 #78：Attention 变化时回调（IPC 层据此广播 attention-asked/answered/withdrawn）。 */
  onAttentionEvent?: (repoRoot: string, event: SuperAgentAttentionEvent) => void
  /** Worker 启动接缝；null/缺省 = Executor 未接入，工单保持排队。 */
  launcher?: WorkerLauncher | null
  /** T09 #79：接管输入投递接缝；null/缺省 = Executor 未接入，不假投递。 */
  workerDeliverer?: SuperAgentWorkerDeliverer | null
  /**
   * T10 #80：review 超时提醒配置。hours 缺省取提案默认 24（待产品最终确认，
   * 唯一出处见 reviewReminder.ts 的 DEFAULT_REVIEW_REMINDER_HOURS）；
   * now/sweepIntervalMs 是测试注入接缝。
   */
  reviewReminder?: { hours?: number; now?: () => Date; sweepIntervalMs?: number }
  /**
   * #104：后台作业上限/清扫配置。默认 30 分钟常量（设计 §7.2）；now/maxAgeMs/
   * sweepIntervalMs 是测试注入接缝，不暴露 UI 开关 —— 取值理由见 backgroundJobs.ts。
   */
  backgroundJobs?: { now?: () => number; maxAgeMs?: number; sweepIntervalMs?: number }
  /**
   * T18 #88：Outbox durable Effect 配置。channel 为投递通道接缝（Desktop/
   * IM/GitHub），未提供时不建 runner（消息仍可入列持久化，接入后续做）；
   * limits/now/sweepIntervalMs 是限流与测试注入接缝。
   */
  outbox?: {
    channel?: SuperAgentOutboxChannel | null
    /**
     * #101：启用 desktop 通道 —— 受控 reply 作为 IM 气泡推回 Router 会话。
     * 生产入口 `createBroadcastingSuperAgentService` 打开；未启用时不产生 reply。
     */
    desktop?: boolean
    /**
     * #103：飞书 / GitHub 外部通道发送器。缺省时由 `external` 决定是否按既有
     * 凭据边界（electron/im adapters.json、gh CLI）装配；显式 null 表示禁用。
     */
    feishu?: SuperAgentOutboxChannel | null
    github?: SuperAgentOutboxChannel | null
    /** #103：启用飞书 / GitHub 外部通道（生产入口打开）。 */
    external?: boolean
    limits?: Partial<SuperAgentOutboxLimits>
    now?: () => Date
    sweepIntervalMs?: number
  }
  /**
   * T11 #81：提供后启用每项目持久化与重启恢复（迁移 → 锁 → seq 重放 →
   * 启动恢复顺序）。未提供时保持纯内存行为。
   */
  userDataDir?: string
  /** T11 #81：显式 shutdown 的在途 launch 有界等待；缺省 10 秒。 */
  shutdownTimeoutMs?: number
  /** T11 #81：Store 依赖注入（测试模拟旧进程死亡/陈旧锁）。 */
  storeDeps?: ProjectStoreDeps
  /**
   * T12 #82：工作区探针（开启并行时验证 git 仓库、检查点候选清单用）；
   * 缺省 defaultWorkspaceProbe。
   */
  probe?: WorkspaceProbe
  /**
   * 并行 Worker 上限的可配置安全阀（来自设置 gui-settings.json）。
   * 缺省 10；运行时实时读取，调度按 min(策略值, 上限) 收敛。
   */
  parallelMaxWorkersCap?: () => number
  /**
   * T12 #82：检查点存储（每轮 launch 前保存、按文件人工回退）。内部按
   * repoRoot 分键，跨项目共享单实例；缺省内建（真实 git）。
   */
  checkpoints?: SuperAgentCheckpointStore
  /**
   * T24 #93：项目级 Source 配置。提供 userDataDir 时以 project.json 的
   * `sources` 字段为准；显式提供时覆盖并落盘（首次配置/测试注入）。
   */
  sources?: SuperAgentSourcesConfig
  /**
   * T24 #93：Source 装配接缝。缺省按配置装配飞书 IM HTTP client（凭据复用
   * electron/im 的适配器配置边界）；测试注入可避免真实网络与凭据。
   */
  sourceFactory?: (
    config: SuperAgentSourcesConfig,
    context: { repoRoot: string },
  ) => ExternalSource[]
  /**
   * 队友名册提供者（PA 后续）：Router 每轮人消息尾部注入 [队友名册]，
   * 让它知道有哪些助手、各自擅长什么。返回空数组表示无队友（所有工单
   * 由默认 Worker 执行）。缺省时返回空数组。
   */
  teammateProvider?: () => SuperAgentTeammateRosterEntry[]
}

/** T09 #79：workerMessage 的投递请求（Executor 接入前接缝为 null）。 */
export interface SuperAgentWorkerDeliveryRequest {
  ticketId: string
  /** 已落库 Domain Input 的 inputId：先落库再投递。 */
  inputId: string
  /**
   * #100：消息所属 Trigger。宿主上下文里带给 Worker，handback 围栏据此引用；
   * 桌面接管输入没有 Trigger，为 null。
   */
  triggerId?: string | null
  /** 幂等/对账键。 */
  requestId: string
  /** 项目根：Executor 需要它按同一档配置重新拉起空闲的 Worker 会话。 */
  repoRoot: string
  /** Worker 引擎会话 id（UUIDv5 派生，跨代次与重启稳定）。 */
  sessionId: string
  text: string
}

/**
 * 'accepted' 已接受；'notAccepted' 可证明未接受（允许退回 pending 重投）；
 * 'unknown' 结果未知（转 uncertain + Attention，禁止盲目重投）。
 */
export type SuperAgentWorkerDeliveryOutcome = 'accepted' | 'notAccepted' | 'unknown'

export type SuperAgentWorkerDeliverer = (
  request: SuperAgentWorkerDeliveryRequest,
) => Promise<SuperAgentWorkerDeliveryOutcome>

/** T06 #76：workerReport 的确认结果（幂等确认原结果，duplicate=true）。 */
export interface SuperAgentWorkerReportResult {
  ticketId: string
  reportId: string
  kind: SuperAgentReportKind
  summary: string
  at: string
  duplicate: boolean
  attentionId: string | null
}

/** T11 #81：显式 shutdown 结果 —— 是否在有界时间内完成。 */
export interface SuperAgentShutdownResult {
  repoRoot: string
  /** false = 在途 launch 超时，直接结束 shutdown（下次启动生成恢复代次）。 */
  settledWithinBound: boolean
}

export interface SuperAgentService {
  state(repoRoot: string): SuperAgentSnapshot
  routerBind(repoRoot: string): SuperAgentBindResult
  /**
   * Router 对话（T21）：文本交给主进程 RouterRunner —— 会话工具面为空，
   * Router 只能回答与建单，不能自己动代码。Promise 只表示已受理，不表示回复完成。
   */
  routerMessage(
    repoRoot: string,
    command: SuperAgentRouterMessageCommand,
  ): Promise<SuperAgentRouterMessageResult>
  /** 中止 Router 当前轮次；不影响任何 Worker。 */
  routerAbort(repoRoot: string): Promise<true>
  health(repoRoot: string): SuperAgentHealthReport
  /** T24 #93：Source 只读视图（运行状态 / 候选登记 / 隔离报告）。 */
  sources(repoRoot: string): SuperAgentSourcesView
  /** T20 #90：重新评估 unavailable Eval —— Trigger 回队、计数清零、落审计。 */
  evalReevaluate(
    repoRoot: string,
    command: SuperAgentEvalReevaluateCommand,
  ): SuperAgentEvalReevaluateResult
  /** T20 #90：忽略健康问题 —— eval 主体同时释放对应 Eval；返回最新报告。 */
  problemDismiss(repoRoot: string, command: SuperAgentProblemDismissCommand): SuperAgentHealthReport
  /** T20 #90：重试健康项 —— 清零连续失败计数；返回最新报告。 */
  healthRetry(repoRoot: string, command: SuperAgentHealthRetryCommand): SuperAgentHealthReport
  dispatch(repoRoot: string, command: SuperAgentDispatchCommand): SuperAgentDispatchResult
  queue(repoRoot: string): SuperAgentQueueSnapshot
  /** T06 #76：全量卡片看板 + 领域 seq 水位（断档重拉的基准）。 */
  tickets(repoRoot: string): SuperAgentTicketBoard
  /**
   * T06 #76：Executor 的主进程内部接缝 —— 严格解析 Worker 消息中的唯一
   * Report JSON 块并驱动状态迁移；协议失败抛稳定错误码，由调用方审计。
   */
  workerReport(repoRoot: string, input: { text: string }): SuperAgentWorkerReportResult
  /** 幂等挂 Worker 只读镜像；未知 ticket 抛稳定 ticketNotFound。 */
  workerBind(repoRoot: string, ticketId: string): SuperAgentWorkerMirror
  /** 只停镜像观察，不动领域状态；幂等。 */
  workerUnbind(repoRoot: string, ticketId: string): true
  /** T09 #79：接管 Worker 面板态；同 ticket 幂等，异 ticket 抛 takeoverConflict。 */
  workerTakeover(repoRoot: string, ticketId: string): SuperAgentTakeoverState
  /** T09 #79：交还；幂等，不残留接管态。 */
  workerRelease(repoRoot: string, ticketId: string): true
  /**
   * T09 #79：接管输入 —— 先落 Domain Input（requestId 幂等）再按调度投递；
   * 未接管抛 takeoverRequired。requestId 对账：可证明未接受才重投，
   * 无法确定转 uncertain 并产生 Attention，不盲目重投。
   */
  workerMessage(
    repoRoot: string,
    command: SuperAgentWorkerMessageCommand,
  ): Promise<SuperAgentWorkerMessageResult>
  /** T08 #78：Attention 气泡全量看板（含已回答的审计折叠项）。 */
  attentions(repoRoot: string): SuperAgentAttentionBoard
  /**
   * T08 #78：就地回答 Attention —— 回答作为领域 Input 投递给对应 Worker；
   * 幂等键 requestId，Attention 保持 open 直到 Worker 用 answers 认领。
   */
  attentionAnswer(
    repoRoot: string,
    command: SuperAgentAttentionAnswerCommand,
  ): Promise<SuperAgentAttentionAnswerResult>
  /** T10 #80：接受验收 —— person/review 的显式出口（→ completed）。 */
  ticketAccept(repoRoot: string, command: SuperAgentTicketAcceptCommand): SuperAgentTicketActionResult
  /** T10 #80：停止出口 —— Mandate 撤回 + 工单 stopped，后续自动事件不得重开。 */
  ticketStop(repoRoot: string, command: SuperAgentTicketStopCommand): SuperAgentTicketActionResult
  /**
   * T10 #80：继续追问 —— review 的人消息复用原 Assignment 回到 working；
   * 与 workerMessage 同一套 requestId 对账投递。
   */
  ticketMessage(
    repoRoot: string,
    command: SuperAgentTicketMessageCommand,
  ): Promise<SuperAgentTicketMessageResult>
  /** T10 #80：人工重试 —— 只对 open 的 delivery/blocked/failed 开放，generation+1。 */
  ticketRetry(repoRoot: string, command: SuperAgentTicketRetryCommand): SuperAgentTicketRetryResult
  /** T10 #80：手动扫描一次 review 超时提醒（周期扫描之外的对账/测试接缝）。 */
  sweepReviewReminders(repoRoot: string): number
  /**
   * T18 #88：主进程内部接缝 —— Outbox 入列（先持久化后执行）。受控 reply
   * 的授权链在 Domain 校验；入列成功后立即泵送（channel 未配置时仅落库）。
   * Router / Channel 适配器后续经此投递 acknowledgement/answer/result/
   * attention 与 launch/delivery/relay/reviewReminder。
   */
  outboxEnqueue(
    repoRoot: string,
    command: EnqueueOutboxInput,
  ): { messageId: string; status: SuperAgentOutboxStatus; duplicate: boolean }
  /** T18 #88：读接缝 —— Outbox 全量消息（按落库序），供主进程审计/测试。 */
  outboxQueue(repoRoot: string): SuperAgentOutboxMessage[]
  /** T18 #88：手动泵送一次（测试接缝）；返回本次派发数。 */
  sweepOutbox(repoRoot: string): number
  recordHealthSuccess(repoRoot: string, category: SuperAgentHealthCategory): void
  recordHealthFailure(
    repoRoot: string,
    category: SuperAgentHealthCategory,
    detail?: SuperAgentHealthFailureInput,
  ): void
  /** 序列化任意错误为稳定 payload；未知 code 计入健康。 */
  noteError(repoRoot: string, err: unknown): SuperAgentErrorPayload
  /**
   * T11 #81：显式 shutdown —— 停止接受命令 → 取消在途 launch 调度 →
   * 有界等待在途 Effect 落定 → 关 Store 释放锁。幂等：重复调用直接返回。
   */
  shutdown(repoRoot: string): Promise<SuperAgentShutdownResult>
  /** T11 #81：应用退出时有界关闭全部已打开项目。 */
  shutdownAll(): Promise<SuperAgentShutdownResult[]>
  /** T11 #81：项目暂停（持久领域事实，跨重启保持；阻止新 launch/delivery）。 */
  pause(repoRoot: string): true
  /** T11 #81：解除暂停 —— 补投挂起的 pending 输入并续跑队列。 */
  resume(repoRoot: string): Promise<true>
  /**
   * T25 #96：读取授权策略（T16 的版本化 Policy）。
   * acceptMode 默认 off：外部候选默认不建单，需要显式开启。
   */
  authorizationPolicy(repoRoot: string): SuperAgentAuthorizationPolicyView
  /**
   * T25 #96：授权策略写入 —— 薄封装 domain.setPolicy（缺省子项保持原值、
   * 任一变化 version+1 并丢弃重排运行中 Eval），随后同步投影。
   */
  authorizationPolicySet(
    repoRoot: string,
    command: SuperAgentAuthorizationPolicySetCommand,
  ): Promise<SuperAgentAuthorizationPolicySetResult>
  /** T12 #82：读取执行策略（串行/并行、上限、worktree 形态）。 */
  executionPolicy(repoRoot: string): SuperAgentExecutionPolicyView
  /**
   * T12 #82：执行策略变更 —— 校验顺序：结构校验（resolveExecutionPolicy）→
   * 运行中不热切换（policyChangeBlocked）→ 并行需显式确认（policyConfirmRequired）
   * 与 git 仓库（worktreeUnavailable）→ 落领域事实（持久化）→ applyPolicy 即时生效。
   */
  setExecutionPolicy(
    repoRoot: string,
    command: SuperAgentPolicySetCommand,
  ): Promise<SuperAgentExecutionPolicyView>
  /** T12 #82：最新检查点 + 检查点之后新增的脏文件清单（按文件回退候选）。 */
  checkpoint(repoRoot: string): Promise<SuperAgentCheckpointInfo>
  /** T12 #82：按文件显式回退到检查点状态（不整仓 reset，不做任何自动回滚）。 */
  checkpointRollback(
    repoRoot: string,
    command: SuperAgentCheckpointRollbackCommand,
  ): Promise<SuperAgentCheckpointRollbackResult>
}

/** T12 #82：检查点时已脏文件集合（这些是用户自己的改动，不允许回退）。 */
