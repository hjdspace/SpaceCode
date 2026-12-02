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
import type { TeamDatabase } from './database'
import {
  teamError,
  TeamDomainError,
  type TeamErrorCode,
} from './errors'
import {
  TEAM_ID_MAX_LENGTH,
  type TeamCommandValue,
  type TeamHealthReport,
  type TeamProjectionEvent,
  type TeamProjectionReason,
  type TeamState,
  type TeamSummary,
} from '@/shared/channels/team'

export interface CreateTeamServiceOptions {
  db: TeamDatabase
  now?: () => Date
}

export type TeamProjectionListener = (event: TeamProjectionEvent) => void

export interface TeamService {
  /** 读取团队状态投影；提供 teamId 时只返回该团队，不存在则 teamNotFound。 */
  state(teamId?: string): TeamState
  /** 数据库健康报告；底层不可用时抛 databaseUnavailable。 */
  health(): TeamHealthReport
  /** 统一命令入口；未知命令返回 unknownCommand，形态非法返回 invalidCommand。 */
  execute(command: unknown): TeamCommandValue
  /** 订阅投影变化；订阅时立即收到当前快照，返回退订函数。 */
  subscribe(listener: TeamProjectionListener): () => void
  /** 本轮命令落地后推进水位并广播；后续 ticket 的写命令在提交成功后调用。 */
  publish(reason?: TeamProjectionReason): TeamProjectionEvent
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
  const listeners = new Set<TeamProjectionListener>()
  let seq = 0

  function readTeams(teamId?: string): TeamSummary[] {
    try {
      const columns = `SELECT id, name, created_at AS createdAt, updated_at AS updatedAt FROM teams`
      const rows = teamId
        ? db.connection.prepare(`${columns} WHERE id = ?`).all(teamId)
        : db.connection.prepare(`${columns} ORDER BY created_at ASC, id ASC`).all()
      return rows as TeamSummary[]
    } catch (err) {
      if (err instanceof TeamDomainError) throw err
      throw teamError('databaseUnavailable')
    }
  }

  function buildState(teamId?: string): TeamState {
    return {
      seq,
      asOf: now().getTime(),
      teams: readTeams(teamId),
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

  function execute(command: unknown): TeamCommandValue {
    const type = readCommandType(command)
    const record = command as Record<string, unknown>
    switch (type) {
      case 'team.state':
        return state(readCommandTeamId(record))
      case 'team.health':
        return health()
      default:
        throw teamError('unknownCommand', { command: type.slice(0, 64) })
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
    subscribe,
    publish,
  }
}

export type { TeamErrorCode }
