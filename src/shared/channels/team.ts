/**
 * 团队域 Channel 定义 — IPC 与 DTO 的单一真相源（PA-03 #132）。
 *
 * 前缀 `team:`。命令进、投影出：
 *   state   — 读团队状态投影（空库返回空列表，带领域 seq）
 *   health  — 读数据库健康报告
 *   command — 后续域命令的统一挂载点；未知命令返回稳定错误码
 * 事件：
 *   projection — 投影变化广播，带单调递增 seq；Renderer 不直连数据库。
 *
 * 注意：这里的 `team:` 前缀只承载持久 Teammate 团队域，与引擎原生 Agent Team
 * （TeamContext / teammateTranscripts）无关，两者类型与列表不得合并。
 */
import { defineNamespace, type DeriveEventApi, type DeriveRendererApi } from '@/shared/channelMap'
import type { EffortLevel } from '@/shared/effort'
import type { PermissionMode } from '@/shared/channels/claudeCode'
import type { TeammateAvatarFace, TeammateAvatarHue, TeammateAvatarShape } from '@/shared/teammateAvatar'
import type { TeamErrorPayload } from '@electron/team/errors'
import type { AutomationAgentState, AutomationAgentStates } from '@/shared/automation'
import type { ModelRef } from '@/shared/modelFailover'
import type { Message } from '@/types'

export const TEAM_PREFIX = 'team:'

/** teamId 的最大长度；超出视为越界参数。 */
export const TEAM_ID_MAX_LENGTH = 128

/** 侧边栏分组名的长度上限（PA-06）。 */
export const TEAM_GROUP_NAME_MAX_LENGTH = 40
/** 分组嵌套层数上限：根之下最多 3 层（PA-06）。 */
export const TEAM_GROUP_MAX_DEPTH = 3

/** Teammate 持久实体的状态；状态优先级（等待/工作/未读/空闲）在 PA-12 投影。 */
export const TEAMMATE_STATUSES = [
  'idle',
  'working',
  'waiting',
  'failed',
  'responded',
  'asleep',
] as const
export type TeammateStatus = (typeof TEAMMATE_STATUSES)[number]

export const TEAMMATE_NAME_MAX_LENGTH = 80
// 角色标签允许完整描述句（从模板导入时按首句截取），UI 层负责展示截断
export const TEAMMATE_TITLE_MAX_LENGTH = 200
export const TEAMMATE_PROVIDER_MAX_LENGTH = 40
export const TEAMMATE_MODEL_MAX_LENGTH = 160
export const TEAMMATE_INSTRUCTIONS_MAX_LENGTH = 200_000
export const TEAMMATE_DIRECTORY_MAX_ITEMS = 32
export const TEAMMATE_DIRECTORY_MAX_LENGTH = 1024
export const TEAMMATE_LIST_MAX_ITEMS = 64
export const TEAMMATE_LIST_ITEM_MAX_LENGTH = 128
export const TEAMMATE_ID_MAX_LENGTH = 128
export const TEAMMATE_AVATAR_URL_MAX_LENGTH = 2048

/** 队友权限档位沿用会话级 PermissionMode，避免两套口径。 */
export const TEAMMATE_PERMISSION_PROFILES: readonly PermissionMode[] = [
  'default',
  'plan',
  'acceptEdits',
  'bypassPermissions',
]

/** Router 的保留队友 ID：固定第一位、不可删除的项目经理队友（PA-14 起有实体行）。
 *  PA-07 起作为归档交接的缺省目标：未完成工单归它名下，不伪造历史队友。 */
export const ROUTER_TEAMMATE_ID = 'router'

/** DM 会话 id（teammateId 派生的稳定 UUID）的最大长度。 */
export const TEAM_DM_SESSION_ID_MAX_LENGTH = 128
/** DM 消息 id 的最大长度。 */
export const TEAM_DM_MESSAGE_ID_MAX_LENGTH = 128
/** 历史分页的默认页大小（PA-09）。 */
export const TEAM_DM_MESSAGE_PAGE_SIZE = 50
/** 历史分页的单页上限：limit 越界拒绝（请求大小校验，PA-09）。 */
export const TEAM_DM_MESSAGE_PAGE_MAX = 200
/** 单次 append 命令的最大消息数：请求大小校验（PA-09）。 */
export const TEAM_DM_MESSAGE_MAX_BATCH = 200

// ── Channel 常量（PA-17 #146） ───────────────────────────────────────────

/** Channel id 的最大长度。 */
export const TEAM_CHANNEL_ID_MAX_LENGTH = 128
/** Channel 名称的最大长度。 */
export const TEAM_CHANNEL_NAME_MAX_LENGTH = 120
/** Channel 消息 id 的最大长度。 */
export const TEAM_CHANNEL_MESSAGE_ID_MAX_LENGTH = 128
/** Channel 消息正文的最大长度。 */
export const TEAM_CHANNEL_MESSAGE_MAX_LENGTH = 100_000
/** 单次 append 命令的最大消息数。 */
export const TEAM_CHANNEL_MESSAGE_MAX_BATCH = 200
/** 历史分页的默认页大小。 */
export const TEAM_CHANNEL_MESSAGE_PAGE_SIZE = 50
/** 历史分页的单页上限。 */
export const TEAM_CHANNEL_MESSAGE_PAGE_MAX = 200
/** Channel 可选绑定目录的最大数量。 */
export const TEAM_CHANNEL_DIRECTORY_MAX_ITEMS = 8
/** Channel 绑定目录路径的最大长度。 */
export const TEAM_CHANNEL_DIRECTORY_MAX_LENGTH = 1024
/** Channel 成员 id 的最大长度。 */
export const TEAM_CHANNEL_MEMBER_ID_MAX_LENGTH = 128
/** Channel 成员 role 枚举。 */
export const TEAM_CHANNEL_MEMBER_ROLES = ['human', 'agent'] as const
export type ChannelMemberRole = (typeof TEAM_CHANNEL_MEMBER_ROLES)[number]

// ── Mailbox 常量（PA-10 #139） ───────────────────────────────────────────

/** Mailbox 消息 id 的最大长度。 */
export const TEAM_MAILBOX_MESSAGE_ID_MAX_LENGTH = 128
/** Mailbox 消息正文的最大长度。 */
export const TEAM_MAILBOX_BODY_MAX_LENGTH = 100_000
/** Mailbox 单条消息附件数上限。 */
export const TEAM_MAILBOX_ATTACHMENT_MAX_ITEMS = 10
/** Mailbox 附件引用字符串的最大长度。 */
export const TEAM_MAILBOX_ATTACHMENT_MAX_LENGTH = 1024
/** 队友 @ 接力的轮次上限：超过后接力停止并通知 Router。 */
export const TEAM_MAILBOX_RELAY_LIMIT = 6
/** Mailbox 分页的默认页大小。 */
export const TEAM_MAILBOX_PAGE_SIZE = 50
/** Mailbox 分页的单页上限。 */
export const TEAM_MAILBOX_PAGE_MAX = 200

/** 团队行投影（PA-04 起由持久实体填充）。 */
export interface TeamSummary {
  id: string
  name: string
  createdAt: string
  updatedAt: string
}

/**
 * 队友实体投影。导入模板时复制这些字段，之后队友独立演化；
 * 模板本身不在库里保留引用。
 */
export interface TeammateSummary {
  id: string
  teamId: string
  name: string
  title: string
  instructions: string
  provider: string
  model: string
  reasoningEffort: EffortLevel
  /**
   * 有序备用模型（#170）：主模型因限流 / 账单 / 鉴权 / 网络失败且本回合还没
   * 产生有效工作时，按顺序切到下一个并重放。空数组 = 只跑主模型。
   * 可选：v23 之前的投影快照没有这个字段，读方按空列表处理。
   */
  backupModels?: ModelRef[]
  avatarSeed: string
  avatarHue: TeammateAvatarHue | null
  avatarColor: string | null
  avatarUrl: string | null
  /** 显式挑选的形状/表情；null 表示由 seed 派生（与旧数据兼容）。 */
  avatarShape: TeammateAvatarShape | null
  avatarFace: TeammateAvatarFace | null
  directoryBindings: string[]
  skills: string[]
  mcpServers: string[]
  permissionProfile: PermissionMode
  status: TeammateStatus
  archivedAt: string | null
  createdAt: string
  updatedAt: string
}

/** 创建空白队友的最小输入；缺省字段由服务端补默认值。 */
export interface TeammateDraft {
  name: string
  title?: string
  instructions?: string
  provider?: string
  model: string
  reasoningEffort?: EffortLevel
  /** 备用模型（#170）：上限与合法性由主进程校验，缺省空列表。 */
  backupModels?: ModelRef[]
  avatarSeed?: string
  avatarHue?: TeammateAvatarHue | null
  avatarColor?: string | null
  avatarUrl?: string | null
  avatarShape?: TeammateAvatarShape | null
  avatarFace?: TeammateAvatarFace | null
  directoryBindings?: string[]
  skills?: string[]
  mcpServers?: string[]
  permissionProfile?: PermissionMode
}

/** 编辑队友：所有字段可选，缺省表示保持原值。 */
export type TeammatePatch = Partial<TeammateDraft>

/** 模板来源：Chat Agent 文件或 Work Assistant。 */
export const TEAMMATE_TEMPLATE_SOURCES = ['chat-agent', 'work-assistant'] as const
export type TeammateTemplateSource = (typeof TEAMMATE_TEMPLATE_SOURCES)[number]

/** 模板导入是快照：服务端复制字段，不保留对模板的引用。 */
export type TeammateTemplateDraft = TeammateDraft & { source: TeammateTemplateSource }

/**
 * 侧边栏分组（PA-06）。嵌套通过 `parentId` 表达（null = 顶层）；
 * 兄弟顺序由 `groups` 数组顺序决定。
 */
export interface TeamGroup {
  id: string
  name: string
  parentId: string | null
}

/**
 * 侧边栏布局投影：分组结构 + 成员归属 + 成员顺序。
 * `memberAssignments` 的键为成员 ID（现为队友 ID，频道接入后同构复用），
 * 无条目表示未分组。
 */
export interface TeamSidebarLayout {
  /** 每次成功写入 +1；Renderer 据此丢弃过期响应。 */
  revision: number
  groups: TeamGroup[]
  memberAssignments: Record<string, string>
  /** 成员全局顺序；渲染时按分组过滤。 */
  memberOrder: string[]
}

/** 持久化信封；version 不符按损坏回退默认布局。 */
export interface TeamSidebarLayoutSnapshot extends TeamSidebarLayout {
  version: 1
}

/** 空布局的统一构造：主进程默认值、Renderer 初值与非桌面降级共用同一形状。 */
export function defaultTeamSidebarLayout(): TeamSidebarLayout {
  return { revision: 0, groups: [], memberAssignments: {}, memberOrder: [] }
}

/** 团队状态投影。seq 是领域事件水位，Renderer 断档时据此重新拉取。 */
export interface TeamState {
  seq: number
  asOf: number
  teams: TeamSummary[]
  teammates: TeammateSummary[]
  layout: TeamSidebarLayout
  /**
   * DM 未读数（#161）：由 `conversations` + `conversation_reads` 推导，
   * 键为 teammateId；缺失表示 0。多窗口共享同一份读数。
   */
  dmUnread: Record<string, number>
  /**
   * 本地脚本开关（#168）：键为 teammateId；缺失表示未开启。
   * 写入唯一入口是 `team.automation.set`（主进程负责起停 loopback 服务）。
   */
  automation: AutomationAgentStates
}

export type TeamProjectionReason = 'snapshot' | 'changed'

/** projection 事件载荷：直接应用即幂等；reason=snapshot 表示订阅时的初始快照。 */
export interface TeamProjectionEvent extends TeamState {
  reason: TeamProjectionReason
}

/** 数据库健康报告（PA-01 的 health() 投影，加上时间戳）。 */
export interface TeamHealthReport {
  ok: boolean
  databasePath: string
  schemaVersion: number
  journalMode: string
  foreignKeys: boolean
  writable: boolean
  integrity: string
  lastBackupPath: string | null
  updatedAt: string
}

/** 只读状态查询命令。 */
export interface TeamStateCommand {
  type: 'team.state'
  /** 省略表示读取全部团队；提供时必须是非空且不超过 TEAM_ID_MAX_LENGTH。 */
  teamId?: string
}

/** 健康检查命令。 */
export interface TeamHealthCommand {
  type: 'team.health'
}

/** 创建空白队友。teamId 缺省时落到默认团队（不存在则自动创建）。 */
export interface TeamTeammateCreateCommand {
  type: 'team.teammate.create'
  teamId?: string
  teammate: TeammateDraft
}

/** 编辑队友；archived 队友拒绝编辑。 */
export interface TeamTeammateUpdateCommand {
  type: 'team.teammate.update'
  teamId?: string
  teammateId: string
  patch: TeammatePatch
}

/** 归档队友（PA-07）：未完成工单交接后归档，禁止静默硬删除。 */
export interface TeamTeammateArchiveCommand {
  type: 'team.teammate.archive'
  teamId?: string
  teammateId: string
  /** 未完成工单的交接目标；缺省 Router。不得指向被归档队友自身。 */
  handoverTeammateId?: string
}

/** 归档前预览（PA-07）：确认对话框据此列出受影响的未完成工单数量。 */
export interface TeamTeammateArchivePreviewCommand {
  type: 'team.teammate.archivePreview'
  teamId?: string
  teammateId: string
}

/** 归档预览投影：该队友名下未完成的 Assignment 数与涉及的未完成 Ticket 数。 */
export interface TeammateArchivePreview {
  teammateId: string
  openTickets: number
  openAssignments: number
}

/** 从 Chat Agent / Work Assistant 模板导入一份快照。 */
export interface TeamTeammateImportCommand {
  type: 'team.teammate.import'
  teamId?: string
  template: TeammateTemplateDraft
}

/** 新建分组；parentId 缺省为顶层。 */
export interface TeamLayoutCreateGroupCommand {
  type: 'team.layout.createGroup'
  teamId?: string
  name: string
  parentId?: string | null
}

/** 重命名分组。 */
export interface TeamLayoutRenameGroupCommand {
  type: 'team.layout.renameGroup'
  teamId?: string
  groupId: string
  name: string
}

/** 删除分组：子分组与成员上移一层，成员与分组本身不删除。 */
export interface TeamLayoutDeleteGroupCommand {
  type: 'team.layout.deleteGroup'
  teamId?: string
  groupId: string
}

/** 把分组挂到新父级下（追加到该父级末尾）。 */
export interface TeamLayoutMoveGroupCommand {
  type: 'team.layout.moveGroup'
  teamId?: string
  groupId: string
  parentId: string | null
}

/** 移动成员到分组；beforeMemberId 指定插入位置（缺省追加到目标分组末尾）。 */
export interface TeamLayoutMoveMemberCommand {
  type: 'team.layout.moveMember'
  teamId?: string
  memberId: string
  /** null = 移出所有分组（未分组）。 */
  groupId: string | null
  beforeMemberId?: string | null
}

// ── Channel 命令（PA-17 #146） ────────────────────────────────────────────

/** 频道成员类型：human（本机用户）或 agent（队友）。 */
export interface ChannelMemberSummary {
  channelId: string
  memberId: string
  role: ChannelMemberRole
  addedAt: string
}

/** 频道实体投影。 */
export interface ChannelSummary {
  id: string
  teamId: string
  name: string
  purpose: string
  /** 频道指令（长文本，可为空）。 */
  instructions?: string
  directories: string[]
  /** 频道自动协调者；历史频道缺省为 null。 */
  coordinatorId?: string | null
  archivedAt: string | null
  createdAt: string
  updatedAt: string
}

/** 频道消息投影。 */
export interface ChannelMessageSummary {
  id: string
  channelId: string
  authorId: string
  authorKind: 'human' | 'agent' | 'coordinator'
  body: string
  replyToMessageId: string | null
  seq: number
  createdAt: string
}

/** 创建频道。 */
export interface TeamChannelCreateCommand {
  type: 'team.channel.create'
  teamId?: string
  name: string
  purpose?: string
  instructions?: string
  directories?: string[]
  coordinatorId?: string | null
}

/** 归档频道（归档后不可再发消息，历史仍可读）。 */
export interface TeamChannelArchiveCommand {
  type: 'team.channel.archive'
  teamId?: string
  channelId: string
}

/** 频道可编辑字段；缺省表示保持原值。 */
export interface ChannelPatch {
  name?: string
  purpose?: string
  instructions?: string
  directories?: string[]
  coordinatorId?: string | null
}

/** 编辑频道（名称 / 称号 / 绑定目录 / 协调者）。 */
export interface TeamChannelUpdateCommand {
  type: 'team.channel.update'
  teamId?: string
  channelId: string
  patch: ChannelPatch
}

/** 恢复已归档频道。 */
export interface TeamChannelUnarchiveCommand {
  type: 'team.channel.unarchive'
  teamId?: string
  channelId: string
}

/** 添加频道成员。 */
export interface TeamChannelAddMemberCommand {
  type: 'team.channel.addMember'
  teamId?: string
  channelId: string
  memberId: string
  role: ChannelMemberRole
}

/** 移除频道成员。 */
export interface TeamChannelRemoveMemberCommand {
  type: 'team.channel.removeMember'
  teamId?: string
  channelId: string
  memberId: string
}

/** 在频道发消息。归档频道拒绝。 */
export interface TeamChannelSendMessageCommand {
  type: 'team.channel.sendMessage'
  teamId?: string
  channelId: string
  messageId: string
  authorId: string
  authorKind: 'human' | 'agent' | 'coordinator'
  body: string
  replyToMessageId?: string | null
}

/** 分页读取频道消息。 */
export interface TeamChannelLoadMessagesCommand {
  type: 'team.channel.loadMessages'
  teamId?: string
  channelId: string
  beforeSeq?: number
  limit?: number
}

/** 标记频道已读位（through_sequence 语义：该成员已读到此 seq）。 */
export interface TeamChannelMarkReadCommand {
  type: 'team.channel.markRead'
  teamId?: string
  channelId: string
  memberId: string
  throughSeq: number
}

/** 读取频道列表投影。 */
export interface TeamChannelListCommand {
  type: 'team.channel.list'
  teamId?: string
  /** true 时只返回已归档频道。 */
  archived?: boolean
}

/** 读取单个频道详情。 */
export interface TeamChannelDetailCommand {
  type: 'team.channel.detail'
  teamId?: string
  channelId: string
}

/** 频道消息页。 */
export interface ChannelMessagePage {
  messages: ChannelMessageSummary[]
  hasMore: boolean
  oldestSeq: number | null
}

/** 频道已读位与未读数投影。 */
export interface ChannelReadState {
  channelId: string
  memberId: string
  throughSeq: number
  unreadCount: number
}

/** 标记已读的结果。 */
export interface ChannelMarkReadResult {
  channelId: string
  memberId: string
  throughSeq: number
  unreadCount: number
}

// ── 频道任务常量（PA-20 #149） ───────────────────────────────────────────

/** Channel task id 的最大长度。 */
export const TEAM_CHANNEL_TASK_ID_MAX_LENGTH = 128
/** 频道任务标题的最大长度。 */
export const TEAM_CHANNEL_TASK_TITLE_MAX_LENGTH = 200
/** 频道任务正文的最大长度。 */
export const TEAM_CHANNEL_TASK_BODY_MAX_LENGTH = 100_000
/**
 * 频道任务状态（#164）。
 *
 * 旧的 pending/assigned 由迁移折叠进 queued：状态只由主进程权威推进，
 * 渲染层不再自行 patch。
 */
export const TEAM_CHANNEL_TASK_STATES = [
  'queued',
  'running',
  'waiting',
  'paused',
  'completed',
  'failed',
  'cancelled',
] as const
export type ChannelTaskState = (typeof TEAM_CHANNEL_TASK_STATES)[number]
/** 兼容旧命名；语义等同状态。 */
export type ChannelTaskStatus = ChannelTaskState
/** 频道任务分配路径。 */
export const TEAM_CHANNEL_TASK_PATHS = ['lightweight', 'escalate'] as const
export type ChannelTaskPath = (typeof TEAM_CHANNEL_TASK_PATHS)[number]

/** 每个根请求允许的自动指派上限（#164，对齐 OpenBot `CHANNEL_ASSIGNMENT_LIMIT`）。 */
export const TEAM_CHANNEL_ASSIGNMENT_LIMIT = 8
/** 每个频道同时活跃（running / waiting）的任务上限（#164）。 */
export const TEAM_CHANNEL_PARALLEL_LIMIT = 2

/** 频道任务投影。 */
export interface ChannelTaskSummary {
  id: string
  channelId: string
  title: string
  body: string
  assignerId: string
  assigneeId: string
  state: ChannelTaskState
  /** 分配路径：lightweight = 轻运行（不建 Ticket）；escalate = 升级 Router 建单。 */
  path: ChannelTaskPath
  /** 升级路径关联的 Ticket ID（lightweight 时为 null）。 */
  ticketId: string | null
  /** 触发这条任务的频道消息 ID。 */
  requestMessageId: string | null
  /** 父任务（由某条任务再派生时填写）；根请求为 null。 */
  parentTaskId: string | null
  /** 根请求任务 ID；根任务自身等于 id。 */
  rootTaskId: string
  /** 改派 / 恢复等生命周期操作让 revision 单调 +1。 */
  revision: number
  /** 该任务被自动指派的次数；第 9 次拒绝（受 TEAM_CHANNEL_ASSIGNMENT_LIMIT 约束）。 */
  assignmentCount: number
  /** 该任务独占的执行会话 id；重派后用 revision 派生新会话。 */
  executionSessionId: string | null
  /** 回答落回频道后的消息 ID。 */
  resultMessageId: string | null
  /** 归档时间；归档任务不参与调度，但保留在投影里。 */
  archivedAt: string | null
  /** 排队位置（从 1 起）；非 queued 时为 null。 */
  queuedPosition: number | null
  createdAt: string
  updatedAt: string
}

/** 在频道中指派任务（PA-20 #149）。 */
export interface TeamChannelAssignTaskCommand {
  type: 'team.channel.assignTask'
  teamId?: string
  channelId: string
  /** 任务标题（简短描述）。 */
  title: string
  /** 任务详情（完整指派内容）。 */
  body: string
  /** 指派人 ID（通常是 local-user）。 */
  assignerId: string
  /** 被指派队友 ID。 */
  assigneeId: string
  /** 显式请求升级 Router 建单。 */
  escalateToRouter?: boolean
  /** 触发这条任务的来源频道消息 ID（可选）。 */
  requestMessageId?: string | null
}

/** 查询频道任务列表（PA-20 #149 / #164）。 */
export interface TeamChannelListTasksCommand {
  type: 'team.channel.listTasks'
  teamId?: string
  channelId: string
  /** 只返回指定状态的任务；缺省返回全部。 */
  state?: ChannelTaskState
}

/** 更新频道任务状态（PA-20 #149）。 */
export interface TeamChannelUpdateTaskStatusCommand {
  type: 'team.channel.updateTaskStatus'
  teamId?: string
  channelId: string
  taskId: string
  state: ChannelTaskState
  /** 升级路径关联的 Ticket ID（仅 escalate 路径创建 Ticket 后回填）。 */
  ticketId?: string | null
}

/**
 * 响应一条频道消息（#164）：主进程完成确定性选主 → 需要时一次模型路由 →
 * 为每个选中成员建根任务 → 投递到各自执行会话。渲染层只发这一条命令。
 */
export interface TeamChannelRespondCommand {
  type: 'team.channel.respond'
  teamId?: string
  channelId: string
  /** 已落库的频道消息 ID；同一消息重复响应是幂等的。 */
  messageId: string
  /** 消息正文；缺省时按 messageId 读取已落库内容。 */
  body?: string
  /** 响应的发起人（缺省 local-user）。 */
  authorId?: string
}

/** 一次频道响应的结果投影（#164）。 */
export interface ChannelDispatchResult {
  channelId: string
  requestMessageId: string
  /** 协调者自己的回答（无 @ 且协调者给出了文本时）。 */
  coordinatorReply: { authorId: string; body: string } | null
  tasks: ChannelTaskSummary[]
  /** 因频道并发上限进入排队的任务数。 */
  queuedCount: number
}

/** 任务生命周期动作（#164）：全部服务端实现且幂等。 */
export const TEAM_CHANNEL_TASK_ACTIONS = [
  'stop',
  'resume',
  'reassign',
  'cancel',
  'archive',
  'restore',
] as const
export type ChannelTaskAction = (typeof TEAM_CHANNEL_TASK_ACTIONS)[number]

/** 频道任务生命周期命令（#164）。 */
export interface TeamChannelTaskCommand {
  type: 'team.channel.task'
  teamId?: string
  channelId: string
  taskId: string
  action: ChannelTaskAction
  /** reassign 时的新所有者（必须是频道内可工作的队友）。 */
  assigneeId?: string
  /** 幂等键：同一 operationId 只执行一次，重复调用返回同一结果。 */
  operationId?: string
}

/** 频道内审批状态。 */
export const TEAM_CHANNEL_APPROVAL_STATES = ['pending', 'allowed', 'denied'] as const
export type ChannelApprovalState = (typeof TEAM_CHANNEL_APPROVAL_STATES)[number]

/** 频道任务挂住的工具审批投影（#164）。 */
export interface ChannelApprovalSummary {
  id: string
  channelId: string
  taskId: string
  /** 发起审批的引擎执行会话。 */
  sessionId: string
  /** 引擎侧 permission request id（应答时原样带回）。 */
  requestId: string
  toolUseId: string | null
  toolName: string
  input: Record<string, unknown>
  state: ChannelApprovalState
  createdAt: string
  resolvedAt: string | null
}

/** 列出频道内审批（#164）。 */
export interface TeamChannelListApprovalsCommand {
  type: 'team.channel.listApprovals'
  teamId?: string
  channelId: string
}

/** 原地回答频道内审批（#164）：回答后引擎继续。 */
export interface TeamChannelApprovalRespondCommand {
  type: 'team.channel.approval.respond'
  teamId?: string
  channelId: string
  approvalId: string
  decision: 'allow' | 'deny'
  /** 幂等键：同一 operationId 只执行一次。 */
  operationId?: string
}

/** 任务投影变化事件（#164）：主进程权威推进后推给渲染层。 */
export interface ChannelTaskEvent {
  channelId: string
  task: ChannelTaskSummary
}

/** 审批投影变化事件（#164）。 */
export interface ChannelApprovalEvent {
  channelId: string
  approval: ChannelApprovalSummary
}

// ── 频道侧边栏投影（PA-18 #147） ─────────────────────────────────────────

/**
 * 频道侧边栏行投影：聚合频道基本信息、成员列表、最后消息摘要与当前成员未读数。
 * Renderer 据此渲染频道行（频道名、成员头像堆叠、最后消息摘要、未读徽标）。
 */
export interface ChannelSidebarItem {
  channel: ChannelSummary
  members: ChannelMemberSummary[]
  lastMessage: ChannelMessageSummary | null
  unreadCount: number
}

/** 读取频道侧边栏投影（PA-18 #147）。 */
export interface TeamChannelSidebarProjectionCommand {
  type: 'team.channel.sidebarProjection'
  teamId?: string
  /** 当前用户成员 id（用于查未读数）；缺省 'local-user'。 */
  memberId?: string
}

// ── Workflow 常量（PA-21 #150） ──────────────────────────────────────────

/** Workflow id 的最大长度。 */
export const TEAM_WORKFLOW_ID_MAX_LENGTH = 128
/** Workflow 名称的最大长度。 */
export const TEAM_WORKFLOW_NAME_MAX_LENGTH = 200
/** Workflow 步骤指令的最大长度。 */
export const TEAM_WORKFLOW_INSTRUCTION_MAX_LENGTH = 100_000
/** Workflow 步骤数上限。 */
export const TEAM_WORKFLOW_MAX_STEPS = 32
/** Workflow 步骤类型枚举。 */
export const TEAM_WORKFLOW_STEP_KINDS = ['teammate', 'approval'] as const
export type WorkflowStepKind = (typeof TEAM_WORKFLOW_STEP_KINDS)[number]
export const TEAM_WORKFLOW_NODE_KINDS = ['text', 'prompt', 'asset', 'llm', 'agent', 'image', 'trigger', 'condition', 'approval', 'output', 'note', 'shape'] as const
export type WorkflowNodeKind = (typeof TEAM_WORKFLOW_NODE_KINDS)[number]
export type WorkflowFieldValue = string | number | boolean

export interface WorkflowPoint { x: number; y: number }
export interface WorkflowNodeSize { width?: number; height?: number; font?: number }
export interface WorkflowGraphNode {
  id: string
  kind: WorkflowNodeKind
  at: WorkflowPoint
  size?: WorkflowNodeSize
  locked?: boolean
  fields: Record<string, WorkflowFieldValue>
  schedule?: Record<string, WorkflowFieldValue>
}
export interface WorkflowGraphEdge {
  id: string
  from: string
  to: string
  type: 'text' | 'image' | 'file'
  branch?: 'yes' | 'no'
}
export interface WorkflowStroke { id: string; brush: string; color: string; width: number; points: WorkflowPoint[] }
export interface WorkflowGraph { nodes: WorkflowGraphNode[]; edges: WorkflowGraphEdge[]; strokes: WorkflowStroke[] }
export const EMPTY_WORKFLOW_GRAPH: WorkflowGraph = { nodes: [], edges: [], strokes: [] }
/** Workflow 定义状态：active 可被触发执行；paused 暂停。 */
export const TEAM_WORKFLOW_STATES = ['active', 'paused'] as const
export type WorkflowState = (typeof TEAM_WORKFLOW_STATES)[number]

/** Workflow 步骤投影。 */
export interface WorkflowStepSummary {
  id: string
  workflowId: string
  position: number
  kind: WorkflowStepKind
  /** 队友步骤：队友 ID；审批步骤：null。 */
  teammateId: string | null
  /** 队友步骤：可选模型覆盖（不填用队友自身的模型）。 */
  modelOverride: string | null
  /** 队友步骤：可选 provider 覆盖。 */
  providerOverride: string | null
  /** 该步骤的指令。审批步骤的指令作为审批提示。 */
  instruction: string
  createdAt: string
  updatedAt: string
}

/** Workflow 定义投影。 */
export interface WorkflowSummary {
  id: string
  teamId: string
  name: string
  state: WorkflowState
  steps: WorkflowStepSummary[]
  graph: WorkflowGraph
  createdAt: string
  updatedAt: string
}

/** 创建工作流的步骤输入。 */
export interface WorkflowStepDraft {
  kind: WorkflowStepKind
  /** 队友步骤必填；审批步骤忽略。 */
  teammateId?: string
  /** 可选模型覆盖。 */
  modelOverride?: string
  /** 可选 provider 覆盖。 */
  providerOverride?: string
  /** 步骤指令。 */
  instruction: string
}

/** 创建工作流。 */
export interface TeamWorkflowCreateCommand {
  type: 'team.workflow.create'
  teamId?: string
  name: string
  steps?: WorkflowStepDraft[]
  graph?: WorkflowGraph
}

/** 更新工作流（含步骤重排）。整体替换步骤。 */
export interface TeamWorkflowUpdateCommand {
  type: 'team.workflow.update'
  teamId?: string
  workflowId: string
  name?: string
  steps?: WorkflowStepDraft[]
  graph?: WorkflowGraph
}

/** 启停工作流。 */
export interface TeamWorkflowSetStateCommand {
  type: 'team.workflow.setState'
  teamId?: string
  workflowId: string
  state: WorkflowState
}

/** 列出工作流。 */
export interface TeamWorkflowListCommand {
  type: 'team.workflow.list'
  teamId?: string
}

/** 读取单个工作流详情。 */
export interface TeamWorkflowDetailCommand {
  type: 'team.workflow.detail'
  teamId?: string
  workflowId: string
}

/** 删除工作流。 */
export interface TeamWorkflowDeleteCommand {
  type: 'team.workflow.delete'
  teamId?: string
  workflowId: string
}

// ── Workflow Run 常量（PA-22 #151） ─────────────────────────────────────

/** Workflow Run 状态。 */
export const TEAM_WORKFLOW_RUN_STATES = [
  'pending',
  'running',
  'awaiting_approval',
  'completed',
  'stopped',
  'failed',
] as const
export type WorkflowRunState = (typeof TEAM_WORKFLOW_RUN_STATES)[number]

/** Workflow Run 的触发来源（#169：运行历史里区分手动/定时/事件/webhook）。 */
export const TEAM_WORKFLOW_RUN_TRIGGERS = ['manual', 'schedule', 'event', 'webhook'] as const
export type WorkflowRunTrigger = (typeof TEAM_WORKFLOW_RUN_TRIGGERS)[number]

/** Workflow Run 步骤状态。 */
export const TEAM_WORKFLOW_RUN_STEP_STATES = [
  'pending',
  'running',
  'completed',
  'failed',
  'skipped',
  'awaiting_approval',
  'approved',
  'rejected',
] as const
export type WorkflowRunStepState = (typeof TEAM_WORKFLOW_RUN_STEP_STATES)[number]

/** Workflow Run 步骤投影。 */
export interface WorkflowRunStepSummary {
  id: string
  runId: string
  position: number
  /** 快照中的步骤定义（冻结）。 */
  kind: WorkflowStepKind
  teammateId: string | null
  modelOverride: string | null
  providerOverride: string | null
  instruction: string
  /** 该步骤的执行状态。 */
  state: WorkflowRunStepState
  /** 该步骤的产出摘要（teammate 步骤完成后填入）。 */
  outputSummary: string | null
  /** 该步骤产出引用（路径或 URI，供后续步骤按需读取）。 */
  outputRef: string | null
  /** Assignment ID（teammate 步骤关联的 Super Agent 工单执行）。 */
  assignmentId: string | null
  /** 审批回答（approval 步骤被人回答后填入）。 */
  approvalResponse: string | null
  startedAt: string | null
  endedAt: string | null
  /** 失败或跳过原因。 */
  failReason: string | null
}

export const TEAM_WORKFLOW_RUN_NODE_STATES = [
  'pending', 'running', 'completed', 'failed', 'skipped', 'awaiting_approval', 'approved', 'rejected',
] as const
export type WorkflowRunNodeState = (typeof TEAM_WORKFLOW_RUN_NODE_STATES)[number]

export interface WorkflowRunNodeSummary {
  id: string
  runId: string
  nodeId: string
  position: number
  kind: WorkflowNodeKind
  state: WorkflowRunNodeState
  outputSummary: string | null
  outputRef: string | null
  approvalResponse: string | null
  startedAt: string | null
  endedAt: string | null
  failReason: string | null
}

/** Workflow Run 投影。 */
export interface WorkflowRunSummary {
  id: string
  teamId: string
  workflowId: string
  /** 启动时的定义快照（JSON 文本，冻结）。 */
  snapshotJson: string
  /** 关联的 Ticket ID（一次 Run = 一张 Ticket）。 */
  ticketId: string | null
  state: WorkflowRunState
  /** 当前执行到的步骤位置（0-based）。 */
  currentStep: number
  steps: WorkflowRunStepSummary[]
  graphNodes: WorkflowRunNodeSummary[]
  startedAt: string
  endedAt: string | null
  /** 失败或停止原因。 */
  failReason: string | null
  /** 触发来源；旧数据迁移后为 manual。 */
  trigger: WorkflowRunTrigger
  /** 触发来源的补充标识（webhook 投递 ID、定时来源、事件 source 等）。 */
  triggerRef: string | null
}

/** 启动工作流运行。 */
export interface TeamWorkflowRunStartCommand {
  type: 'team.workflow.run'
  teamId?: string
  workflowId: string
  /**
   * 触发时附加的一段输入（#168 本地脚本 routine）：拼到第一个执行步骤的
   * 指令末尾，并随 run 快照落库（崩溃恢复后重发仍是同一段输入）。
   */
  payload?: string
}

export interface TeamWorkflowGithubStartCommand { type: 'team.workflow.github.start' }
export interface TeamWorkflowGithubStatusCommand { type: 'team.workflow.github.status' }
export interface TeamWorkflowGithubDisconnectCommand { type: 'team.workflow.github.disconnect' }
export interface TeamWorkflowGithubLatestEventCommand {
  type: 'team.workflow.github.latestEvent'
  repository: string
  event?: string
}

export interface WorkflowGithubRepository { fullName: string; private: boolean }
export interface WorkflowGithubState {
  connected: boolean
  login: string | null
  repositories: WorkflowGithubRepository[]
  userCode: string | null
  verificationUri: string | null
  expiresAt: number | null
  error: string | null
}

/** 停止工作流运行。 */
export interface TeamWorkflowRunStopCommand {
  type: 'team.workflow.run.stop'
  teamId?: string
  runId: string
}

/** 重试工作流运行（从失败的步骤重新开始）。 */
export interface TeamWorkflowRunRetryCommand {
  type: 'team.workflow.run.retry'
  teamId?: string
  runId: string
}

/** 回答审批步骤。 */
export interface TeamWorkflowRunApproveCommand {
  type: 'team.workflow.run.approve'
  teamId?: string
  runId: string
  /** approved 或 rejected。 */
  response: 'approved' | 'rejected'
  /** 可选附加说明。 */
  note?: string
}

/** 列出工作流运行历史。 */
export interface TeamWorkflowRunListCommand {
  type: 'team.workflow.run.list'
  teamId?: string
  workflowId?: string
}

/** 读取单个运行详情。 */
export interface TeamWorkflowRunDetailCommand {
  type: 'team.workflow.run.detail'
  teamId?: string
  runId: string
}

// ── Workflow Schedule 常量与命令（PA-24 #153） ───────────────────────────

/** Workflow Schedule 的错过策略。 */
export const TEAM_WORKFLOW_MISSED_POLICIES = ['skip', 'run-once'] as const
export type WorkflowMissedPolicy = (typeof TEAM_WORKFLOW_MISSED_POLICIES)[number]

/** Workflow Schedule 投影。 */
export interface WorkflowScheduleSummary {
  id: string
  workflowId: string
  cron: string
  timezone: string
  missedPolicy: WorkflowMissedPolicy
  enabled: boolean
  lastFiredAt: string | null
  lastTrigger: string | null
  missedCount: number
  missedUntil: string | null
  createdAt: string
  updatedAt: string
}

/** 设置（创建或更新）工作流定时配置。 */
export interface TeamWorkflowScheduleSetCommand {
  type: 'team.workflow.schedule.set'
  teamId?: string
  workflowId: string
  cron: string
  timezone?: string
  missedPolicy?: WorkflowMissedPolicy
}

/** 删除工作流定时配置。 */
export interface TeamWorkflowScheduleRemoveCommand {
  type: 'team.workflow.schedule.remove'
  teamId?: string
  workflowId: string
}

/** 启停工作流定时配置。 */
export interface TeamWorkflowScheduleSetStateCommand {
  type: 'team.workflow.schedule.setState'
  teamId?: string
  workflowId: string
  enabled: boolean
}

/** 读取工作流定时配置。 */
export interface TeamWorkflowScheduleDetailCommand {
  type: 'team.workflow.schedule.detail'
  teamId?: string
  workflowId: string
}

/** 内部命令：定时触发的 Run（由 scheduler 调用，不暴露给 Renderer）。 */
export interface TeamWorkflowRunScheduledCommand {
  type: 'team.workflow.run.scheduled'
  workflowId: string
  runId: string
  trigger: 'schedule'
}

// ── Workflow Trigger 常量与命令（PA-25 #154） ─────────────────────────────

/** 事件触发四源。 */
export const TEAM_WORKFLOW_TRIGGER_SOURCES = [
  'channel_mention',
  'run_completion',
  'external_message',
  'file_change',
] as const
export type WorkflowTriggerSource = (typeof TEAM_WORKFLOW_TRIGGER_SOURCES)[number]

/** 触发链深度上限默认值。 */
export const TEAM_WORKFLOW_TRIGGER_DEFAULT_MAX_DEPTH = 5

/** Workflow Trigger 规则投影。 */
export interface WorkflowTriggerSummary {
  id: string
  workflowId: string
  source: WorkflowTriggerSource
  channelPattern: string | null
  externalSource: string | null
  pathPattern: string | null
  maxDepth: number
  enabled: boolean
  createdAt: string
  updatedAt: string
}

/** 设置（创建或更新）工作流事件触发规则。 */
export interface TeamWorkflowTriggerSetCommand {
  type: 'team.workflow.trigger.set'
  teamId?: string
  workflowId: string
  source: WorkflowTriggerSource
  channelPattern?: string
  externalSource?: string
  pathPattern?: string
  maxDepth?: number
}

/** 删除工作流事件触发规则。 */
export interface TeamWorkflowTriggerRemoveCommand {
  type: 'team.workflow.trigger.remove'
  teamId?: string
  workflowId: string
  source: WorkflowTriggerSource
}

/** 启停工作流事件触发规则。 */
export interface TeamWorkflowTriggerSetStateCommand {
  type: 'team.workflow.trigger.setState'
  teamId?: string
  workflowId: string
  source: WorkflowTriggerSource
  enabled: boolean
}

/** 列出工作流的所有事件触发规则。 */
export interface TeamWorkflowTriggerListCommand {
  type: 'team.workflow.trigger.list'
  teamId?: string
  workflowId: string
}

/** 内部命令：事件触发的 Run（由 dispatcher 调用，不暴露给 Renderer）。 */
export interface TeamWorkflowRunTriggeredCommand {
  type: 'team.workflow.run.triggered'
  workflowId: string
  runId: string
  trigger: 'event'
  triggerSource: WorkflowTriggerSource
  triggerKey: string
}

// ── Workflow Webhook（#169） ──────────────────────────────────────────────

/**
 * Webhook 路由的只读投影。secret 只在创建 / 轮换的响应里出现一次，
 * 之后任何命令都不再返回它。
 */
export interface WorkflowWebhookSummary {
  routeId: string
  workflowId: string
  /** 完整投递地址；宿主还没拿到监听端口时为 null。 */
  url: string | null
  createdAt: string
  updatedAt: string
}

/** 创建 / 轮换 secret 的结果：secret 是一次性展示。 */
export interface WorkflowWebhookSecretResult {
  webhook: WorkflowWebhookSummary
  secret: string
}

/** 读取工作流的 webhook 路由。 */
export interface TeamWorkflowWebhookDetailCommand {
  type: 'team.workflow.webhook.detail'
  teamId?: string
  workflowId: string
}

/** 为工作流生成 webhook 路由与一次性 secret。 */
export interface TeamWorkflowWebhookCreateCommand {
  type: 'team.workflow.webhook.create'
  teamId?: string
  workflowId: string
}

/** 轮换 webhook secret（旧 secret 立即失效）。 */
export interface TeamWorkflowWebhookRotateCommand {
  type: 'team.workflow.webhook.rotate'
  teamId?: string
  workflowId: string
}

/** 撤销 webhook 路由（写墓碑，旧 URL 永久 404）。 */
export interface TeamWorkflowWebhookRemoveCommand {
  type: 'team.workflow.webhook.remove'
  teamId?: string
  workflowId: string
}

/** 内部命令：webhook 投递触发的 Run 执行（Run 与 receipt 已同事务落库）。 */
export interface TeamWorkflowRunWebhookCommand {
  type: 'team.workflow.run.webhook'
  workflowId: string
  runId: string
}

/** 后续域命令在此追加；门面是唯一分发入口。 */

/** DM 消息批量落库（PA-09）。按 (sessionId, messageId) upsert：流式收尾重复写只落一份。 */
export interface TeamDmAppendMessagesCommand {
  type: 'team.dm.appendMessages'
  teamId?: string
  /** DM 会话 id（teammateId 派生的稳定 UUID），即 conversations.id。 */
  sessionId: string
  teammateId: string
  messages: Message[]
}

export interface TeamDmAppendResult {
  sessionId: string
  count: number
}

/** 分页读取 DM 历史（PA-09）。缺省取最新一页；beforeSeq 为上一页的 oldestSeq。 */
export interface TeamDmLoadMessagesCommand {
  type: 'team.dm.loadMessages'
  teamId?: string
  sessionId: string
  beforeSeq?: number
  limit?: number
}

/**
 * 标记队友 DM 已读（#161）：把该队友名下所有会话的读位推进到最新一条消息。
 * 未读由主进程读位推导，Renderer 只触发、不持有计数。
 */
export interface TeamDmMarkReadCommand {
  type: 'team.dm.markRead'
  teamId?: string
  teammateId: string
}

/** 标记队友 DM 未读（#161）：把最近一条 assistant 消息之前的读位回退一格。 */
export interface TeamDmMarkUnreadCommand {
  type: 'team.dm.markUnread'
  teamId?: string
  teammateId: string
}

// ── Mailbox 命令（PA-10 #139） ────────────────────────────────────────────

/** Mailbox 消息附件：文件引用字符串（路径或 URI），不携带二进制。 */
export interface MailboxAttachment {
  type: string
  ref: string
}

/** Mailbox 消息投影。 */
export interface MailboxMessageSummary {
  id: string
  teamId: string
  fromTeammateId: string
  toTeammateId: string
  body: string
  attachments: MailboxAttachment[]
  expectsReply: boolean
  replyToMessageId: string | null
  copiedToRouter: boolean
  relayDepth: number
  readAt: string | null
  createdAt: string
}

/** 投递 Mailbox 消息（PA-10）：队友之间直接投递，Router 收到抄送。 */
export interface TeamMailboxSendCommand {
  type: 'team.mailbox.send'
  teamId?: string
  fromTeammateId: string
  toTeammateId: string
  body: string
  attachments?: MailboxAttachment[]
  /** true（缺省）= 请求回复；false = 仅更新。 */
  expectsReply?: boolean
  /** 回复的消息 id；首条消息为 null。 */
  replyToMessageId?: string | null
  /**
   * 显式消息 id（工具面幂等键 / 自动回流确定性 id）。同 team 内重放只落一行，
   * 返回既有消息。缺省随机 UUID。
   */
  messageId?: string
  /**
   * 写入后是否把消息作为投递事件推给收件人 DM（#160 自动回流用）。
   * 工具面的 send_message 不经过这条命令，默认 false。
   */
  notifyRecipient?: boolean
}

/**
 * 团队工具面投递事件（#160）：主进程把一条 Mailbox 投递推给收件人的 DM 会话，
 * Renderer 据此唤醒对应会话并把消息作为「队友交接」投递送进 turn 管线。
 *
 * 事件只带寻址与展示所需的最小字段；Mailbox 行本身仍是唯一真相源。
 */
export interface TeamDeliveryEvent {
  messageId: string
  teamId: string
  fromTeammateId: string
  /** 发件人展示名（主进程按队友行补好，渲染层不必再查投影）。 */
  fromTeammateName: string
  toTeammateId: string
  /** 收件人的 DM 会话 id（与渲染层同一套派生规则，主进程算好后下发）。 */
  sessionId: string
  body: string
  expectsReply: boolean
  replyToMessageId: string | null
  relayDepth: number
  createdAt: string
  /** 交接附件（主进程已补好展示所需的 name/size/mimeType）。 */
  attachments?: import('@/types').HandoffAttachment[]
}

/** 投递结果。 */
export interface TeamMailboxSendResult {
  message: MailboxMessageSummary
  /** 如果接力因轮次上限被阻断，给出原因。 */  
  relayBlocked: boolean
}

/** 分页读取队友收件箱（PA-10）：按 createdAt 降序分页。 */
export interface TeamMailboxLoadCommand {
  type: 'team.mailbox.load'
  teamId?: string
  teammateId: string
  /** 缺省取最新一页；beforeSeq 为上一页的 oldestSeq。 */
  beforeSeq?: number
  limit?: number
}

/** Mailbox 消息页。 */
export interface TeamMailboxMessagePage {
  messages: MailboxMessageSummary[]
  hasMore: boolean
  oldestSeq: number | null
}

/** 标记消息已读（PA-10）。 */
export interface TeamMailboxMarkReadCommand {
  type: 'team.mailbox.markRead'
  teamId?: string
  teammateId: string
  messageIds: string[]
}

/** 消息页：messages 按 seq 升序（旧→新）；oldestSeq 是下一页锚点。 */
export interface TeamDmMessagePage {
  messages: Message[]
  hasMore: boolean
  oldestSeq: number | null
}

// ── 助手记忆（#167）：按 teammate 作用域的两层制 ─────────────────────────
//
// essential：会话启动时序列化进 system prompt 的固定区块，硬预算 8 KiB；
// searchable：只落库，模型按需用 search_memories 检索。
// origin=manual 是用户手写，userControlled=true 是用户亲手改过 inclusion ——
// 这两种记忆后台 review 一律不覆盖（保护规则在 electron/team/agentMemories.ts）。

/** essential 注入的硬预算（UTF-8 字节）。超预算报可读错误，不静默截断。 */
export const AGENT_MEMORY_ESSENTIAL_BUDGET_BYTES = 8 * 1024

/** 单条记忆正文上限（字符）。 */
export const AGENT_MEMORY_MAX_TEXT_LENGTH = 4_000

/** search_memories 的缺省条数与上限（有界分页）。 */
export const AGENT_MEMORY_SEARCH_DEFAULT_LIMIT = 10
export const AGENT_MEMORY_SEARCH_MAX_LIMIT = 50

export type AgentMemoryOrigin = 'manual' | 'automatic'
export type AgentMemoryInclusion = 'essential' | 'searchable'
/** 写 inclusion 的主体：用户（UI）与模型（工具）。用户改过的不会被 review 覆盖。 */
export type AgentMemoryActor = 'user' | 'agent'

/** 把外部输入收窄成 inclusion；未知值返回 null，由调用方决定缺省或报错。 */
export function parseAgentMemoryInclusion(value: unknown): AgentMemoryInclusion | null {
  return value === 'essential' || value === 'searchable' ? value : null
}

export interface AgentMemorySummary {
  id: string
  teamId: string
  teammateId: string
  text: string
  origin: AgentMemoryOrigin
  sourceTurnId: string | null
  inclusion: AgentMemoryInclusion
  userControlled: boolean
  /** 正文版本：写正文时 +1，作为乐观并发校验。 */
  revision: number
  /** 选择版本：改 inclusion 时 +1，作为选择并发校验。 */
  selectionRevision: number
  createdAt: string
  updatedAt: string
}

export interface AgentMemoryUsage {
  essentialCount: number
  essentialBytes: number
  budgetBytes: number
  /** essential 已超出硬预算：会话启动会报可读错误，界面提示如何清理。 */
  overflow: boolean
  searchableCount: number
}

export interface AgentMemoryListResult {
  essential: AgentMemorySummary[]
  searchable: AgentMemorySummary[]
  usage: AgentMemoryUsage
}

export interface AgentMemorySearchResult {
  memories: AgentMemorySummary[]
  total: number
  hasMore: boolean
}

/** review 卡片上的一条可勾选变更（id 稳定，提交时按 id 选）。 */
export interface AgentMemoryReviewOperation {
  id: string
  type: 'add' | 'update' | 'forget'
  text?: string
  memoryId?: string
  inclusion?: AgentMemoryInclusion
}

/**
 * 后台 review 的审阅事件：先给卡片，用户确认后才落库。
 * 卡片 schema 由渲染端按 i18n 现场构建（主进程不持有界面文案）。
 */
export interface AgentMemoryReviewEvent {
  reviewId: string
  teamId: string
  teammateId: string
  operations: AgentMemoryReviewOperation[]
}

export interface AgentMemoryReviewApplyResult {
  applied: number
  skipped: number
}

export interface TeamMemoryListCommand {
  type: 'team.memory.list'
  teamId?: string
  teammateId: string
}

export interface TeamMemoryRememberCommand {
  type: 'team.memory.remember'
  teamId?: string
  teammateId: string
  text: string
  inclusion?: AgentMemoryInclusion
}

export interface TeamMemoryUpdateCommand {
  type: 'team.memory.update'
  teamId?: string
  teammateId: string
  memoryId: string
  text: string
  expectedRevision: number
}

export interface TeamMemoryForgetCommand {
  type: 'team.memory.forget'
  teamId?: string
  teammateId: string
  memoryId: string
  expectedRevision?: number
}

export interface TeamMemorySetInclusionCommand {
  type: 'team.memory.setInclusion'
  teamId?: string
  teammateId: string
  memoryId: string
  inclusion: AgentMemoryInclusion
  expectedSelectionRevision?: number
}

export interface TeamMemoryApplyReviewCommand {
  type: 'team.memory.applyReview'
  teamId?: string
  teammateId: string
  reviewId: string
  /** 勾选的 operation id；空数组等于取消。 */
  selected: string[]
}

export interface TeamMemoryDiscardReviewCommand {
  type: 'team.memory.discardReview'
  teamId?: string
  teammateId: string
  reviewId: string
}

/** 清空队友 DM：丢弃在途 review，并把 review 游标推到最新。 */
export interface TeamMemoryChatClearedCommand {
  type: 'team.memory.chatCleared'
  teamId?: string
  teammateId: string
}

/**
 * 本地脚本开关（#168）。主进程写完开关后负责起停 loopback HTTP 服务：
 * 至少一个队友开启时启动，最后一个关闭时停止并删除凭据文件。
 */
export interface TeamAutomationSetCommand {
  type: 'team.automation.set'
  teamId?: string
  teammateId: string
  enabled: boolean
  /** 每小时调用上限；缺省保留既有值（首次落 30）。 */
  runsPerHour?: number
}

// ── 迁移与模板分享（#172）───────────────────────────────────────────────

/** 导出迁移文件（整队 / 按队友选择）。文件路径由渲染层经对话框选定后传入。 */
export interface TeamTransferExportCommand {
  type: 'team.transfer.export'
  /** 要导出的队友 id 列表（至少一个）。 */
  teammateIds: string[]
  /** 目标文件路径（.json）。 */
  targetPath: string
}

/** 读取迁移文件并生成预览（不写库）。 */
export interface TeamTransferPreviewCommand {
  type: 'team.transfer.preview'
  /** 迁移文件路径。 */
  path: string
}

/** 应用迁移文件：按预览勾选的 agent keys 导入，可选带设置（分组）。 */
export interface TeamTransferApplyCommand {
  type: 'team.transfer.apply'
  path: string
  keys: string[]
  includeSettings: boolean
}

/** 导出单个队友为模板文件。 */
export interface TeamTemplateExportCommand {
  type: 'team.template.export'
  teammateId: string
  targetPath: string
}

/** 读取模板文件并生成预览。 */
export interface TeamTemplatePreviewCommand {
  type: 'team.template.preview'
  path: string
}

/** 从模板文件导入新队友。 */
export interface TeamTemplateApplyCommand {
  type: 'team.template.apply'
  path: string
}

/** 迁移导出结果：文件路径 + 导出期 warning。 */
export interface TeamTransferFileResult {
  path: string
  warnings: TeamTransferWarning[]
}

/** 清单式警告：i18n 键 + 参数，逐条渲染（不合并成一句）。 */
export interface TeamTransferWarning {
  key: string
  params: Record<string, string | number>
}

/** 迁移导入预览（勾选前）。 */
export interface TeamTransferPreview {
  appVersion: string
  exportedAt: string | null
  agents: Array<{
    key: string
    name: string
    title: string
    skillCount: number
    memoryCount: number
    directoryCount: number
    permissionClamped: boolean
    automationDisabled: boolean
    nameExists: boolean
  }>
  channels: Array<{ key: string; name: string; members: string[] }>
  hasSettings: boolean
  warnings: TeamTransferWarning[]
}

/** 迁移导入结果：逐项报告。 */
export interface TeamTransferApplyResult {
  imported: TeammateSummary[]
  skipped: Array<{ key: string; name: string; reasonKey: string; params: Record<string, string | number> }>
  warnings: TeamTransferWarning[]
}

/** 模板预览。 */
export interface TeamTemplatePreview {
  appVersion: string
  exportedAt: string | null
  name: string
  title: string
  skillCount: number
}

/** 模板导入结果。 */
export interface TeamTemplateApplyResult {
  teammate: TeammateSummary
  warnings: TeamTransferWarning[]
}

export type TeamCommand =
  | TeamStateCommand
  | TeamHealthCommand
  | TeamTeammateCreateCommand
  | TeamTeammateUpdateCommand
  | TeamTeammateArchiveCommand
  | TeamTeammateArchivePreviewCommand
  | TeamTeammateImportCommand
  | TeamLayoutCreateGroupCommand
  | TeamLayoutRenameGroupCommand
  | TeamLayoutDeleteGroupCommand
  | TeamLayoutMoveGroupCommand
  | TeamLayoutMoveMemberCommand
  | TeamDmAppendMessagesCommand
  | TeamDmLoadMessagesCommand
  | TeamDmMarkReadCommand
  | TeamDmMarkUnreadCommand
  | TeamMailboxSendCommand
  | TeamMailboxLoadCommand
  | TeamMailboxMarkReadCommand
  | TeamChannelCreateCommand
  | TeamChannelArchiveCommand
  | TeamChannelUpdateCommand
  | TeamChannelUnarchiveCommand
  | TeamChannelAddMemberCommand
  | TeamChannelRemoveMemberCommand
  | TeamChannelSendMessageCommand
  | TeamChannelLoadMessagesCommand
  | TeamChannelMarkReadCommand
  | TeamChannelListCommand
  | TeamChannelDetailCommand
  | TeamChannelSidebarProjectionCommand
  | TeamChannelAssignTaskCommand
  | TeamChannelListTasksCommand
  | TeamChannelUpdateTaskStatusCommand
  | TeamChannelRespondCommand
  | TeamChannelTaskCommand
  | TeamChannelListApprovalsCommand
  | TeamChannelApprovalRespondCommand
  | TeamWorkflowCreateCommand
  | TeamWorkflowUpdateCommand
  | TeamWorkflowSetStateCommand
  | TeamWorkflowListCommand
  | TeamWorkflowDetailCommand
  | TeamWorkflowDeleteCommand
  | TeamWorkflowRunStartCommand
  | TeamWorkflowGithubStartCommand
  | TeamWorkflowGithubStatusCommand
  | TeamWorkflowGithubDisconnectCommand
  | TeamWorkflowGithubLatestEventCommand
  | TeamWorkflowRunStopCommand
  | TeamWorkflowRunRetryCommand
  | TeamWorkflowRunApproveCommand
  | TeamWorkflowRunListCommand
  | TeamWorkflowRunDetailCommand
  | TeamWorkflowScheduleSetCommand
  | TeamWorkflowScheduleRemoveCommand
  | TeamWorkflowScheduleSetStateCommand
  | TeamWorkflowScheduleDetailCommand
  | TeamWorkflowTriggerSetCommand
  | TeamWorkflowTriggerRemoveCommand
  | TeamWorkflowTriggerSetStateCommand
  | TeamWorkflowTriggerListCommand
  | TeamWorkflowRunScheduledCommand
  | TeamWorkflowRunTriggeredCommand
  | TeamWorkflowRunWebhookCommand
  // ── Workflow Webhook（#169） ──
  | TeamWorkflowWebhookDetailCommand
  | TeamWorkflowWebhookCreateCommand
  | TeamWorkflowWebhookRotateCommand
  | TeamWorkflowWebhookRemoveCommand
  // ── 助手记忆（#167） ──
  | TeamMemoryListCommand
  | TeamMemoryRememberCommand
  | TeamMemoryUpdateCommand
  | TeamMemoryForgetCommand
  | TeamMemorySetInclusionCommand
  | TeamMemoryApplyReviewCommand
  | TeamMemoryDiscardReviewCommand
  | TeamMemoryChatClearedCommand
  // ── 本地脚本 API（#168） ──
  | TeamAutomationSetCommand
  // ── 迁移与模板分享（#172） ──
  | TeamTransferExportCommand
  | TeamTransferPreviewCommand
  | TeamTransferApplyCommand
  | TeamTemplateExportCommand
  | TeamTemplatePreviewCommand
  | TeamTemplateApplyCommand

export type TeamCommandValue =
  | TeamState
  | TeamHealthReport
  | TeammateSummary
  | TeammateArchivePreview
  | TeamSidebarLayout
  | TeamDmAppendResult
  | TeamDmMessagePage
  | TeamMailboxSendResult
  | TeamMailboxMessagePage
  | { marked: number }
  | ChannelSummary
  | ChannelSummary[]
  | ChannelMemberSummary
  | ChannelMessageSummary
  | ChannelMessagePage
  | ChannelMarkReadResult
  | ChannelReadState
  | ChannelSidebarItem[]
  | ChannelTaskSummary
  | ChannelTaskSummary[]
  | ChannelDispatchResult
  | ChannelApprovalSummary
  | ChannelApprovalSummary[]
  | WorkflowSummary
  | WorkflowSummary[]
  | { deleted: boolean }
  | WorkflowRunSummary
  | WorkflowRunSummary[]
  | WorkflowScheduleSummary
  | WorkflowTriggerSummary
  | WorkflowTriggerSummary[]
  | WorkflowWebhookSummary
  | WorkflowWebhookSecretResult
  | { revoked: boolean }
  | AgentMemorySummary
  | AgentMemoryListResult
  | AgentMemorySearchResult
  | AgentMemoryReviewApplyResult
  | { deleted: boolean }
  | { discarded: boolean }
  | AutomationAgentState
  | WorkflowGithubState
  // ── 迁移与模板分享（#172） ──
  | TeamTransferFileResult
  | TeamTransferPreview
  | TeamTransferApplyResult
  | TeamTemplatePreview
  | TeamTemplateApplyResult
  | string

/**
 * 命令结果信封：IPC 不靠抛异常传递稳定错误码，Renderer 可直接读 `error.code`。
 * 与 Factory 的 `{ ok:false, error }` 返回形态一致。
 */
export type TeamResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: TeamErrorPayload }

export type { TeamErrorPayload } from '@electron/team/errors'
export const teamNamespace = defineNamespace({
  channels: {
    state: {
      req: [] as unknown as [teamId?: string],
      res: null as unknown as TeamResult<TeamState>,
    },
    health: {
      req: [] as unknown as [],
      res: null as unknown as TeamResult<TeamHealthReport>,
    },
    command: {
      req: [] as unknown as [command: TeamCommand],
      res: null as unknown as TeamResult<TeamCommandValue>,
    },
    commandAsync: {
      req: [] as unknown as [command: TeamCommand],
      res: null as unknown as TeamResult<TeamCommandValue>,
    },
  },
  events: {
    onProjection: {
      channel: 'projection',
      args: [] as unknown as [event: TeamProjectionEvent],
    },
    /**
     * 队友投递（#160）：主进程写完 Mailbox 行后推给 Renderer，
     * 由 teamDm 把消息送进收件人 DM 的 turn 管线（投递即唤醒）。
     */
    onDelivery: {
      channel: 'delivery',
      args: [] as unknown as [event: TeamDeliveryEvent],
    },
    /** 频道任务投影变化（#164）：主进程调度推进后推送。 */
    onChannelTask: {
      channel: 'channelTask',
      args: [] as unknown as [event: ChannelTaskEvent],
    },
    /** 频道内审批投影变化（#164）。 */
    onChannelApproval: {
      channel: 'channelApproval',
      args: [] as unknown as [event: ChannelApprovalEvent],
    },
    /**
     * 后台记忆 review（#167）：主进程整理出候选变更后推送，
     * 渲染端渲染成 GenUI 审阅卡；用户确认前不写库。
     */
    onMemoryReview: {
      channel: 'memoryReview',
      args: [] as unknown as [event: AgentMemoryReviewEvent],
    },
  },
})

/**
 * 独立助手窗口命令独立成命名空间：它是 fire-and-forget 的窗口动作，
 * 不进团队命令门面（team.command 的 handler 表只承载 invoke 命令）。
 */
export const teamWindowNamespace = defineNamespace({
  channels: {
    /** 在独立小窗口中打开某个助手的对话（openbot chat window）。 */
    openAgentWindow: {
      kind: 'send',
      req: [] as unknown as [teammateId: string, title: string],
    },
  },
  events: {},
})

export type TeamRendererApi = DeriveRendererApi<typeof teamNamespace.channels>
export type TeamEventApi = DeriveEventApi<typeof teamNamespace.events>
export type TeamWindowApi = DeriveRendererApi<typeof teamWindowNamespace.channels>
