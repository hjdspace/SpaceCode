/**
 * 团队域稳定错误码（PA-03 #132）。
 *
 * 命令校验与门面抛 `TeamDomainError`，IPC 层压成 `TeamErrorPayload` 返回；
 * Renderer 只做本地化，不解析英文异常或堆栈。i18n 键统一为 `team.errors.<code>`。
 */

export type TeamErrorCategory = 'missing' | 'refused' | 'conflict' | 'unavailable'

export type TeamErrorCode =
  // missing：teamId 合法但库里没有
  | 'teamNotFound'
  // missing：teammateId 合法但库里没有
  | 'teammateNotFound'
  // refused：teamId 形态非法 / 命令形态非法 / 未注册的命令类型
  | 'invalidTeamId'
  | 'invalidCommand'
  | 'unknownCommand'
  // refused：Teammate 字段校验
  | 'invalidTeammateId'
  | 'invalidTeammateName'
  | 'invalidTeammateTitle'
  | 'invalidTeammateProvider'
  | 'invalidTeammateModel'
  | 'invalidTeammateInput'
  | 'invalidDirectoryBinding'
  | 'invalidAvatar'
  // refused：模板导入
  | 'invalidTeammateTemplate'
  // refused：Mailbox 投递校验（PA-10 #139）
  | 'invalidMailboxMessage'
  | 'invalidMailboxBody'
  | 'invalidMailboxAttachment'
  | 'mailboxRelayLimitReached'
  // refused：Channel 领域校验（PA-17 #146）
  | 'invalidChannelId'
  | 'invalidChannelName'
  | 'invalidChannelMessage'
  | 'invalidChannelMember'
  | 'invalidChannelInput'
  | 'channelNotFound'
  // refused：频道编排限额（#164）：每根请求的自动指派次数用尽
  | 'channelAssignmentLimit'
  // refused：spec 预留的领域状态错误（PA-04 起由队友/频道/工作流命令产生）
  | 'teammateArchived'
  | 'channelArchived'
  | 'notChannelMember'
  | 'runNotStoppable'
  | 'approvalPending'
  | 'softLimitReached'
  // missing：布局命令里的 groupId 合法但库里没有（PA-06）
  | 'groupNotFound'
  // refused：分组名校验（空 / 超长 / 重名）与布局结构校验（环等）（PA-06）
  | 'invalidGroupName'
  | 'invalidLayout'
  // refused：分组嵌套超过层数上限（PA-06）
  | 'groupDepthExceeded'
  // conflict：工作流运行中拒绝编辑或重复启动
  | 'workflowRunning'
  // refused：工作流校验（PA-21 #150）
  | 'invalidWorkflowId'
  | 'invalidWorkflowName'
  | 'invalidWorkflowStep'
  | 'invalidWorkflowState'
  | 'workflowNotFound'
  | 'workflowStepLimitReached'
  // missing: workflow run 未找到（PA-22 #151）
  | 'workflowRunNotFound'
  // refused: workflow run 校验（PA-22 #151）
  | 'invalidWorkflowRunId'
  | 'invalidWorkflowRunState'
  | 'workflowRunNotRetryable'
  | 'invalidApprovalResponse'
  // refused: workflow schedule 校验（PA-24 #153）
  | 'invalidWorkflowSchedule'
  | 'workflowScheduleNotFound'
  // refused: workflow trigger 校验（PA-25 #154）
  | 'invalidWorkflowTrigger'
  | 'workflowTriggerNotFound'
  | 'workflowTriggerDepthExceeded'
  // missing: workflow webhook 路由不存在（#169）
  | 'workflowWebhookNotFound'
  // conflict: 该 workflow 已有 webhook 路由
  | 'workflowWebhookExists'
  // refused: 全库 64 条上限 / routeId 已撤销
  | 'webhookRouteLimitReached'
  | 'webhookRouteRevoked'
  // refused：助手记忆校验（#167）
  | 'invalidAgentMemory'
  // missing：记忆 / 待审阅 review 不存在
  | 'memoryNotFound'
  | 'memoryReviewNotFound'
  // conflict：正文或 inclusion 的乐观并发校验失败
  | 'memoryRevisionConflict'
  // unavailable：数据库连接或健康检查不可用
  | 'databaseUnavailable'
  // unavailable：迁移失败（旧数据导入拒绝启动）
  | 'migrationFailed'
  // unavailable：非桌面运行时等没有团队存储的环境
  | 'unavailable'
  // refused：迁移/模板文件格式校验（#172）
  | 'invalidTransferFile'
  | 'invalidTransferInput'
  | 'transferNewerVersion'
  | 'invalidTemplateFile'
  | 'templateApplyFailed'
  | 'transferContainsSecret'

export type TeamErrorParams = Record<string, string | number>

const ERROR_CATEGORIES: Record<TeamErrorCode, TeamErrorCategory> = {
  teamNotFound: 'missing',
  teammateNotFound: 'missing',
  invalidTeamId: 'refused',
  invalidCommand: 'refused',
  unknownCommand: 'refused',
  invalidTeammateId: 'refused',
  invalidTeammateName: 'refused',
  invalidTeammateTitle: 'refused',
  invalidTeammateProvider: 'refused',
  invalidTeammateModel: 'refused',
  invalidTeammateInput: 'refused',
  invalidDirectoryBinding: 'refused',
  invalidAvatar: 'refused',
  invalidTeammateTemplate: 'refused',
  invalidMailboxMessage: 'refused',
  invalidMailboxBody: 'refused',
  invalidMailboxAttachment: 'refused',
  mailboxRelayLimitReached: 'refused',
  invalidChannelId: 'refused',
  invalidChannelName: 'refused',
  invalidChannelMessage: 'refused',
  invalidChannelMember: 'refused',
  invalidChannelInput: 'refused',
  channelNotFound: 'missing',
  channelAssignmentLimit: 'refused',
  teammateArchived: 'refused',
  channelArchived: 'refused',
  notChannelMember: 'refused',
  runNotStoppable: 'refused',
  approvalPending: 'refused',
  softLimitReached: 'refused',
  groupNotFound: 'missing',
  invalidGroupName: 'refused',
  invalidLayout: 'refused',
  groupDepthExceeded: 'refused',
  workflowRunning: 'conflict',
  invalidWorkflowId: 'refused',
  invalidWorkflowName: 'refused',
  invalidWorkflowStep: 'refused',
  invalidWorkflowState: 'refused',
  workflowNotFound: 'missing',
  workflowStepLimitReached: 'refused',
  workflowRunNotFound: 'missing',
  invalidWorkflowRunId: 'refused',
  invalidWorkflowRunState: 'refused',
  workflowRunNotRetryable: 'refused',
  invalidApprovalResponse: 'refused',
  invalidWorkflowSchedule: 'refused',
  workflowScheduleNotFound: 'missing',
  invalidWorkflowTrigger: 'refused',
  workflowTriggerNotFound: 'missing',
  workflowTriggerDepthExceeded: 'refused',
  workflowWebhookNotFound: 'missing',
  workflowWebhookExists: 'conflict',
  webhookRouteLimitReached: 'refused',
  webhookRouteRevoked: 'refused',
  invalidAgentMemory: 'refused',
  memoryNotFound: 'missing',
  memoryReviewNotFound: 'missing',
  memoryRevisionConflict: 'conflict',
  databaseUnavailable: 'unavailable',
  migrationFailed: 'unavailable',
  unavailable: 'unavailable',
  invalidTransferFile: 'refused',
  invalidTransferInput: 'refused',
  transferNewerVersion: 'refused',
  invalidTemplateFile: 'refused',
  templateApplyFailed: 'unavailable',
  transferContainsSecret: 'refused',
}

export const TEAM_ERROR_CODES = Object.keys(ERROR_CATEGORIES) as TeamErrorCode[]

const KNOWN_CODES = new Set<string>(TEAM_ERROR_CODES)

function isKnownTeamErrorCode(code: string): code is TeamErrorCode {
  return KNOWN_CODES.has(code)
}

/** 未知 code 的通用文案键；不得把 stack 或英文异常直接显示给用户。 */
export const TEAM_UNKNOWN_ERROR_I18N_KEY = 'team.errors.unknown'

export function teamErrorCategory(code: TeamErrorCode): TeamErrorCategory {
  return ERROR_CATEGORIES[code] ?? 'unavailable'
}

export function teamErrorI18nKey(code: string): string {
  return KNOWN_CODES.has(code) ? `team.errors.${code}` : TEAM_UNKNOWN_ERROR_I18N_KEY
}

/** 领域错误只带 code 与安全参数；message 仅供日志，不含用户原文。 */
export class TeamDomainError extends Error {
  readonly category: TeamErrorCategory
  readonly i18nKey: string

  constructor(
    readonly code: TeamErrorCode,
    readonly params: TeamErrorParams = {},
  ) {
    super(`Team domain error: ${code}`)
    this.name = 'TeamDomainError'
    this.category = teamErrorCategory(code)
    this.i18nKey = teamErrorI18nKey(code)
  }
}

export function teamError(
  code: TeamErrorCode,
  params: TeamErrorParams = {},
): TeamDomainError {
  return new TeamDomainError(code, params)
}

export function isTeamDomainError(err: unknown): err is TeamDomainError {
  return err instanceof TeamDomainError
}

/** 未知 code 的兜底 code；payload 不携带原始异常信息。 */
export const TEAM_UNKNOWN_ERROR_CODE = 'unknown'

/**
 * 稳定错误码的一等 DTO：命令返回值里原样带给 Renderer。
 * 未知 code 时 known=false、i18nKey 回退通用文案。
 */
export interface TeamErrorPayload {
  code: string
  category: TeamErrorCategory | 'unknown'
  i18nKey: string
  params: TeamErrorParams
  known: boolean
}

function readStableCode(err: unknown): string | null {
  if (isTeamDomainError(err)) return err.code
  const code = (err as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && code !== '' ? code : null
}

/** 把任意错误压成稳定 payload：已知 code 用其 i18n 键，未知/缺失一律回退通用文案。 */
export function serializeTeamError(err: unknown): TeamErrorPayload {
  if (isTeamDomainError(err)) {
    return {
      code: err.code,
      category: err.category,
      i18nKey: err.i18nKey,
      params: err.params,
      known: true,
    }
  }

  const code = readStableCode(err)
  if (code !== null && isKnownTeamErrorCode(code)) {
    return {
      code,
      category: teamErrorCategory(code),
      i18nKey: teamErrorI18nKey(code),
      params: {},
      known: true,
    }
  }

  return {
    code: code ?? TEAM_UNKNOWN_ERROR_CODE,
    category: 'unknown',
    i18nKey: TEAM_UNKNOWN_ERROR_I18N_KEY,
    params: {},
    known: false,
  }
}
