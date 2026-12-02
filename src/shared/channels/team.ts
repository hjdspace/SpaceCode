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
import type { TeamErrorPayload } from '@electron/team/errors'

export const TEAM_PREFIX = 'team:'

/** teamId 的最大长度；超出视为越界参数。 */
export const TEAM_ID_MAX_LENGTH = 128

/** 团队行投影（PA-04 起由持久实体填充）。 */
export interface TeamSummary {
  id: string
  name: string
  createdAt: string
  updatedAt: string
}

/** 团队状态投影。seq 是领域事件水位，Renderer 断档时据此重新拉取。 */
export interface TeamState {
  seq: number
  asOf: number
  teams: TeamSummary[]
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

/** 后续域命令在此追加；门面是唯一分发入口。 */
export type TeamCommand = TeamStateCommand | TeamHealthCommand

export type TeamCommandValue = TeamState | TeamHealthReport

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
  },
  events: {
    onProjection: {
      channel: 'projection',
      args: [] as unknown as [event: TeamProjectionEvent],
    },
  },
})

export type TeamRendererApi = DeriveRendererApi<typeof teamNamespace.channels>
export type TeamEventApi = DeriveEventApi<typeof teamNamespace.events>
