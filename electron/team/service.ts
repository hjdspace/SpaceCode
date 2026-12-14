/**
 * 团队服务门面（PA-03 #132）：命令进、投影出。
 *
 * 这是团队域的唯一入口：后续 ticket 的队友、频道、工作流命令都挂到 `execute`，
 * Renderer 不接触数据库。门面只做参数校验、命令分发与投影广播；存储细节在
 * `database.ts`（PA-01）之后。
 *
 * seq 语义：领域事件水位，从 0 起；每次 publish 单调 +1。订阅时先收到一份
 * reason=snapshot 的当前快照，便于 Renderer 立即渲染而不必额外查询。
 * 进度类投影（如执行耗时）在后续 ticket 单独编号，不复用这里的领域 seq。
 */
import { randomUUID } from 'crypto'
import type { TeamDatabase } from './database'
import {
  teamError,
  isTeamDomainError,
  TeamDomainError,
  type TeamErrorCode,
} from './errors'
import {
  appendDmMessageRows,
  countUnreadDmMessages,
  countUnreadDmMessagesByTeammate,
  isDmSessionId,
  loadDmMessageRows,
  markDmConversationsRead,
  markDmLastAssistantUnread,
  normalizeDmMessageBatch,
} from './dmMessages'
import { DEFAULT_TEAM_ID, DEFAULT_TEAM_NAME } from './constants'
import {
  normalizeTeamGroupName,
  readTeamSidebarLayout,
  teamGroupDepth,
  teamSubtreeHeight,
  writeTeamSidebarLayout,
} from './layout'
import {
  archiveTeammateRow,
  defaultTeammateAvatarSeed,
  findTeammateRow,
  insertTeammateRow,
  isTeammateId,
  listTeammateRows,
  normalizeTeammateDraft,
  normalizeTemplateSource,
  rowToTeammate,
  updateTeammateRow,
  updateTeammateStatusRow,
  type TeammateRow,
} from './teammates'
import {
  decideTeammateStatus,
  type TeammateStatusSignal,
} from './teammateStatus'
import { readTeammateOpenWork, transferTeammateAssignments } from './teammateArchive'
import {
  loadMailboxInbox,
  markMailboxRead,
  sendMailboxMessage,
} from './mailbox'
import {
  archiveChannelRow,
  addChannelMemberRow,
  createChannelRow,
  findChannelMessageRow,
  getChannelSummary,
  listChannelRows,
  loadChannelMessagesRow,
  markChannelReadRow,
  normalizeAuthorKind,
  normalizeChannelDirectories,
  normalizeChannelInstructions,
  normalizeChannelName,
  normalizeChannelPurpose,
  normalizeMemberId,
  normalizeMemberRole,
  normalizeMessageBody,
  normalizeMessageId,
  normalizeReplyTo,
  normalizeThroughSeq,
  removeChannelMemberRow,
  requireActiveChannel,
  requireChannelRow,
  sendChannelMessageRow,
  unarchiveChannelRow,
  updateChannelRow,
  listChannelMembersRow,
  getChannelLastMessageRow,
  getChannelUnreadCountRow,
} from './channels'
import {
  createChannelTaskRow,
  findChannelTaskRow,
  listChannelTaskRows,
  normalizeTaskBody,
  normalizeTaskId,
  normalizeTaskState,
  normalizeTaskTitle,
  updateChannelTaskStatusRow,
} from './channelTasks'
import { listChannelApprovalRows } from './channelTaskApprovals'
import {
  createAgentMemory,
  deleteAgentMemory,
  listAgentMemories,
  setAgentMemoryInclusion,
  updateAgentMemoryText,
} from './agentMemories'
import type { AgentMemoryReviewService } from './agentMemoryReview'
import type { TeammateTransferService } from './teammateTransfer'
import {
  createChannelOrchestrator,
  type ChannelContext,
  type ChannelExecutor,
  type ChannelOrchestrator,
} from './channelOrchestration'
import {
  buildWorkflowRunSnapshot,
  createWorkflowRow,
  deleteWorkflowRow,
  getWorkflowRow,
  isWorkflowIdValue,
  listWorkflowRows,
  normalizeWorkflowState,
  normalizeWorkflowSteps,
  normalizeWorkflowGraph,
  setWorkflowStateRow,
  updateWorkflowRow,
} from './workflows'
import {
  createWorkflowRunRow,
  getWorkflowRunRow,
  isWorkflowRunIdValue,
  listWorkflowRunRows,
  updateWorkflowRunStateRow,
} from './workflowRuns'
import {
  deleteWorkflowScheduleRow,
  findWorkflowScheduleRow,
  isWorkflowScheduleEnabled,
  normalizeWorkflowScheduleDraft,
  normalizeWorkflowMissedPolicy,
  setWorkflowScheduleEnabledRow,
  upsertWorkflowScheduleRow,
  type WorkflowScheduleRow,
} from './workflowSchedule'
import {
  deleteWorkflowTriggerRow,
  listWorkflowTriggerSummaries,
  normalizeWorkflowTriggerDraft,
  setWorkflowTriggerEnabledRow,
  upsertWorkflowTriggerRow,
} from './workflowTriggers'
import {
  createWebhookSecret,
  createWorkflowWebhookRow,
  findWorkflowWebhookRow,
  listWorkflowWebhookRowsForTeammate,
  revokeWorkflowWebhookRow,
  rotateWorkflowWebhookSecretRow,
  type WorkflowWebhookRow,
} from './webhookStore'
import type { WebhookSecretCipher } from './webhookSecretCipher'
import type { WorkflowGithubConnector } from './workflowGithub'
import {
  createWorkflowExecutor,
  type WorkflowExecutor,
  type WorkflowExecutorHooks,
} from './workflowExecutor'
import {
  readAutomationAgentStates,
  upsertAutomationAgentState,
} from '../automation/store'
import {
  AUTOMATION_MAX_RUNS_PER_HOUR,
  AUTOMATION_PAYLOAD_MAX_LENGTH,
  type AutomationAgentState,
} from '@/shared/automation'
import {
  ROUTER_TEAMMATE_ID,
  TEAM_CHANNEL_TASK_ACTIONS,
  TEAM_GROUP_MAX_DEPTH,
  TEAM_ID_MAX_LENGTH,
  TEAMMATE_STATUSES,
  type TeamCommandValue,
  type TeammateStatus,
  type TeamDmAppendResult,
  type TeamDmMessagePage,
  type TeamHealthReport,
  type TeamProjectionEvent,
  type TeamProjectionReason,
  type TeamSidebarLayout,
  type TeamState,
  type TeamSummary,
  type TeamGroup,
  type TeammateArchivePreview,
  type TeammateSummary,
  type TeamMailboxSendResult,
  type TeamMailboxMessagePage,
  type MailboxAttachment,
  type ChannelSummary,
  type ChannelMemberSummary,
  type ChannelMessagePage,
  type ChannelMessageSummary,
  type ChannelMarkReadResult,
  type ChannelSidebarItem,
  type ChannelTaskSummary,
  type ChannelTaskState,
  type ChannelTaskAction,
  type ChannelTaskPath,
  type ChannelDispatchResult,
  type ChannelApprovalSummary,
  type WorkflowSummary,
  type WorkflowRunSummary,
  type WorkflowScheduleSummary,
  type WorkflowTriggerSummary,
  type WorkflowWebhookSecretResult,
  type WorkflowWebhookSummary,
  type AgentMemoryInclusion,
  type AgentMemorySummary,
  parseAgentMemoryInclusion,
} from '@/shared/channels/team'

export interface CreateTeamServiceOptions {
  db: TeamDatabase
  now?: () => Date
  /** 测试注入稳定 ID；缺省使用随机 UUID。 */
  newTeammateId?: () => string
  /** 测试注入稳定分组 ID；缺省使用随机 UUID。 */
  newGroupId?: () => string
  /** 测试注入稳定 Mailbox 消息 ID；缺省使用随机 UUID。 */
  newMessageId?: () => string
  /** 测试注入稳定 Channel ID；缺省使用随机 UUID。 */
  newChannelId?: () => string
  /** 测试注入稳定 Channel Task ID；缺省使用随机 UUID。 */
  newChannelTaskId?: () => string
  /** 测试注入稳定 Workflow ID；缺省使用随机 UUID。 */
  newWorkflowId?: () => string
  /** 测试注入稳定 Workflow Run ID；缺省使用随机 UUID。 */
  newWorkflowRunId?: () => string
  /** 测试注入稳定 Webhook 路由 ID；缺省使用随机 UUID。 */
  newWebhookRouteId?: () => string
  /** Webhook 投递地址的宿主来源（如 `http://127.0.0.1:43111`）；未就绪时返回 null。 */
  webhookBaseUrl?: () => string | null
  /** Webhook secret 的加解密；未注入时 webhook 命令返回 unavailable。 */
  webhookSecretCipher?: WebhookSecretCipher
  workflowGithub?: WorkflowGithubConnector
  /**
   * PA-22 #151：Workflow 执行器的 teammate 步骤运行器。
   * 生产由上层注入真实引擎桥接；测试注入假。
   * 缺省为 null —— 不注入时 start/run 命令只创建 Run 记录但不执行步骤
   *（用于纯 CRUD 场景或尚未接入引擎的环境）。
   */
  stepRunner?: WorkflowExecutorHooks['runStep']
  graphNodeRunner?: WorkflowExecutorHooks['runNode']
  outputRunner?: WorkflowExecutorHooks['runOutput']
  /**
   * #160 投递回调：需要唤醒收件人 DM 的命令（自动回流）写入成功后，
   * 由宿主把它推给渲染层。工具面的 send_message 不经过门面，由 MCP 宿主直接广播。
   */
  onMailboxDelivered?: (result: TeamMailboxSendResult, teamId: string) => void
  /**
   * #163 运行收口回调：Run 进入终态（completed / failed / stopped）时调用一次。
   * 宿主据此接线 run_completion 事件触发；重复调用同一 Run 只通知一次。
   */
  onWorkflowRunSettled?: (run: WorkflowRunSummary) => void
  /**
   * #163 频道消息回调：消息落库成功后调用，宿主据此接线 channel_mention 事件触发。
   * 回调异常不会影响消息写入本身。
   */
  onChannelMessageSent?: (message: ChannelMessageSentInfo) => void
  /**
   * #164 频道任务执行器：生产注入真实引擎桥接，测试注入假实现。
   * 缺省为 null —— 此时 respond 只建任务不投递，生命周期命令仍可改状态。
   */
  channelExecutor?: ChannelExecutor | null
  /** 测试注入稳定审批 ID；缺省使用随机 UUID。 */
  newChannelApprovalId?: () => string
  /** #164 任务投影变化回调（宿主据此广播给渲染层）。 */
  onChannelTaskChanged?: (task: ChannelTaskSummary) => void
  /** #164 审批投影变化回调。 */
  onChannelApprovalChanged?: (approval: ChannelApprovalSummary) => void
  /**
   * #167 助手记忆：DM 消息落库回调。后台 review 只关心规范 DM 的 assistant 回合，
   * 由宿主注入 review 服务（门面不直接持有计时器）。
   */
  onDmMessagesAppended?: (info: {
    sessionId: string
    teamId: string
    teammateId: string
    messages: Array<{ role: string; content?: string }>
  }) => void
  /** #167 后台 review 服务：applyReview / discardReview / chatCleared 命令的落点。 */
  memoryReview?: AgentMemoryReviewService | null
  /**
   * #168 本地脚本开关变化：宿主据此起停 loopback 服务并刷新凭据。
   * 门面只写开关行，不直接持有 HTTP 服务器。
   */
  onAutomationSettingsChanged?: (teammateId: string) => void
  /**
   * #172 迁移服务：未注入时 transfer/template 命令返回 unavailable。
   * 由宿主提供 MCP 定义读取与技能正文读取两个外部数据源。
   */
  transfer?: TeammateTransferService | null
}

/** 频道消息写入事件的宿主投影（#163：事件触发接缝）。 */
export interface ChannelMessageSentInfo {
  channelId: string
  channelName: string
  teamId: string
  messageId: string
  authorId: string
  body: string
}

export type TeamProjectionListener = (event: TeamProjectionEvent) => void

export interface TeamService {
  /** 读取团队状态投影；提供 teamId 时只返回该团队，不存在则 teamNotFound。 */
  state(teamId?: string): TeamState
  /** 数据库健康报告；底层不可用时抛 databaseUnavailable。 */
  health(): TeamHealthReport
  /** 统一命令入口；未知命令返回 unknownCommand，形态非法返回 invalidCommand。 */
  execute(command: unknown): TeamCommandValue
  /** 异步命令入口（workflow run/stop/retry/approve）；同步命令仍走 execute。 */
  executeAsync(command: unknown): Promise<TeamCommandValue>
  /** 订阅投影变化；订阅时立即收到当前快照，返回退订函数。 */
  subscribe(listener: TeamProjectionListener): () => void
  /** 本轮命令落地后推进水位并广播；后续 ticket 的写命令在提交成功后调用。 */
  publish(reason?: TeamProjectionReason): TeamProjectionEvent
  /**
   * 主进程 turn 观测写状态（#161）。renderer 没有对应命令 —— 状态只能来自
   * 真实运行事实；非法转换记日志后返回 false。
   */
  observeTeammateStatus(signal: TeammateStatusSignal): boolean
  /** 会话 → DM 属主队友（#161）；非 DM 会话或未登记返回 null。 */
  resolveDmTeammate(sessionId: string): string | null
  /** 启动恢复（#164）：把崩溃时卡住的任务折回队列并重新调度。 */
  recoverChannelTasks(): Promise<ChannelTaskSummary[]>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** teamId 可为空（读取全部团队）；提供时必须是长度受限的非空字符串。 */
function normalizeTeamId(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (
    typeof value !== 'string' ||
    value.trim() === '' ||
    value.length > TEAM_ID_MAX_LENGTH
  ) {
    throw teamError('invalidTeamId')
  }
  return value
}

function readCommandType(command: unknown): string {
  if (!isRecord(command)) throw teamError('invalidCommand')
  const type = command.type
  if (typeof type !== 'string' || type.trim() === '') {
    throw teamError('invalidCommand')
  }
  return type
}

function readCommandTeamId(command: Record<string, unknown>): string | undefined {
  return normalizeTeamId(command.teamId)
}

export function createTeamService(options: CreateTeamServiceOptions): TeamService {
  const { db } = options
  const now = options.now ?? (() => new Date())
  const newTeammateId = options.newTeammateId ?? (() => randomUUID())
  const newGroupId = options.newGroupId ?? (() => randomUUID())
  const newMessageId = options.newMessageId ?? (() => randomUUID())
  const newChannelId = options.newChannelId ?? (() => randomUUID())
  const newChannelTaskId = options.newChannelTaskId ?? (() => randomUUID())
  const newWorkflowId = options.newWorkflowId ?? (() => randomUUID())
  const newWorkflowRunId = options.newWorkflowRunId ?? (() => randomUUID())
  const stepRunner = options.stepRunner
  const graphNodeRunner = options.graphNodeRunner
  const outputRunner = options.outputRunner
  const workflowGithub = options.workflowGithub
  const deliveryListener = options.onMailboxDelivered
  const onWorkflowRunSettled = options.onWorkflowRunSettled
  const onChannelMessageSent = options.onChannelMessageSent
  const newChannelApprovalId = options.newChannelApprovalId ?? (() => randomUUID())
  const onDmMessagesAppended = options.onDmMessagesAppended
  const memoryReview = options.memoryReview ?? null
  const transfer = options.transfer ?? null
  /** 已通知过收口的 Run：一个 Run 只按第一次进入终态通知一次。 */
  const settledRunIds = new Set<string>()
  const listeners = new Set<TeamProjectionListener>()
  let seq = 0
  /** #164 频道编排器：在主进程内统一调度任务与审批。 */
  let orchestrator: ChannelOrchestrator | null = null

  /**
   * Run 进入终态后通知宿主（#163）。
   * 宿主回调故障不能回滚业务命令，也不能让一条 Run 被通知两次。
   */
  function notifyWorkflowRunSettled(runId: string): void {
    if (!onWorkflowRunSettled) return
    const run = withDatabase(() => getWorkflowRunRow(db.connection, runId))
    if (!run) return
    if (run.state !== 'completed' && run.state !== 'failed' && run.state !== 'stopped') return
    if (settledRunIds.has(runId)) return
    settledRunIds.add(runId)
    try {
      onWorkflowRunSettled(run)
    } catch {
      // 事件触发接线失败不影响 Run 的最终状态；Run 本身已落库。
    }
  }

  /** 领域错误原样抛出；底层异常压成稳定 databaseUnavailable。 */
  function withDatabase<T>(run: () => T): T {
    try {
      return run()
    } catch (err) {
      if (isTeamDomainError(err)) throw err
      throw teamError('databaseUnavailable')
    }
  }

  /** 频道消息落库后通知宿主（#163 事件触发 / #164 编排广播共用）。 */
  function notifyChannelMessageSent(
    channelId: string,
    messageId: string,
    authorId: string,
    body: string,
  ): void {
    if (!onChannelMessageSent) return
    try {
      const channel = withDatabase(() => getChannelSummary(db.connection, channelId))
      if (!channel) return
      onChannelMessageSent({
        channelId,
        channelName: channel.name,
        teamId: channel.teamId,
        messageId,
        authorId,
        body,
      })
    } catch {
      // 事件触发接线失败不影响消息写入；消息已经落库。
    }
  }

  /**
   * 读取频道编排上下文（#164）：成员人格、协调者与最近消息。
   * 频道不存在返回 null。
   */
  function loadChannelContext(channelId: string): ChannelContext | null {
    const channel = withDatabase(() => getChannelSummary(db.connection, channelId))
    if (!channel) return null
    const members = withDatabase(() => listChannelMembersRow(db.connection, channelId))
    const teamId = channel.teamId
    const teammateRows = withDatabase(() => listTeammateRows(db.connection, teamId))
    const byId = new Map(teammateRows.map((row) => [row.id, row]))
    const page = withDatabase(() =>
      loadChannelMessagesRow(db.connection, { channelId, limit: 20 }),
    )
    return {
      id: channel.id,
      name: channel.name,
      purpose: channel.purpose ?? '',
      instructions: channel.instructions ?? '',
      coordinatorId: channel.coordinatorId ?? null,
      members: members.map((member) => {
        const row = byId.get(member.memberId)
        return {
          id: member.memberId,
          role: member.role,
          name: row?.name ?? member.memberId,
          title: row?.title ?? '',
          instructions: row?.instructions ?? '',
          archivedAt: row?.archivedAt ?? null,
        }
      }),
      recentMessages: page.messages.map((message) => ({
        authorId: message.authorId,
        body: message.body,
      })),
    }
  }

  /**
   * 频道编排器（#164）：惰性创建，避免纯 CRUD 场景也构造引擎接缝。
   * 落库回答与宿主通知都复用门面内的同一套写路径。
   */
  function getOrchestrator(): ChannelOrchestrator {
    if (orchestrator) return orchestrator
    orchestrator = createChannelOrchestrator({
      db: db.connection,
      now,
      newTaskId: newChannelTaskId,
      newApprovalId: newChannelApprovalId,
      executor: options.channelExecutor ?? null,
      loadChannel: loadChannelContext,
      loadMessageBody: (channelId, messageId) =>
        withDatabase(() => findChannelMessageRow(db.connection, channelId, messageId))?.body ?? null,
      appendMessage: (input) => {
        const messageId = newMessageId()
        const message = withDatabase(() =>
          sendChannelMessageRow(db.connection, {
            channelId: input.channelId,
            messageId,
            authorId: input.authorId,
            authorKind: input.authorKind,
            body: input.body,
            replyToMessageId: input.replyToMessageId,
            at: now().toISOString(),
          }),
        )
        notifyChannelMessageSent(input.channelId, message.id, input.authorId, input.body)
        return message.id
      },
      emitTask: options.onChannelTaskChanged,
      emitApproval: options.onChannelApprovalChanged,
    })
    return orchestrator
  }

  function readTeams(teamId?: string): TeamSummary[] {
    return withDatabase(() => {
      const columns = `SELECT id, name, created_at AS createdAt, updated_at AS updatedAt FROM teams`
      const rows = teamId
        ? db.connection.prepare(`${columns} WHERE id = ?`).all(teamId)
        : db.connection.prepare(`${columns} ORDER BY created_at ASC, id ASC`).all()
      return rows as TeamSummary[]
    })
  }

  function readTeammates(teamId?: string): TeammateSummary[] {
    return withDatabase(() => listTeammateRows(db.connection, teamId))
  }

  function readLayout(teamId: string): TeamSidebarLayout {
    return withDatabase(() => readTeamSidebarLayout(db.connection, teamId))
  }

  function buildState(teamId?: string): TeamState {
    const teammates = readTeammates(teamId)
    const unreadByTeammate = withDatabase(() =>
      countUnreadDmMessagesByTeammate(db.connection),
    )
    const dmUnread: Record<string, number> = {}
    for (const teammate of teammates) {
      const count = unreadByTeammate[teammate.id]
      if (count) dmUnread[teammate.id] = count
    }
    return {
      seq,
      asOf: now().getTime(),
      teams: readTeams(teamId),
      teammates,
      layout: readLayout(teamId ?? DEFAULT_TEAM_ID),
      dmUnread,
      automation: withDatabase(() => readAutomationAgentStates(db.connection)),
    }
  }

  function state(teamId?: string): TeamState {
    const normalized = normalizeTeamId(teamId)
    const projection = buildState(normalized)
    if (normalized !== undefined && projection.teams.length === 0) {
      throw teamError('teamNotFound', { teamId: normalized })
    }
    return projection
  }

  function health(): TeamHealthReport {
    try {
      const report = db.health()
      return {
        ...report,
        updatedAt: now().toISOString(),
      }
    } catch (err) {
      if (err instanceof TeamDomainError) throw err
      throw teamError('databaseUnavailable')
    }
  }

  function teamExists(teamId: string): boolean {
    return withDatabase(() => {
      const row = db.connection.prepare('SELECT 1 AS present FROM teams WHERE id = ?').get(teamId)
      return row !== undefined
    })
  }

  function ensureDefaultTeam(at: string): void {
    withDatabase(() => {
      db.connection
        .prepare('INSERT OR IGNORE INTO teams(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
        .run(DEFAULT_TEAM_ID, DEFAULT_TEAM_NAME, at, at)
    })
  }

  /**
   * 写命令的 team 归属：显式 teamId 必须存在；缺省落默认团队。
   * 创建/导入允许按需建默认团队；编辑/归档只在默认团队里找，不凭空造团队。
   */
  function resolveWriteTeamId(rawTeamId: unknown, ensureDefault: boolean): string {
    const normalized = normalizeTeamId(rawTeamId)
    if (normalized !== undefined) {
      if (!teamExists(normalized)) throw teamError('teamNotFound', { teamId: normalized })
      return normalized
    }
    if (ensureDefault) ensureDefaultTeam(now().toISOString())
    return DEFAULT_TEAM_ID
  }

  function readTeammate(teamId: string, teammateId: string): TeammateSummary {
    const row = withDatabase(() => findTeammateRow(db.connection, teamId, teammateId))
    if (!row) throw teamError('teammateNotFound', { teammateId })
    return rowToTeammate(row)
  }

  function insertTeammate(rawTeamId: unknown, draft: unknown): TeammateSummary {
    const id = newTeammateId()
    const teammate = normalizeTeammateDraft(draft, defaultTeammateAvatarSeed(id))
    const teamId = resolveWriteTeamId(rawTeamId, true)
    const at = now().toISOString()
    withDatabase(() =>
      insertTeammateRow(db.connection, { id, teamId, teammate, at }),
    )
    const summary = readTeammate(teamId, id)
    publish('changed')
    return summary
  }

  function updateTeammate(record: Record<string, unknown>): TeammateSummary {
    const teammateId = record.teammateId
    if (!isTeammateId(teammateId)) throw teamError('invalidTeammateId')
    const patch = record.patch
    if (!isRecord(patch)) throw teamError('invalidTeammateInput')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const row = withDatabase(() => findTeammateRow(db.connection, teamId, teammateId))
    if (!row) throw teamError('teammateNotFound', { teammateId })
    if (row.archived_at !== null) throw teamError('teammateArchived', { teammateId })

    const merged: Record<string, unknown> = { ...rowToTeammate(row) }
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) merged[key] = value
    }
    const teammate = normalizeTeammateDraft(merged, row.avatar_seed)
    if (patch.avatarSeed === '') {
      teammate.avatarSeed = defaultTeammateAvatarSeed(teammateId)
    }
    const at = now().toISOString()
    withDatabase(() =>
      updateTeammateRow(db.connection, { id: teammateId, teammate, at }),
    )
    const summary = readTeammate(teamId, teammateId)
    publish('changed')
    return summary
  }

  /** 归档预览/归档共用的前置校验：定位同团队、未归档的目标队友。 */
  function requireActiveTeammate(record: Record<string, unknown>): {
    teamId: string
    row: TeammateRow
  } {
    const teammateId = record.teammateId
    if (!isTeammateId(teammateId)) throw teamError('invalidTeammateId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const row = withDatabase(() => findTeammateRow(db.connection, teamId, teammateId))
    if (!row) throw teamError('teammateNotFound', { teammateId })
    if (row.archived_at !== null) throw teamError('teammateArchived', { teammateId })
    return { teamId, row }
  }

  /**
   * 归档预览（PA-07）：确认对话框据此列出受影响的未完成工单数量。
   * 与归档同一套校验：未知 / 已归档的队友一律稳定拒绝。
   */
  function archiveTeammatePreview(record: Record<string, unknown>): TeammateArchivePreview {
    const { teamId, row } = requireActiveTeammate(record)
    const work = withDatabase(() => readTeammateOpenWork(db.connection, teamId, row.id))
    return { teammateId: row.id, ...work }
  }

  /**
   * 归档交接目标的校验：缺省 Router；显式给出时不得是被归档队友自身，
   * 且必须存在于同团队且未归档。Router 是保留 ID，始终可交接。
   */
  function resolveHandoverTarget(
    teamId: string,
    archivedTeammateId: string,
    raw: unknown,
  ): string {
    if (raw === undefined || raw === null) return ROUTER_TEAMMATE_ID
    if (!isTeammateId(raw)) throw teamError('invalidTeammateId')
    if (raw === archivedTeammateId) throw teamError('invalidTeammateInput')
    if (raw === ROUTER_TEAMMATE_ID) return ROUTER_TEAMMATE_ID
    const row = withDatabase(() => findTeammateRow(db.connection, teamId, raw))
    if (!row) throw teamError('teammateNotFound', { teammateId: raw })
    if (row.archived_at !== null) throw teamError('teammateArchived', { teammateId: raw })
    return raw
  }

  /**
   * 归档队友（PA-07）：未完成的 Assignment 先交接（缺省 Router），再归档；
   * 两者在同一个事务里落库，中途失败整体回滚，不出现半归档状态。
   * 每次交接写审计台账，历史 DM 与审计记录保留，绝不静默硬删除。
   */
  function archiveTeammate(record: Record<string, unknown>): TeammateSummary {
    const { teamId, row } = requireActiveTeammate(record)
    const teammateId = row.id

    const handoverTo = resolveHandoverTarget(teamId, teammateId, record.handoverTeammateId)
    const at = now().toISOString()
    withDatabase(() =>
      db.transaction(() => {
        transferTeammateAssignments(db.connection, {
          teamId,
          fromTeammateId: teammateId,
          toTeammateId: handoverTo,
          at,
        })
        archiveTeammateRow(db.connection, teammateId, at)
        // #169：队友被归档后它参与的工作流不应再被旧 webhook 唤醒。
        for (const webhook of listWorkflowWebhookRowsForTeammate(db.connection, teammateId)) {
          revokeWorkflowWebhookRow(db.connection, {
            routeId: webhook.id,
            reason: 'teammate_archived',
            at,
          })
        }
      }),
    )
    const summary = readTeammate(teamId, teammateId)
    publish('changed')
    return summary
  }

  function importTeammate(record: Record<string, unknown>): TeammateSummary {
    const template = record.template
    if (!isRecord(template)) throw teamError('invalidTeammateTemplate')
    normalizeTemplateSource(template.source)
    return insertTeammate(record.teamId, template)
  }

  /** 布局写命令的收尾：落库、广播、回读已修复布局。 */
  function commitLayout(
    teamId: string,
    next: TeamSidebarLayout,
  ): TeamSidebarLayout {
    withDatabase(() =>
      writeTeamSidebarLayout(db.connection, teamId, next, now().toISOString()),
    )
    publish('changed')
    return readLayout(teamId)
  }

  function renameLayoutGroup(record: Record<string, unknown>): TeamSidebarLayout {
    const teamId = resolveWriteTeamId(record.teamId, false)
    const layout = readLayout(teamId)
    const group = requireLayoutGroup(layout, record.groupId)
    const name = normalizeTeamGroupName(record.name, layout.groups, group.id)
    const next: TeamSidebarLayout = {
      ...layout,
      revision: layout.revision + 1,
      groups: layout.groups.map((entry) =>
        entry.id === group.id ? { ...entry, name } : entry,
      ),
    }
    return commitLayout(teamId, next)
  }

  /** 删除分组：子分组与直接成员上移一层（顶层分组成员回未分组），成员本身不删。 */
  function deleteLayoutGroup(record: Record<string, unknown>): TeamSidebarLayout {
    const teamId = resolveWriteTeamId(record.teamId, false)
    const layout = readLayout(teamId)
    const group = requireLayoutGroup(layout, record.groupId)

    const groups = layout.groups
      .filter((entry) => entry.id !== group.id)
      .map((entry) =>
        entry.parentId === group.id ? { ...entry, parentId: group.parentId } : entry,
      )
    const memberAssignments: Record<string, string> = {}
    for (const [memberId, groupId] of Object.entries(layout.memberAssignments)) {
      if (groupId === group.id) {
        if (group.parentId !== null) memberAssignments[memberId] = group.parentId
      } else {
        memberAssignments[memberId] = groupId
      }
    }
    const next: TeamSidebarLayout = {
      ...layout,
      revision: layout.revision + 1,
      groups,
      memberAssignments,
    }
    return commitLayout(teamId, next)
  }

  function moveLayoutGroup(record: Record<string, unknown>): TeamSidebarLayout {
    const teamId = resolveWriteTeamId(record.teamId, false)
    const layout = readLayout(teamId)
    const group = requireLayoutGroup(layout, record.groupId)

    let parentId: string | null = null
    if (record.parentId !== undefined && record.parentId !== null) {
      const parent = requireLayoutGroup(layout, record.parentId)
      if (parent.id === group.id) throw teamError('invalidLayout')
      parentId = parent.id
      const byId = new Map(layout.groups.map((entry) => [entry.id, entry] as const))
      // 环：目标父级在自身的子孙链上（含直接子分组）
      let cursor: TeamGroup | undefined = parent
      while (cursor) {
        if (cursor.id === group.id) throw teamError('invalidLayout')
        cursor = cursor.parentId !== null ? byId.get(cursor.parentId) : undefined
      }
      // 深度：被移动子树挂到新父级后，最深点不得超过层数上限
      const subtreeDepth = teamSubtreeHeight(group, byId)
      if (teamGroupDepth(parent, byId) + subtreeDepth > TEAM_GROUP_MAX_DEPTH) {
        throw teamError('groupDepthExceeded', { limit: TEAM_GROUP_MAX_DEPTH })
      }
    }

    // 挂到新父级末尾：从原位移除，追加到数组尾部（兄弟顺序 = 数组相对顺序）
    const groups = [
      ...layout.groups.filter((entry) => entry.id !== group.id),
      { ...group, parentId },
    ]
    const next: TeamSidebarLayout = {
      ...layout,
      revision: layout.revision + 1,
      groups,
    }
    return commitLayout(teamId, next)
  }

  /** 布局成员可以是队友，也可以是频道（同一分组结构复用）。 */
  function layoutMemberExists(teamId: string, memberId: string): boolean {
    const teammate = withDatabase(() => findTeammateRow(db.connection, teamId, memberId))
    if (teammate) return true
    return withDatabase(() => getChannelSummary(db.connection, memberId)?.teamId === teamId)
  }

  function moveLayoutMember(record: Record<string, unknown>): TeamSidebarLayout {
    const teamId = resolveWriteTeamId(record.teamId, false)
    const memberId = record.memberId
    if (!isTeammateId(memberId)) throw teamError('invalidTeammateId')
    if (!layoutMemberExists(teamId, memberId)) {
      throw teamError('teammateNotFound', { teammateId: memberId })
    }

    const layout = readLayout(teamId)
    let groupId: string | null = null
    if (record.groupId !== undefined && record.groupId !== null) {
      groupId = requireLayoutGroup(layout, record.groupId).id
    }

    let beforeMemberId: string | null = null
    const rawBefore = record.beforeMemberId
    if (rawBefore !== undefined && rawBefore !== null) {
      if (!isTeammateId(rawBefore)) throw teamError('invalidTeammateId')
      const anchor = rawBefore
      if (!layoutMemberExists(teamId, anchor)) {
        throw teamError('teammateNotFound', { teammateId: anchor })
      }
      // 锚点必须已在目标分组，否则插入位置无意义
      const anchorGroup = layout.memberAssignments[anchor] ?? null
      if (anchorGroup !== groupId) throw teamError('invalidLayout')
      beforeMemberId = anchor
    }

    const memberAssignments = { ...layout.memberAssignments }
    if (groupId === null) delete memberAssignments[memberId]
    else memberAssignments[memberId] = groupId

    const orderWithout = layout.memberOrder.filter((id) => id !== memberId)
    const memberOrder =
      beforeMemberId === null
        ? [...orderWithout, memberId]
        : orderWithout.flatMap((id) => (id === beforeMemberId ? [memberId, id] : [id]))

    const next: TeamSidebarLayout = {
      ...layout,
      revision: layout.revision + 1,
      memberAssignments,
      memberOrder,
    }
    return commitLayout(teamId, next)
  }

  function requireLayoutGroup(
    layout: TeamSidebarLayout,
    groupId: unknown,
  ): TeamGroup {
    if (typeof groupId !== 'string' || groupId.trim() === '') {
      throw teamError('groupNotFound')
    }
    const group = layout.groups.find((entry) => entry.id === groupId)
    if (!group) throw teamError('groupNotFound', { groupId })
    return group
  }

  function createLayoutGroup(record: Record<string, unknown>): TeamSidebarLayout {
    const teamId = resolveWriteTeamId(record.teamId, true)
    const layout = readLayout(teamId)
    const name = normalizeTeamGroupName(record.name, layout.groups)
    let parentId: string | null = null
    if (record.parentId !== undefined && record.parentId !== null) {
      const parent = requireLayoutGroup(layout, record.parentId)
      parentId = parent.id
      const byId = new Map(layout.groups.map((group) => [group.id, group] as const))
      // 新组深度 = 父组深度 + 1；超上限拒绝
      if (teamGroupDepth(parent, byId) + 1 > TEAM_GROUP_MAX_DEPTH) {
        throw teamError('groupDepthExceeded', { limit: TEAM_GROUP_MAX_DEPTH })
      }
    }
    const next: TeamSidebarLayout = {
      ...layout,
      revision: layout.revision + 1,
      groups: [...layout.groups, { id: newGroupId(), name, parentId }],
    }
    return commitLayout(teamId, next)
  }

  /**
   * DM 消息批量落库（PA-09）：写命令，显式 teamId 必须存在；缺省落默认团队。
   * 幂等 upsert —— 流式收尾重写同一 message id 只保留最终内容。
   * 刻意不校验队友存在 / 未归档：Router 到 PA-14 才有实体行；归档队友的
   * 在途轮次仍要把最终回复落库（消息是既成事实，不是新动作）。
   */
  function appendDmMessages(record: Record<string, unknown>): TeamDmAppendResult {
    const sessionId = record.sessionId
    if (!isDmSessionId(sessionId)) throw teamError('invalidCommand')
    const teammateId = record.teammateId
    if (!isTeammateId(teammateId)) throw teamError('invalidTeammateId')
    const messages = normalizeDmMessageBatch(record.messages)
    const teamId = resolveWriteTeamId(record.teamId, true)
    const at = now().toISOString()
    // 未读只由 assistant 消息贡献：user 批次（含历史迁移灌入）不需要读位表。
    const affectsUnread = messages.some(entry => entry.role === 'assistant')
    const { result, unreadChanged } = withDatabase(() => {
      const before = affectsUnread
        ? countUnreadDmMessages(db.connection, { teamId, teammateId })
        : 0
      const appended = appendDmMessageRows(db.connection, {
        sessionId,
        teamId,
        teammateId,
        messages,
        at,
      })
      const after = affectsUnread
        ? countUnreadDmMessages(db.connection, { teamId, teammateId })
        : 0
      return { result: appended, unreadChanged: before !== after }
    })
    // 只有未读数真的变化才广播：流式 upsert 与 user 消息不触发无意义的全量投影。
    if (unreadChanged) publish('changed')
    // #167：后台 review 依赖「本轮 assistant 回合已落库」这一事实；回调异常
    // 不能回滚消息（消息是既成事实），只影响这次整理。
    if (onDmMessagesAppended) {
      try {
        onDmMessagesAppended({ sessionId, teamId, teammateId, messages })
      } catch {
        // review 接线失败不影响消息写入
      }
    }
    return result
  }

  // ── 助手记忆命令（#167） ────────────────────────────────────

  function resolveMemoryTeammate(record: Record<string, unknown>): {
    teamId: string
    teammateId: string
  } {
    const teammateId = record.teammateId
    if (!isTeammateId(teammateId)) throw teamError('invalidTeammateId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    readTeammate(teamId, teammateId)
    return { teamId, teammateId }
  }

  function normalizeMemoryInclusion(
    value: unknown,
    fallback?: AgentMemoryInclusion,
  ): AgentMemoryInclusion {
    if (value === undefined || value === null) {
      if (fallback) return fallback
      throw teamError('invalidAgentMemory')
    }
    const parsed = parseAgentMemoryInclusion(value)
    if (!parsed) throw teamError('invalidAgentMemory')
    return parsed
  }

  function normalizeMemoryText(value: unknown): string {
    if (typeof value !== 'string') throw teamError('invalidAgentMemory')
    return value
  }

  function normalizeMemoryId(value: unknown): string {
    if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200) {
      throw teamError('invalidAgentMemory')
    }
    return value.trim()
  }

  function normalizeOptionalRevision(value: unknown): number | undefined {
    if (value === undefined || value === null) return undefined
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
      throw teamError('invalidAgentMemory')
    }
    return value
  }

  function listMemoryCommand(record: Record<string, unknown>) {
    const { teammateId } = resolveMemoryTeammate(record)
    return withDatabase(() => listAgentMemories(db.connection, teammateId))
  }

  function rememberMemoryCommand(record: Record<string, unknown>): AgentMemorySummary {
    const { teamId, teammateId } = resolveMemoryTeammate(record)
    const inclusion = normalizeMemoryInclusion(record.inclusion, 'essential')
    return withDatabase(() =>
      createAgentMemory(db.connection, {
        teamId,
        teammateId,
        text: normalizeMemoryText(record.text),
        origin: 'manual',
        inclusion,
        at: now().toISOString(),
        newId: () => randomUUID(),
      }),
    )
  }

  function updateMemoryCommand(record: Record<string, unknown>): AgentMemorySummary {
    const { teammateId } = resolveMemoryTeammate(record)
    const memoryId = normalizeMemoryId(record.memoryId)
    const expectedRevision = normalizeOptionalRevision(record.expectedRevision)
    if (expectedRevision === undefined) throw teamError('invalidAgentMemory')
    return withDatabase(() =>
      updateAgentMemoryText(db.connection, {
        teammateId,
        memoryId,
        text: normalizeMemoryText(record.text),
        expectedRevision,
        at: now().toISOString(),
      }),
    )
  }

  function forgetMemoryCommand(record: Record<string, unknown>): { deleted: boolean } {
    const { teammateId } = resolveMemoryTeammate(record)
    const memoryId = normalizeMemoryId(record.memoryId)
    const expectedRevision = normalizeOptionalRevision(record.expectedRevision)
    const deleted = withDatabase(() =>
      deleteAgentMemory(db.connection, { teammateId, memoryId, expectedRevision }),
    )
    return { deleted }
  }

  function setMemoryInclusionCommand(record: Record<string, unknown>): AgentMemorySummary {
    const { teammateId } = resolveMemoryTeammate(record)
    const memoryId = normalizeMemoryId(record.memoryId)
    const inclusion = normalizeMemoryInclusion(record.inclusion)
    const expectedSelectionRevision = normalizeOptionalRevision(record.expectedSelectionRevision)
    return withDatabase(() =>
      setAgentMemoryInclusion(db.connection, {
        teammateId,
        memoryId,
        inclusion,
        expectedSelectionRevision,
        actor: 'user',
        at: now().toISOString(),
      }),
    )
  }

  function applyMemoryReviewCommand(record: Record<string, unknown>) {
    const { teammateId } = resolveMemoryTeammate(record)
    if (!memoryReview) throw teamError('unavailable')
    const reviewId = normalizeMemoryId(record.reviewId)
    const selected = record.selected
    if (!Array.isArray(selected) || !selected.every(item => typeof item === 'string')) {
      throw teamError('invalidAgentMemory')
    }
    const review = memoryReview.getPending(reviewId)
    if (review && review.teammateId !== teammateId) throw teamError('memoryReviewNotFound')
    return memoryReview.apply(reviewId, selected)
  }

  function discardMemoryReviewCommand(record: Record<string, unknown>): { discarded: boolean } {
    const { teammateId } = resolveMemoryTeammate(record)
    const reviewId = normalizeMemoryId(record.reviewId)
    const review = memoryReview?.getPending(reviewId)
    if (review && review.teammateId !== teammateId) throw teamError('memoryReviewNotFound')
    return { discarded: memoryReview?.discard(reviewId) ?? false }
  }

  function memoryChatClearedCommand(record: Record<string, unknown>): { discarded: boolean } {
    const { teammateId } = resolveMemoryTeammate(record)
    return { discarded: memoryReview?.noteChatCleared(teammateId) ?? false }
  }

  /** 标记队友 DM 已读（#161）：读位推进到最新消息，多窗口共享同一读数。 */
  function markDmRead(record: Record<string, unknown>): { marked: number } {
    const teammateId = record.teammateId
    if (!isTeammateId(teammateId)) throw teamError('invalidTeammateId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const marked = withDatabase(() =>
      markDmConversationsRead(db.connection, {
        teamId,
        teammateId,
        at: now().toISOString(),
      }),
    )
    if (marked > 0) publish('changed')
    return { marked }
  }

  /** 标记队友 DM 未读（#161）：最近一条 assistant 消息之前的读位回退一格。 */
  function markDmUnread(record: Record<string, unknown>): { marked: number } {
    const teammateId = record.teammateId
    if (!isTeammateId(teammateId)) throw teamError('invalidTeammateId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const marked = withDatabase(() =>
      markDmLastAssistantUnread(db.connection, {
        teamId,
        teammateId,
        at: now().toISOString(),
      }),
    )
    if (marked > 0) publish('changed')
    return { marked }
  }

  /**
   * 主进程写队友状态（#161）：waiting 只能由 attention 进入、failed 只能由
   * error 进入，其余非法转换只记日志不写库；归档队友不接收运行事实。
   */
  function observeTeammateStatus(signal: TeammateStatusSignal): boolean {
    if (!signal || !isTeammateId(signal.teammateId)) return false
    const row = withDatabase(() =>
      db.connection
        .prepare('SELECT status, archived_at AS archivedAt FROM teammates WHERE id = ?')
        .get(signal.teammateId),
    ) as { status: string; archivedAt: string | null } | undefined
    if (!row || row.archivedAt !== null) return false
    const current = (TEAMMATE_STATUSES as readonly string[]).includes(row.status)
      ? (row.status as TeammateStatus)
      : 'idle'
    const decision = decideTeammateStatus(current, signal)
    if (decision.kind === 'illegal') {
      console.warn(
        `[team] illegal teammate status transition | teammate=${signal.teammateId}`
        + ` | from=${current} | cause=${signal.cause}`,
      )
      return false
    }
    if (decision.kind === 'same') return false
    const changed = withDatabase(() =>
      updateTeammateStatusRow(db.connection, {
        id: signal.teammateId,
        status: decision.status,
      }),
    )
    if (changed) publish('changed')
    return changed
  }

  /** DM 会话归属解析（#161）：conversations 行是会话与队友的绑定台账。 */
  function resolveDmTeammate(sessionId: string): string | null {
    if (!isDmSessionId(sessionId)) return null
    const row = withDatabase(() =>
      db.connection
        .prepare('SELECT teammate_id AS teammateId FROM conversations WHERE id = ?')
        .get(sessionId),
    ) as { teammateId: string } | undefined
    return typeof row?.teammateId === 'string' && row.teammateId.length > 0
      ? row.teammateId
      : null
  }

  /**
   * DM 历史分页读取（PA-09）：未知会话返回空页（打开新 DM 的常态），
   * 不把「还没有消息」当错误。teamId 只做形态校验（消息按会话 id 寻址），
   * beforeSeq / limit 由仓储统一归一化。
   */
  function loadDmMessages(record: Record<string, unknown>): TeamDmMessagePage {
    const sessionId = record.sessionId
    if (!isDmSessionId(sessionId)) throw teamError('invalidCommand')
    normalizeTeamId(record.teamId)
    return withDatabase(() =>
      loadDmMessageRows(db.connection, {
        sessionId,
        beforeSeq: record.beforeSeq,
        limit: record.limit,
      }),
    )
  }

  /**
   * 投递 Mailbox 消息（PA-10 #139）：队友之间直接投递，Router 收到抄送。
   * 消息不携带任何 Mandate 或直接触发建单。接力超过上限的消息仍落库
   * （审计可见），但返回 relayBlocked=true。
   */
  function sendMailbox(record: Record<string, unknown>): TeamMailboxSendResult {
    const fromTeammateId = record.fromTeammateId
    if (!isTeammateId(fromTeammateId)) throw teamError('invalidTeammateId')
    const toTeammateId = record.toTeammateId
    if (!isTeammateId(toTeammateId)) throw teamError('invalidTeammateId')
    const teamId = resolveWriteTeamId(record.teamId, true)
    // 工具面用工具调用 id 作幂等键，自动回流用确定性 id：幂等判定在 mailbox 仓储里，
    // 同一键重放只落一行，也不重复投递。
    const explicitId = typeof record.messageId === 'string' ? record.messageId : undefined
    const result = withDatabase(() =>
      sendMailboxMessage(db.connection, {
        teamId,
        fromTeammateId,
        toTeammateId,
        body: record.body as string,
        attachments: record.attachments as MailboxAttachment[] | undefined,
        expectsReply: record.expectsReply as boolean | undefined,
        replyToMessageId: record.replyToMessageId as string | null | undefined,
        ...(explicitId !== undefined ? { messageId: explicitId } : {}),
        newMessageId,
        at: now().toISOString(),
      }),
    )
    // 自动回流（#160）：显式要求通知收件人时，新写入后经同一投递通道唤醒它。
    // 工具面的 send_message 不走这条命令，由 MCP 宿主自己广播。
    if (
      record.notifyRecipient === true
      && result.created
      && !result.relayBlocked
      && toTeammateId !== ROUTER_TEAMMATE_ID
    ) {
      deliveryListener?.(result, teamId)
    }
    return result
  }

  /**
   * 分页读取队友收件箱（PA-10 #139）。
   */
  function loadMailbox(record: Record<string, unknown>): TeamMailboxMessagePage {
    const teammateId = record.teammateId
    if (!isTeammateId(teammateId)) throw teamError('invalidTeammateId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    return withDatabase(() =>
      loadMailboxInbox(db.connection, {
        teamId,
        teammateId,
        beforeSeq: record.beforeSeq,
        limit: record.limit,
      }),
    )
  }

  /**
   * 标记消息已读（PA-10 #139）。
   */
  function markMailboxReadCommand(record: Record<string, unknown>): { marked: number } {
    const teammateId = record.teammateId
    if (!isTeammateId(teammateId)) throw teamError('invalidTeammateId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const messageIds = record.messageIds
    if (!Array.isArray(messageIds) || messageIds.length === 0) {
      throw teamError('invalidCommand')
    }
    for (const id of messageIds) {
      if (typeof id !== 'string' || id.trim().length === 0) {
        throw teamError('invalidMailboxMessage')
      }
    }
    const at = now().toISOString()
    const marked = withDatabase(() =>
      markMailboxRead(db.connection, {
        teamId,
        teammateId,
        messageIds: messageIds as string[],
        at,
      }),
    )
    return { marked }
  }

  // ── Channel 命令（PA-17 #146） ────────────────────────────────────────

  /**
   * 创建频道（PA-17）：名称 / 用途 / 可选绑定目录。
   * teamId 缺省落默认团队（不存在则自动创建）。
   */
  function createChannel(record: Record<string, unknown>): ChannelSummary {
    const name = normalizeChannelName(record.name)
    const purpose = normalizeChannelPurpose(record.purpose)
    const instructions = normalizeChannelInstructions(record.instructions)
    const directories = normalizeChannelDirectories(record.directories)
    const coordinatorId = record.coordinatorId == null ? null : normalizeMemberId(record.coordinatorId)
    const teamId = resolveWriteTeamId(record.teamId, true)
    const id = newChannelId()
    const at = now().toISOString()
    const channel = withDatabase(() =>
      createChannelRow(db.connection, {
        id, teamId, name, purpose, instructions, directories, coordinatorId, at,
      }),
    )
    publish('changed')
    return channel
  }

  /** 归档频道：不可再发消息，历史仍可读。 */
  function archiveChannel(record: Record<string, unknown>): ChannelSummary {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    resolveWriteTeamId(record.teamId, false)
    const at = now().toISOString()
    const channel = withDatabase(() => {
      requireChannelRow(db.connection, channelId)
      return archiveChannelRow(db.connection, channelId, at)
    })
    publish('changed')
    return channel
  }

  /** 恢复已归档频道：重新加入活跃列表，历史与成员保持不变。 */
  function unarchiveChannel(record: Record<string, unknown>): ChannelSummary {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    resolveWriteTeamId(record.teamId, false)
    const at = now().toISOString()
    const channel = withDatabase(() => {
      requireChannelRow(db.connection, channelId)
      return unarchiveChannelRow(db.connection, channelId, at)
    })
    publish('changed')
    return channel
  }

  /** 编辑频道：只写显式提供的字段，未提供的保持原值。 */
  function updateChannel(record: Record<string, unknown>): ChannelSummary {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    const patchRecord = record.patch
    if (typeof patchRecord !== 'object' || patchRecord === null || Array.isArray(patchRecord)) {
      throw teamError('invalidChannelInput')
    }
    const patch = patchRecord as Record<string, unknown>
    const next: {
      name?: string
      purpose?: string
      instructions?: string
      directories?: string[]
      coordinatorId?: string | null
    } = {}
    if ('name' in patch) next.name = normalizeChannelName(patch.name)
    if ('purpose' in patch) next.purpose = normalizeChannelPurpose(patch.purpose)
    if ('instructions' in patch) next.instructions = normalizeChannelInstructions(patch.instructions)
    if ('directories' in patch) next.directories = normalizeChannelDirectories(patch.directories)
    if ('coordinatorId' in patch) {
      next.coordinatorId = patch.coordinatorId == null
        ? null
        : normalizeMemberId(patch.coordinatorId)
    }
    if (Object.keys(next).length === 0) throw teamError('invalidChannelInput')

    const teamId = resolveWriteTeamId(record.teamId, false)
    const at = now().toISOString()
    const channel = withDatabase(() => {
      const existing = getChannelSummary(db.connection, channelId)
      if (!existing || existing.teamId !== teamId) {
        throw teamError('channelNotFound', { channelId })
      }
      requireActiveChannel(db.connection, channelId)
      return updateChannelRow(db.connection, { channelId, patch: next, at })
    })
    publish('changed')
    return channel
  }

  /** 添加频道成员。 */
  function addChannelMember(record: Record<string, unknown>): ChannelMemberSummary {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    const memberId = normalizeMemberId(record.memberId)
    const role = normalizeMemberRole(record.role)
    resolveWriteTeamId(record.teamId, false)
    const at = now().toISOString()
    return withDatabase(() => {
      requireActiveChannel(db.connection, channelId)
      return addChannelMemberRow(db.connection, { channelId, memberId, role, at })
    })
  }

  /** 移除频道成员。 */
  function removeChannelMember(record: Record<string, unknown>): ChannelMemberSummary {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    const memberId = normalizeMemberId(record.memberId)
    resolveWriteTeamId(record.teamId, false)
    return withDatabase(() =>
      removeChannelMemberRow(db.connection, { channelId, memberId }),
    )
  }

  /** 在频道发消息；归档频道拒绝。 */
  function sendChannelMessage(record: Record<string, unknown>): ChannelMessageSummary {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    const messageId = normalizeMessageId(record.messageId)
    const authorId = record.authorId
    if (typeof authorId !== 'string' || authorId.trim().length === 0) {
      throw teamError('invalidChannelMessage')
    }
    const authorKind = normalizeAuthorKind(record.authorKind)
    const body = normalizeMessageBody(record.body)
    const replyToMessageId = normalizeReplyTo(record.replyToMessageId)
    resolveWriteTeamId(record.teamId, false)
    const at = now().toISOString()
    const message = withDatabase(() => {
      requireActiveChannel(db.connection, channelId)
      return sendChannelMessageRow(db.connection, {
        channelId, messageId, authorId, authorKind, body, replyToMessageId, at,
      })
    })
    notifyChannelMessageSent(channelId, message.id, authorId, body)
    return message
  }

  /** 分页读取频道消息（归档频道仍可读）。 */
  function loadChannelMessages(record: Record<string, unknown>): ChannelMessagePage {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    normalizeTeamId(record.teamId)
    return withDatabase(() =>
      loadChannelMessagesRow(db.connection, {
        channelId,
        beforeSeq: record.beforeSeq,
        limit: record.limit,
      }),
    )
  }

  /** 标记频道已读位；返回当前未读数。 */
  function markChannelReadCommand(record: Record<string, unknown>): ChannelMarkReadResult {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    const memberId = normalizeMemberId(record.memberId)
    const throughSeq = normalizeThroughSeq(record.throughSeq)
    resolveWriteTeamId(record.teamId, false)
    return withDatabase(() =>
      markChannelReadRow(db.connection, { channelId, memberId, throughSeq }),
    )
  }

  /** 列出频道投影。archived=true 时只返回已归档频道。 */
  function listChannels(record: Record<string, unknown>): ChannelSummary[] {
    const teamId = resolveWriteTeamId(record.teamId, true)
    const archived = record.archived === true
    return withDatabase(() => listChannelRows(db.connection, teamId, archived))
  }

  /** 读取单个频道详情（含已归档）。 */
  function channelDetail(record: Record<string, unknown>): ChannelSummary {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    normalizeTeamId(record.teamId)
    return withDatabase(() => {
      const summary = getChannelSummary(db.connection, channelId)
      if (!summary) throw teamError('channelNotFound', { channelId })
      return summary
    })
  }

  /**
   * 频道侧边栏投影（PA-18 #147）：列出活跃频道，每个附成员、最后消息、未读数。
   * memberId 缺省 'local-user'；用于查询当前用户的未读。
   */
  function channelSidebarProjection(record: Record<string, unknown>): ChannelSidebarItem[] {
    const teamId = resolveWriteTeamId(record.teamId, true)
    const memberId =
      typeof record.memberId === 'string' && record.memberId.trim().length > 0
        ? record.memberId
        : 'local-user'
    return withDatabase(() => {
      const channels = listChannelRows(db.connection, teamId, false)
      return channels.map((channel): ChannelSidebarItem => {
        const members = listChannelMembersRow(db.connection, channel.id)
        const lastMessage = getChannelLastMessageRow(db.connection, channel.id) ?? null
        const unreadCount = getChannelUnreadCountRow(db.connection, channel.id, memberId)
        return { channel, members, lastMessage, unreadCount }
      })
    })
  }

  // ── 频道任务命令（PA-20 #149） ───────────────────────────────────────

  /**
   * 在频道中指派任务（PA-20 #149）。
   *
   * 两条授权路径：
   * - lightweight：人在场的轻运行，不建 Ticket（ticketId=null）。
   * - escalate：升级 Router 建单，ticketId 关联 Ticket（由上层创建后回填）。
   *
   * 决策由 `resolveTaskAssignmentPath` 完成，service 只负责落库。
   * escalate 路径的 ticketId 初始为 null，Router 建单后通过 updateTaskStatus 回填。
   */
  function assignChannelTask(record: Record<string, unknown>): ChannelTaskSummary {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    const title = normalizeTaskTitle(record.title)
    const body = normalizeTaskBody(record.body)
    const assignerId = record.assignerId
    if (typeof assignerId !== 'string' || assignerId.trim().length === 0) {
      throw teamError('invalidChannelInput')
    }
    const assigneeId = record.assigneeId
    if (!isTeammateId(assigneeId)) throw teamError('invalidTeammateId')
    const escalateToRouter = record.escalateToRouter === true
    const requestMessageId =
      typeof record.requestMessageId === 'string' && record.requestMessageId.trim().length > 0
        ? record.requestMessageId
        : null
    resolveWriteTeamId(record.teamId, false)
    const at = now().toISOString()
    const task = withDatabase(() => {
      requireActiveChannel(db.connection, channelId)
      // 确认队友存在且未归档
      // 注意：Router 是保留 ID，可能还没实体行，跳过存在性检查
      if (assigneeId !== ROUTER_TEAMMATE_ID) {
        const teamId = normalizeTeamId(record.teamId) ?? DEFAULT_TEAM_ID
        const tmRow = findTeammateRow(db.connection, teamId, assigneeId)
        if (!tmRow) throw teamError('teammateNotFound', { teammateId: assigneeId })
        if (tmRow.archived_at !== null) throw teamError('teammateArchived', { teammateId: assigneeId })
      }
      const id = newChannelTaskId()
      const path: ChannelTaskPath = escalateToRouter ? 'escalate' : 'lightweight'
      // 手动指派同样先排队：没有投递就不该占用并发槽位（#164 由编排器调度）。
      const state: ChannelTaskState = 'queued'
      return createChannelTaskRow(db.connection, {
        id,
        channelId,
        title,
        body,
        assignerId,
        assigneeId,
        state,
        path,
        ticketId: null,
        requestMessageId,
        at,
      })
    })
    publish('changed')
    return task
  }

  /** 列出频道内的任务；可选按状态过滤。 */
  function listChannelTasks(record: Record<string, unknown>): ChannelTaskSummary[] {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    normalizeTeamId(record.teamId)
    const state = record.state !== undefined ? normalizeTaskState(record.state) : undefined
    return withDatabase(() =>
      listChannelTaskRows(db.connection, channelId, state),
    )
  }

  /** 更新频道任务状态（可选回填 ticketId）。 */
  function updateChannelTaskStatus(record: Record<string, unknown>): ChannelTaskSummary {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    const taskId = normalizeTaskId(record.taskId)
    const state = normalizeTaskState(record.state)
    const ticketId =
      typeof record.ticketId === 'string' && record.ticketId.trim().length > 0
        ? record.ticketId
        : null
    resolveWriteTeamId(record.teamId, false)
    const at = now().toISOString()
    const task = withDatabase(() => {
      const existing = findChannelTaskRow(db.connection, channelId, taskId)
      if (!existing) throw teamError('invalidChannelInput')
      return updateChannelTaskStatusRow(db.connection, {
        channelId,
        taskId,
        state,
        ticketId: ticketId ?? undefined,
        at,
      })
    })
    publish('changed')
    return task
  }

  // ── 频道编排命令（#164） ─────────────────────────────────────────────

  /** 响应一条频道消息：选主、路由、建任务、投递全部在主进程完成。 */
  function respondChannelCommand(record: Record<string, unknown>): Promise<ChannelDispatchResult> {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    const messageId = normalizeMessageId(record.messageId)
    const body =
      typeof record.body === 'string' && record.body.trim().length > 0
        ? record.body
        : undefined
    const authorId =
      typeof record.authorId === 'string' && record.authorId.trim().length > 0
        ? record.authorId
        : undefined
    resolveWriteTeamId(record.teamId, false)
    return getOrchestrator()
      .respond({ channelId, messageId, body, authorId })
      .finally(() => publish('changed'))
  }

  /** 任务生命周期命令：stop / resume / reassign / cancel / archive / restore。 */
  function channelTaskCommand(record: Record<string, unknown>): Promise<ChannelTaskSummary> {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    const taskId = normalizeTaskId(record.taskId)
    const action = record.action
    if (
      typeof action !== 'string' ||
      !(TEAM_CHANNEL_TASK_ACTIONS as readonly string[]).includes(action)
    ) {
      throw teamError('invalidCommand')
    }
    const assigneeId =
      typeof record.assigneeId === 'string' && record.assigneeId.trim().length > 0
        ? record.assigneeId
        : undefined
    const operationId =
      typeof record.operationId === 'string' && record.operationId.trim().length > 0
        ? record.operationId
        : undefined
    resolveWriteTeamId(record.teamId, false)
    return getOrchestrator()
      .lifecycle({
        channelId,
        taskId,
        action: action as ChannelTaskAction,
        assigneeId,
        operationId,
      })
      .finally(() => publish('changed'))
  }

  /** 列出频道内审批。 */
  function listChannelApprovals(record: Record<string, unknown>): ChannelApprovalSummary[] {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    normalizeTeamId(record.teamId)
    return withDatabase(() => listChannelApprovalRows(db.connection, channelId))
  }

  /** 原地回答频道内审批；回答后引擎继续。 */
  function respondChannelApprovalCommand(
    record: Record<string, unknown>,
  ): Promise<ChannelApprovalSummary> {
    const channelId = record.channelId
    if (typeof channelId !== 'string' || channelId.trim().length === 0) {
      throw teamError('invalidChannelId')
    }
    const approvalId = record.approvalId
    if (typeof approvalId !== 'string' || approvalId.trim().length === 0) {
      throw teamError('invalidChannelInput')
    }
    const decision = record.decision
    if (decision !== 'allow' && decision !== 'deny') {
      throw teamError('invalidChannelInput')
    }
    const operationId =
      typeof record.operationId === 'string' && record.operationId.trim().length > 0
        ? record.operationId
        : undefined
    resolveWriteTeamId(record.teamId, false)
    return getOrchestrator()
      .respondApproval({ channelId, approvalId, decision, operationId })
      .finally(() => publish('changed'))
  }

  // ── Workflow 命令（PA-21 #150） ────────────────────────────────────────

  /**
   * 创建工作流（PA-21）：校验步骤、落库、广播。
   * 步骤校验由 normalizeWorkflowSteps 完成；service 只负责参数解析与分发。
   */
  function createWorkflowCommand(record: Record<string, unknown>): WorkflowSummary {
    const name = record.name
    if (typeof name !== 'string') throw teamError('invalidWorkflowName')
    const graph = record.graph === undefined ? undefined : normalizeWorkflowGraph(record.graph)
    const steps = graph ? [] : normalizeWorkflowSteps(record.steps)
    const teamId = resolveWriteTeamId(record.teamId, true)
    const id = newWorkflowId()
    const at = now().toISOString()
    const workflow = withDatabase(() =>
      createWorkflowRow(db.connection, { id, teamId, name, steps, graph, at }),
    )
    publish('changed')
    return workflow
  }

  /** 更新工作流（含步骤重排）。 */
  function updateWorkflowCommand(record: Record<string, unknown>): WorkflowSummary {
    const workflowId = record.workflowId
    if (!isWorkflowIdValue(workflowId)) throw teamError('invalidWorkflowId')
    const name = record.name !== undefined ? record.name : undefined
    if (name !== undefined && typeof name !== 'string') throw teamError('invalidWorkflowName')
    const graph = record.graph === undefined ? undefined : normalizeWorkflowGraph(record.graph)
    const steps = graph ? undefined : record.steps !== undefined ? normalizeWorkflowSteps(record.steps) : undefined
    const teamId = resolveWriteTeamId(record.teamId, false)
    // 确保 workflow 属于该团队
    const existing = withDatabase(() => getWorkflowRow(db.connection, workflowId))
    if (!existing || existing.teamId !== teamId) throw teamError('workflowNotFound', { workflowId })
    const at = now().toISOString()
    const workflow = withDatabase(() =>
      updateWorkflowRow(db.connection, { workflowId, name, steps, graph, at }),
    )
    publish('changed')
    return workflow
  }

  /** 启停工作流。 */
  function setWorkflowStateCommand(record: Record<string, unknown>): WorkflowSummary {
    const workflowId = record.workflowId
    if (!isWorkflowIdValue(workflowId)) throw teamError('invalidWorkflowId')
    const state = normalizeWorkflowState(record.state)
    const teamId = resolveWriteTeamId(record.teamId, false)
    const existing = withDatabase(() => getWorkflowRow(db.connection, workflowId))
    if (!existing || existing.teamId !== teamId) throw teamError('workflowNotFound', { workflowId })
    const at = now().toISOString()
    const workflow = withDatabase(() =>
      setWorkflowStateRow(db.connection, { workflowId, state, at }),
    )
    publish('changed')
    return workflow
  }

  /** 列出工作流。 */
  function listWorkflowsCommand(record: Record<string, unknown>): WorkflowSummary[] {
    const teamId = resolveWriteTeamId(record.teamId, true)
    return withDatabase(() => listWorkflowRows(db.connection, teamId))
  }

  /** 读取单个工作流详情。 */
  function workflowDetailCommand(record: Record<string, unknown>): WorkflowSummary {
    const workflowId = record.workflowId
    if (!isWorkflowIdValue(workflowId)) throw teamError('invalidWorkflowId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const workflow = withDatabase(() => getWorkflowRow(db.connection, workflowId))
    if (!workflow || workflow.teamId !== teamId) throw teamError('workflowNotFound', { workflowId })
    return workflow
  }

  /** 删除工作流。 */
  function deleteWorkflowCommand(record: Record<string, unknown>): { deleted: boolean } {
    const workflowId = record.workflowId
    if (!isWorkflowIdValue(workflowId)) throw teamError('invalidWorkflowId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const existing = withDatabase(() => getWorkflowRow(db.connection, workflowId))
    if (!existing || existing.teamId !== teamId) throw teamError('workflowNotFound', { workflowId })
    const deleted = withDatabase(() =>
      db.transaction(() => {
        // #169：删除 routine 时先撤 webhook 路由，旧 URL 永久失效。
        const webhook = findWorkflowWebhookRow(db.connection, workflowId)
        if (webhook) {
          revokeWorkflowWebhookRow(db.connection, {
            routeId: webhook.id,
            reason: 'workflow_deleted',
            at: now().toISOString(),
          })
        }
        return deleteWorkflowRow(db.connection, workflowId)
      }),
    )
    publish('changed')
    return { deleted }
  }

  // ── Workflow Run 命令（PA-22 #151） ────────────────────────────────────

  /**
   * 创建 Workflow Executor（惰性）。
   * stepRunner 未注入时返回 null —— 只落 Run 记录不执行步骤。
   */
  function getExecutor(): WorkflowExecutor | null {
    if (!stepRunner) return null
    return createWorkflowExecutor({
      db: db.connection,
      now,
      hooks: {
        runStep: stepRunner,
        runNode: graphNodeRunner,
        runOutput: async (params) => {
          if (params.node.fields.target === 'chat-channel' || params.node.fields.target === 'channel') {
            const channelId = params.node.fields.channelId
            if (typeof channelId !== 'string' || !channelId.trim()) {
              return { status: 'failed', failReason: 'A team channel must be selected' }
            }
            const template = String(params.node.fields.message ?? '').trim()
            const output = params.previousSummary ?? ''
            const body = template
              ? template.replace(/\{\{output\}\}/g, output).replace(/\{\{summary\}\}/g, output)
              : output
            if (!body.trim()) return { status: 'failed', failReason: 'Output message is empty' }
            sendChannelMessage({
              channelId,
              messageId: randomUUID(),
              authorId: `workflow:${params.runId}`,
              authorKind: 'agent',
              body,
            })
            return { status: 'completed', outputSummary: body.slice(0, 500) }
          }
          if (outputRunner) return outputRunner(params)
          return { status: 'failed', failReason: `No runner is configured for ${String(params.node.fields.target ?? 'output')} outputs` }
        },
      },
    })
  }

  /**
   * 启动工作流运行（PA-22 #151）。
   * 冻结定义快照、创建 Run 记录与步骤，然后交给执行器推进。
   * stepRunner 未注入时只创建 Run 记录（用于 CRUD 测试或未接入引擎的环境）。
   */
  async function startWorkflowRunCommand(record: Record<string, unknown>): Promise<WorkflowRunSummary> {
    const workflowId = record.workflowId
    if (!isWorkflowIdValue(workflowId)) throw teamError('invalidWorkflowId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const workflow = withDatabase(() => getWorkflowRow(db.connection, workflowId))
    if (!workflow || workflow.teamId !== teamId) throw teamError('workflowNotFound', { workflowId })
    if (workflow.state !== 'active') throw teamError('invalidWorkflowState')

    // #168：脚本触发 routine 时可携带一段 payload，拼到第一个执行步骤上。
    const payload = record.payload
    if (payload !== undefined && payload !== null) {
      if (typeof payload !== 'string' || payload.trim().length === 0 || payload.length > AUTOMATION_PAYLOAD_MAX_LENGTH) {
        throw teamError('invalidCommand')
      }
    }

    // 冻结定义快照（与 scheduler / dispatcher / webhook 共用同一构造）。
    const { snapshotJson, steps, hasTeammateStep } = buildWorkflowRunSnapshot(workflow, {
      appendInstruction: typeof payload === 'string' ? payload : undefined,
      inputData: typeof payload === 'string' ? payload : undefined,
    })
    if (typeof payload === 'string' && !hasTeammateStep) throw teamError('invalidCommand')

    const runId = newWorkflowRunId()
    const at = now().toISOString()
    withDatabase(() =>
      createWorkflowRunRow(db.connection, {
        id: runId,
        teamId,
        workflowId,
        snapshotJson,
        steps,
        at,
      }),
    )
    publish('changed')

    // 交给执行器推进（如果有）
    const executor = getExecutor()
    if (executor) {
      await executor.start(runId)
      publish('changed')
    }
    notifyWorkflowRunSettled(runId)

    return withDatabase(() => {
      const updated = getWorkflowRunRow(db.connection, runId)
      if (!updated) throw teamError('workflowRunNotFound', { runId })
      return updated
    })!
  }

  /** 停止工作流运行。 */
  async function stopWorkflowRunCommand(record: Record<string, unknown>): Promise<WorkflowRunSummary> {
    const runId = record.runId
    if (!isWorkflowRunIdValue(runId)) throw teamError('invalidWorkflowRunId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const run = withDatabase(() => getWorkflowRunRow(db.connection, runId))
    if (!run || run.teamId !== teamId) throw teamError('workflowRunNotFound', { runId })

    const executor = getExecutor()
    if (executor) {
      await executor.stop(runId, record.reason as string | undefined)
    } else {
      withDatabase(() =>
        updateWorkflowRunStateRow(db.connection, {
          runId,
          state: 'stopped',
          endedAt: now().toISOString(),
          failReason: (record.reason as string) ?? 'stopped by user',
          at: now().toISOString(),
        }),
      )
    }
    publish('changed')
    notifyWorkflowRunSettled(runId)
    return withDatabase(() => {
      const updated = getWorkflowRunRow(db.connection, runId)
      if (!updated) throw teamError('workflowRunNotFound', { runId })
      return updated
    })!
  }

  /** 重试工作流运行。 */
  async function retryWorkflowRunCommand(record: Record<string, unknown>): Promise<WorkflowRunSummary> {
    const runId = record.runId
    if (!isWorkflowRunIdValue(runId)) throw teamError('invalidWorkflowRunId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const run = withDatabase(() => getWorkflowRunRow(db.connection, runId))
    if (!run || run.teamId !== teamId) throw teamError('workflowRunNotFound', { runId })

    const executor = getExecutor()
    if (executor) {
      await executor.retry(runId)
    } else {
      // 无执行器时只重置状态
      withDatabase(() =>
        updateWorkflowRunStateRow(db.connection, {
          runId,
          state: 'pending',
          endedAt: null,
          failReason: null,
          at: now().toISOString(),
        }),
      )
    }
    publish('changed')
    notifyWorkflowRunSettled(runId)
    return withDatabase(() => {
      const updated = getWorkflowRunRow(db.connection, runId)
      if (!updated) throw teamError('workflowRunNotFound', { runId })
      return updated
    })!
  }

  /** 回答审批步骤。 */
  async function approveWorkflowRunCommand(record: Record<string, unknown>): Promise<WorkflowRunSummary> {
    const runId = record.runId
    if (!isWorkflowRunIdValue(runId)) throw teamError('invalidWorkflowRunId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const run = withDatabase(() => getWorkflowRunRow(db.connection, runId))
    if (!run || run.teamId !== teamId) throw teamError('workflowRunNotFound', { runId })

    const response = record.response
    if (response !== 'approved' && response !== 'rejected') {
      throw teamError('invalidApprovalResponse')
    }
    const note = typeof record.note === 'string' ? record.note : undefined

    const executor = getExecutor()
    if (executor) {
      await executor.approve(runId, response, note)
    }
    publish('changed')
    notifyWorkflowRunSettled(runId)
    return withDatabase(() => {
      const updated = getWorkflowRunRow(db.connection, runId)
      if (!updated) throw teamError('workflowRunNotFound', { runId })
      return updated
    })!
  }

  /** 列出工作流运行历史。 */
  function listWorkflowRunsCommand(record: Record<string, unknown>): WorkflowRunSummary[] {
    const teamId = resolveWriteTeamId(record.teamId, true)
    const workflowId =
      typeof record.workflowId === 'string' && record.workflowId.trim().length > 0
        ? record.workflowId
        : undefined
    return withDatabase(() => listWorkflowRunRows(db.connection, teamId, workflowId))
  }

  /** 读取单个运行详情。 */
  function workflowRunDetailCommand(record: Record<string, unknown>): WorkflowRunSummary {
    const runId = record.runId
    if (!isWorkflowRunIdValue(runId)) throw teamError('invalidWorkflowRunId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const run = withDatabase(() => getWorkflowRunRow(db.connection, runId))
    if (!run || run.teamId !== teamId) throw teamError('workflowRunNotFound', { runId })
    return run
  }

  // ── Workflow Schedule 命令（PA-24 #153） ────────────────────────────────

  /**
   * 内部命令：定时触发的 Run 执行（PA-24 #153）。
   * Run 记录已由 scheduler 创建，此处只负责推进执行器。
   * 不做快照创建（scheduler 已完成）、不做重叠检查（scheduler 已完成）。
   */
  async function startScheduledWorkflowRunCommand(record: Record<string, unknown>): Promise<WorkflowRunSummary> {
    const runId = record.runId
    if (!isWorkflowRunIdValue(runId)) throw teamError('invalidWorkflowRunId')
    const run = withDatabase(() => getWorkflowRunRow(db.connection, runId))
    if (!run) throw teamError('workflowRunNotFound', { runId })

    // 交给执行器推进（如果有）
    const executor = getExecutor()
    if (executor) {
      await executor.start(runId)
      publish('changed')
    }
    notifyWorkflowRunSettled(runId)

    return withDatabase(() => {
      const updated = getWorkflowRunRow(db.connection, runId)
      if (!updated) throw teamError('workflowRunNotFound', { runId })
      return updated
    })!
  }

  /**
   * 内部命令：事件触发的 Run 执行（PA-25 #154）。
   * Run 记录已由 dispatcher 创建，此处只负责推进执行器。
   * 不做快照创建（dispatcher 已完成）、不做重叠检查（dispatcher 已完成）。
   */
  async function startTriggeredWorkflowRunCommand(record: Record<string, unknown>): Promise<WorkflowRunSummary> {
    const runId = record.runId
    if (!isWorkflowRunIdValue(runId)) throw teamError('invalidWorkflowRunId')
    const run = withDatabase(() => getWorkflowRunRow(db.connection, runId))
    if (!run) throw teamError('workflowRunNotFound', { runId })

    // 交给执行器推进（如果有）
    const executor = getExecutor()
    if (executor) {
      await executor.start(runId)
      publish('changed')
    }
    notifyWorkflowRunSettled(runId)

    return withDatabase(() => {
      const updated = getWorkflowRunRow(db.connection, runId)
      if (!updated) throw teamError('workflowRunNotFound', { runId })
      return updated
    })!
  }

  /** 行转换：WorkflowScheduleRow → WorkflowScheduleSummary */
  function rowToSchedule(row: WorkflowScheduleRow): WorkflowScheduleSummary {
    return {
      id: row.id,
      workflowId: row.workflow_id,
      cron: row.cron,
      timezone: row.timezone,
      missedPolicy: normalizeWorkflowMissedPolicy(row.missed_policy),
      enabled: row.enabled === 1,
      lastFiredAt: row.last_fired_at,
      lastTrigger: row.last_trigger,
      missedCount: row.missed_count,
      missedUntil: row.missed_until,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  /** 设置（创建或更新）工作流定时配置。 */
  function setWorkflowScheduleCommand(record: Record<string, unknown>): WorkflowScheduleSummary {
    const workflowId = record.workflowId
    if (!isWorkflowIdValue(workflowId)) throw teamError('invalidWorkflowId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const existing = withDatabase(() => getWorkflowRow(db.connection, workflowId))
    if (!existing || existing.teamId !== teamId) throw teamError('workflowNotFound', { workflowId })
    const draft = normalizeWorkflowScheduleDraft({
      cron: record.cron,
      timezone: record.timezone,
      missedPolicy: record.missedPolicy,
    })
    const at = now().toISOString()
    const row = withDatabase(() =>
      upsertWorkflowScheduleRow(db.connection, {
        workflowId,
        cron: draft.cron,
        timezone: draft.timezone,
        missedPolicy: draft.missedPolicy,
        at,
      }),
    )
    publish('changed')
    return rowToSchedule(row)
  }

  /** 删除工作流定时配置。 */
  function removeWorkflowScheduleCommand(record: Record<string, unknown>): { deleted: boolean } {
    const workflowId = record.workflowId
    if (!isWorkflowIdValue(workflowId)) throw teamError('invalidWorkflowId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const existing = withDatabase(() => getWorkflowRow(db.connection, workflowId))
    if (!existing || existing.teamId !== teamId) throw teamError('workflowNotFound', { workflowId })
    const deleted = withDatabase(() => deleteWorkflowScheduleRow(db.connection, workflowId))
    publish('changed')
    return { deleted }
  }

  /** 启停工作流定时配置。 */
  function setWorkflowScheduleStateCommand(record: Record<string, unknown>): WorkflowScheduleSummary {
    const workflowId = record.workflowId
    if (!isWorkflowIdValue(workflowId)) throw teamError('invalidWorkflowId')
    if (!isWorkflowScheduleEnabled(record.enabled)) throw teamError('invalidWorkflowSchedule')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const existing = withDatabase(() => getWorkflowRow(db.connection, workflowId))
    if (!existing || existing.teamId !== teamId) throw teamError('workflowNotFound', { workflowId })
    const at = now().toISOString()
    const row = withDatabase(() =>
      setWorkflowScheduleEnabledRow(db.connection, {
        workflowId,
        enabled: record.enabled as boolean,
        at,
      }),
    )
    publish('changed')
    return rowToSchedule(row)
  }

  /** 读取工作流定时配置；不存在时抛 workflowScheduleNotFound。 */
  function workflowScheduleDetailCommand(record: Record<string, unknown>): WorkflowScheduleSummary {
    const workflowId = record.workflowId
    if (!isWorkflowIdValue(workflowId)) throw teamError('invalidWorkflowId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const existing = withDatabase(() => getWorkflowRow(db.connection, workflowId))
    if (!existing || existing.teamId !== teamId) throw teamError('workflowNotFound', { workflowId })
    const row = withDatabase(() => findWorkflowScheduleRow(db.connection, workflowId))
    if (!row) throw teamError('workflowScheduleNotFound', { workflowId })
    return rowToSchedule(row)
  }

  // ── Workflow Trigger 命令（PA-25 #154） ─────────────────────────────────

  /** 设置（创建或更新）工作流事件触发规则。 */
  function setWorkflowTriggerCommand(record: Record<string, unknown>): WorkflowTriggerSummary {
    const workflowId = record.workflowId
    if (!isWorkflowIdValue(workflowId)) throw teamError('invalidWorkflowId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const existing = withDatabase(() => getWorkflowRow(db.connection, workflowId))
    if (!existing || existing.teamId !== teamId) throw teamError('workflowNotFound', { workflowId })
    const draft = normalizeWorkflowTriggerDraft({
      source: record.source,
      channelPattern: record.channelPattern,
      externalSource: record.externalSource,
      pathPattern: record.pathPattern,
      maxDepth: record.maxDepth,
    })
    const at = now().toISOString()
    const row = withDatabase(() =>
      upsertWorkflowTriggerRow(db.connection, {
        workflowId,
        source: draft.source,
        channelPattern: draft.channelPattern,
        externalSource: draft.externalSource,
        pathPattern: draft.pathPattern,
        maxDepth: draft.maxDepth,
        at,
      }),
    )
    publish('changed')
    return row
  }

  /** 删除工作流事件触发规则。 */
  function removeWorkflowTriggerCommand(record: Record<string, unknown>): { deleted: boolean } {
    const workflowId = record.workflowId
    if (!isWorkflowIdValue(workflowId)) throw teamError('invalidWorkflowId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const existing = withDatabase(() => getWorkflowRow(db.connection, workflowId))
    if (!existing || existing.teamId !== teamId) throw teamError('workflowNotFound', { workflowId })
    const source = record.source
    if (typeof source !== 'string') throw teamError('invalidWorkflowTrigger')
    const deleted = withDatabase(() => deleteWorkflowTriggerRow(db.connection, workflowId, source))
    publish('changed')
    return { deleted }
  }

  /** 启停工作流事件触发规则。 */
  function setWorkflowTriggerStateCommand(record: Record<string, unknown>): WorkflowTriggerSummary {
    const workflowId = record.workflowId
    if (!isWorkflowIdValue(workflowId)) throw teamError('invalidWorkflowId')
    if (typeof record.enabled !== 'boolean') throw teamError('invalidWorkflowTrigger')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const existing = withDatabase(() => getWorkflowRow(db.connection, workflowId))
    if (!existing || existing.teamId !== teamId) throw teamError('workflowNotFound', { workflowId })
    const source = record.source
    if (typeof source !== 'string') throw teamError('invalidWorkflowTrigger')
    const at = now().toISOString()
    const row = withDatabase(() =>
      setWorkflowTriggerEnabledRow(db.connection, {
        workflowId,
        source,
        enabled: record.enabled as boolean,
        at,
      }),
    )
    publish('changed')
    return row
  }

  /** 列出工作流的所有事件触发规则。 */
  function listWorkflowTriggersCommand(record: Record<string, unknown>): WorkflowTriggerSummary[] {
    const workflowId = record.workflowId
    if (!isWorkflowIdValue(workflowId)) throw teamError('invalidWorkflowId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const existing = withDatabase(() => getWorkflowRow(db.connection, workflowId))
    if (!existing || existing.teamId !== teamId) throw teamError('workflowNotFound', { workflowId })
    return withDatabase(() => listWorkflowTriggerSummaries(db.connection, workflowId))
  }

  // ── Workflow Webhook 命令（#169） ───────────────────────────────────────

  function webhookUrl(routeId: string): string | null {
    const base = options.webhookBaseUrl?.()
    if (!base) return null
    return `${base.replace(/\/+$/, '')}/v1/webhooks/${routeId}`
  }

  function rowToWebhook(row: WorkflowWebhookRow): WorkflowWebhookSummary {
    return {
      routeId: row.id,
      workflowId: row.workflow_id,
      url: webhookUrl(row.id),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }
  }

  /** webhook 命令的公共前置：workflow 存在且属于写入团队。 */
  function requireWebhookWorkflow(record: Record<string, unknown>): { workflowId: string; teamId: string } {
    const workflowId = record.workflowId
    if (!isWorkflowIdValue(workflowId)) throw teamError('invalidWorkflowId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const workflow = withDatabase(() => getWorkflowRow(db.connection, workflowId))
    if (!workflow || workflow.teamId !== teamId) throw teamError('workflowNotFound', { workflowId })
    return { workflowId, teamId }
  }

  function requireWebhookCipher(): WebhookSecretCipher {
    const cipher = options.webhookSecretCipher
    if (!cipher) throw teamError('unavailable')
    return cipher
  }

  /** safeStorage 不可用时拒绝落库，而不是退回可逆编码。 */
  function sealWebhookSecret(cipher: WebhookSecretCipher, secret: string): string {
    try {
      return cipher.seal(secret)
    } catch {
      throw teamError('unavailable')
    }
  }

  /** 读取工作流的 webhook 路由；未配置时抛 workflowWebhookNotFound。 */
  function workflowWebhookDetailCommand(record: Record<string, unknown>): WorkflowWebhookSummary {
    const { workflowId } = requireWebhookWorkflow(record)
    const row = withDatabase(() => findWorkflowWebhookRow(db.connection, workflowId))
    if (!row) throw teamError('workflowWebhookNotFound', { workflowId })
    return rowToWebhook(row)
  }

  /** 生成路由与一次性 secret（明文只在这个返回值里出现）。 */
  function createWorkflowWebhookCommand(record: Record<string, unknown>): WorkflowWebhookSecretResult {
    const { workflowId, teamId } = requireWebhookWorkflow(record)
    const cipher = requireWebhookCipher()
    const secret = createWebhookSecret()
    const routeId = (options.newWebhookRouteId ?? (() => randomUUID()))()
    const at = now().toISOString()
    const row = withDatabase(() =>
      createWorkflowWebhookRow(db.connection, {
        id: routeId,
        workflowId,
        teamId,
        secretCiphertext: sealWebhookSecret(cipher, secret),
        at,
      }),
    )
    publish('changed')
    return { webhook: rowToWebhook(row), secret }
  }

  /** 轮换 secret：旧 secret 立即失效（密文被覆盖）。 */
  function rotateWorkflowWebhookCommand(record: Record<string, unknown>): WorkflowWebhookSecretResult {
    const { workflowId } = requireWebhookWorkflow(record)
    const cipher = requireWebhookCipher()
    const existing = withDatabase(() => findWorkflowWebhookRow(db.connection, workflowId))
    if (!existing) throw teamError('workflowWebhookNotFound', { workflowId })
    const secret = createWebhookSecret()
    const at = now().toISOString()
    const row = withDatabase(() =>
      rotateWorkflowWebhookSecretRow(db.connection, {
        routeId: existing.id,
        secretCiphertext: sealWebhookSecret(cipher, secret),
        at,
      }),
    )
    if (!row) throw teamError('workflowWebhookNotFound', { workflowId })
    publish('changed')
    return { webhook: rowToWebhook(row), secret }
  }

  /** 撤销路由：写墓碑后删除，旧 URL 永久 404。已撤销时返回 revoked=false。 */
  function removeWorkflowWebhookCommand(record: Record<string, unknown>): { revoked: boolean } {
    const { workflowId } = requireWebhookWorkflow(record)
    const existing = withDatabase(() => findWorkflowWebhookRow(db.connection, workflowId))
    if (!existing) return { revoked: false }
    const revoked = withDatabase(() =>
      revokeWorkflowWebhookRow(db.connection, {
        routeId: existing.id,
        reason: 'removed',
        at: now().toISOString(),
      }),
    )
    publish('changed')
    return { revoked }
  }

  /**
   * 本地脚本开关（#168）：只写 `automation_agents` 行。
   * 起停 HTTP 服务由宿主（主进程接线）通过回调完成 —— 门面不持有服务器。
   */
  function setAutomationCommand(record: Record<string, unknown>): AutomationAgentState {
    const teammateId = record.teammateId
    if (!isTeammateId(teammateId)) throw teamError('invalidTeammateId')
    if (typeof record.enabled !== 'boolean') throw teamError('invalidCommand')
    const rawRuns = record.runsPerHour
    if (
      rawRuns !== undefined
      && (typeof rawRuns !== 'number'
        || !Number.isInteger(rawRuns)
        || rawRuns < 1
        || rawRuns > AUTOMATION_MAX_RUNS_PER_HOUR)
    ) {
      throw teamError('invalidCommand')
    }
    const teamId = resolveWriteTeamId(record.teamId, false)
    const row = withDatabase(() => findTeammateRow(db.connection, teamId, teammateId))
    if (!row) throw teamError('teammateNotFound', { teammateId })
    if (row.archived_at !== null) throw teamError('teammateArchived', { teammateId })

    const result = withDatabase(() =>
      upsertAutomationAgentState(db.connection, {
        teammateId,
        enabled: record.enabled as boolean,
        ...(rawRuns === undefined ? {} : { runsPerHour: rawRuns }),
        at: now().toISOString(),
      }),
    )
    publish('changed')
    try {
      options.onAutomationSettingsChanged?.(teammateId)
    } catch {
      // 宿主接线失败不能回滚开关本身：下一次启动按开关状态重建服务器。
    }
    return result
  }

  // ── 迁移与模板命令（#172）─────────────────────────────────────────

  /** 迁移命令的公共前置：未注入服务时返回 unavailable（非桌面降级等场景）。 */
  function requireTransfer(): TeammateTransferService {
    if (!transfer) throw teamError('unavailable')
    return transfer
  }

  function transferExportCommand(record: Record<string, unknown>): TeamCommandValue {
    const teammateIds = record.teammateIds
    if (
      !Array.isArray(teammateIds)
      || teammateIds.length === 0
      || teammateIds.some((id) => typeof id !== 'string')
    ) {
      throw teamError('invalidTransferInput')
    }
    const targetPath = record.targetPath
    if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
      throw teamError('invalidTransferInput')
    }
    const result = requireTransfer().exportTransfer({
      teammateIds: teammateIds as string[],
      targetPath,
    })
    publish('changed')
    return result
  }

  function transferPreviewCommand(record: Record<string, unknown>): TeamCommandValue {
    const path = record.path
    if (typeof path !== 'string' || path.trim().length === 0) {
      throw teamError('invalidTransferInput')
    }
    return requireTransfer().previewTransfer(path)
  }

  function transferApplyCommand(record: Record<string, unknown>): TeamCommandValue {
    const path = record.path
    if (typeof path !== 'string' || path.trim().length === 0) {
      throw teamError('invalidTransferInput')
    }
    const keys = record.keys
    if (!Array.isArray(keys) || keys.length === 0 || keys.some((key) => typeof key !== 'string')) {
      throw teamError('invalidTransferInput')
    }
    if (typeof record.includeSettings !== 'boolean') {
      throw teamError('invalidTransferInput')
    }
    const result = requireTransfer().applyTransfer(path, {
      keys: keys as string[],
      includeSettings: record.includeSettings,
    })
    publish('changed')
    return result
  }

  function templateExportCommand(record: Record<string, unknown>): TeamCommandValue {
    const teammateId = record.teammateId
    if (!isTeammateId(teammateId)) throw teamError('invalidTeammateId')
    const targetPath = record.targetPath
    if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
      throw teamError('invalidTransferInput')
    }
    const result = requireTransfer().exportTemplate(teammateId, targetPath)
    publish('changed')
    return result
  }

  function templatePreviewCommand(record: Record<string, unknown>): TeamCommandValue {
    const path = record.path
    if (typeof path !== 'string' || path.trim().length === 0) {
      throw teamError('invalidTransferInput')
    }
    return requireTransfer().previewTemplate(path)
  }

  function templateApplyCommand(record: Record<string, unknown>): TeamCommandValue {
    const path = record.path
    if (typeof path !== 'string' || path.trim().length === 0) {
      throw teamError('invalidTransferInput')
    }
    const result = requireTransfer().applyTemplate(path)
    publish('changed')
    return result
  }

  function execute(command: unknown): TeamCommandValue {
    const type = readCommandType(command)
    const record = command as Record<string, unknown>
    switch (type) {
      case 'team.state':
        return state(readCommandTeamId(record))
      case 'team.health':
        return health()
      case 'team.teammate.create':
        return insertTeammate(record.teamId, record.teammate)
      case 'team.teammate.update':
        return updateTeammate(record)
      case 'team.teammate.archive':
        return archiveTeammate(record)
      case 'team.teammate.archivePreview':
        return archiveTeammatePreview(record)
      case 'team.teammate.import':
        return importTeammate(record)
      case 'team.layout.createGroup':
        return createLayoutGroup(record)
      case 'team.layout.renameGroup':
        return renameLayoutGroup(record)
      case 'team.layout.deleteGroup':
        return deleteLayoutGroup(record)
      case 'team.layout.moveGroup':
        return moveLayoutGroup(record)
      case 'team.layout.moveMember':
        return moveLayoutMember(record)
      case 'team.dm.appendMessages':
        return appendDmMessages(record)
      case 'team.dm.loadMessages':
        return loadDmMessages(record)
      case 'team.dm.markRead':
        return markDmRead(record)
      case 'team.dm.markUnread':
        return markDmUnread(record)
      // ── 助手记忆（#167） ──
      case 'team.memory.list':
        return listMemoryCommand(record)
      case 'team.memory.remember':
        return rememberMemoryCommand(record)
      case 'team.memory.update':
        return updateMemoryCommand(record)
      case 'team.memory.forget':
        return forgetMemoryCommand(record)
      case 'team.memory.setInclusion':
        return setMemoryInclusionCommand(record)
      case 'team.memory.applyReview':
        return applyMemoryReviewCommand(record)
      case 'team.memory.discardReview':
        return discardMemoryReviewCommand(record)
      case 'team.memory.chatCleared':
        return memoryChatClearedCommand(record)
      case 'team.mailbox.send':
        return sendMailbox(record)
      case 'team.mailbox.load':
        return loadMailbox(record)
      case 'team.mailbox.markRead':
        return markMailboxReadCommand(record)
      case 'team.channel.create':
        return createChannel(record)
      case 'team.channel.archive':
        return archiveChannel(record)
      case 'team.channel.update':
        return updateChannel(record)
      case 'team.channel.unarchive':
        return unarchiveChannel(record)
      case 'team.channel.addMember':
        return addChannelMember(record)
      case 'team.channel.removeMember':
        return removeChannelMember(record)
      case 'team.channel.sendMessage':
        return sendChannelMessage(record)
      case 'team.channel.loadMessages':
        return loadChannelMessages(record)
      case 'team.channel.markRead':
        return markChannelReadCommand(record)
      case 'team.channel.list':
        return listChannels(record)
      case 'team.channel.detail':
        return channelDetail(record)
      case 'team.channel.sidebarProjection':
        return channelSidebarProjection(record)
      case 'team.channel.assignTask':
        return assignChannelTask(record)
      case 'team.channel.listTasks':
        return listChannelTasks(record)
      case 'team.channel.updateTaskStatus':
        return updateChannelTaskStatus(record)
      case 'team.channel.listApprovals':
        return listChannelApprovals(record)
      // ── Workflow 命令（PA-21 #150） ──
      case 'team.workflow.create':
        return createWorkflowCommand(record)
      case 'team.workflow.update':
        return updateWorkflowCommand(record)
      case 'team.workflow.setState':
        return setWorkflowStateCommand(record)
      case 'team.workflow.list':
        return listWorkflowsCommand(record)
      case 'team.workflow.detail':
        return workflowDetailCommand(record)
      case 'team.workflow.delete':
        return deleteWorkflowCommand(record)
      // ── Workflow Run 命令（PA-22 #151） ──
      case 'team.workflow.run.list':
        return listWorkflowRunsCommand(record)
      case 'team.workflow.run.detail':
        return workflowRunDetailCommand(record)
      // ── Workflow Schedule 命令（PA-24 #153） ──
      case 'team.workflow.schedule.set':
        return setWorkflowScheduleCommand(record)
      case 'team.workflow.schedule.remove':
        return removeWorkflowScheduleCommand(record)
      case 'team.workflow.schedule.setState':
        return setWorkflowScheduleStateCommand(record)
      case 'team.workflow.schedule.detail':
        return workflowScheduleDetailCommand(record)
      // ── Workflow Trigger 命令（PA-25 #154） ──
      case 'team.workflow.trigger.set':
        return setWorkflowTriggerCommand(record)
      case 'team.workflow.trigger.remove':
        return removeWorkflowTriggerCommand(record)
      case 'team.workflow.trigger.setState':
        return setWorkflowTriggerStateCommand(record)
      case 'team.workflow.trigger.list':
        return listWorkflowTriggersCommand(record)
      // ── Workflow Webhook 命令（#169） ──
      case 'team.workflow.webhook.detail':
        return workflowWebhookDetailCommand(record)
      case 'team.workflow.webhook.create':
        return createWorkflowWebhookCommand(record)
      case 'team.workflow.webhook.rotate':
        return rotateWorkflowWebhookCommand(record)
      case 'team.workflow.webhook.remove':
        return removeWorkflowWebhookCommand(record)
      // ── 本地脚本开关（#168）：只写开关行，宿主负责起停服务 ──
      case 'team.automation.set':
        return setAutomationCommand(record)
      // ── 迁移与模板分享（#172）：transfer 服务由宿主注入 ──
      case 'team.transfer.export':
        return transferExportCommand(record)
      case 'team.transfer.preview':
        return transferPreviewCommand(record)
      case 'team.transfer.apply':
        return transferApplyCommand(record)
      case 'team.template.export':
        return templateExportCommand(record)
      case 'team.template.preview':
        return templatePreviewCommand(record)
      case 'team.template.apply':
        return templateApplyCommand(record)
      default:
        throw teamError('unknownCommand', { command: type.slice(0, 64) })
    }
  }

  /** 异步命令分发（workflow run/stop/retry/approve + scheduled trigger）。 */
  async function executeAsync(command: unknown): Promise<TeamCommandValue> {
    const type = readCommandType(command)
    const record = command as Record<string, unknown>
    switch (type) {
      case 'team.workflow.github.start':
        if (!workflowGithub) throw teamError('invalidCommand')
        return workflowGithub.start()
      case 'team.workflow.github.status':
        if (!workflowGithub) throw teamError('invalidCommand')
        return workflowGithub.state()
      case 'team.workflow.github.disconnect':
        if (!workflowGithub) throw teamError('invalidCommand')
        return workflowGithub.disconnect()
      case 'team.workflow.github.latestEvent':
        if (!workflowGithub || typeof record.repository !== 'string' || !record.repository.trim()) throw teamError('invalidCommand')
        return workflowGithub.latestEvent(record.repository, typeof record.event === 'string' ? record.event : undefined)
      case 'team.workflow.run':
        return startWorkflowRunCommand(record)
      case 'team.workflow.run.scheduled':
        return startScheduledWorkflowRunCommand(record)
      case 'team.workflow.run.triggered':
        return startTriggeredWorkflowRunCommand(record)
      // Webhook 投递：Run 与 receipt 已由 webhookEvents 同事务落库，这里只推进执行器。
      case 'team.workflow.run.webhook':
        return startTriggeredWorkflowRunCommand(record)
      case 'team.workflow.run.stop':
        return stopWorkflowRunCommand(record)
      case 'team.workflow.run.retry':
        return retryWorkflowRunCommand(record)
      case 'team.workflow.run.approve':
        return approveWorkflowRunCommand(record)
      // ── 频道编排命令（#164）：都要驱动引擎，走异步入口 ──
      case 'team.channel.respond':
        return respondChannelCommand(record)
      case 'team.channel.task':
        return channelTaskCommand(record)
      case 'team.channel.approval.respond':
        return respondChannelApprovalCommand(record)
      default:
        // 同步命令走 execute
        return execute(command)
    }
  }

  function notify(event: TeamProjectionEvent): void {
    for (const listener of listeners) listener(event)
  }

  function subscribe(listener: TeamProjectionListener): () => void {
    listeners.add(listener)
    listener({ ...state(), reason: 'snapshot' })
    return () => {
      listeners.delete(listener)
    }
  }

  function publish(reason: TeamProjectionReason = 'changed'): TeamProjectionEvent {
    seq += 1
    const event: TeamProjectionEvent = { ...state(), reason }
    notify(event)
    return event
  }

  return {
    state,
    health,
    execute,
    executeAsync,
    subscribe,
    publish,
    observeTeammateStatus,
    resolveDmTeammate,
    recoverChannelTasks: () => getOrchestrator().recover(),
  }
}

export type { TeamErrorCode }
