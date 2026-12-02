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
import { DEFAULT_TEAM_ID, DEFAULT_TEAM_NAME } from './constants'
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
} from './teammates'
import {
  TEAM_ID_MAX_LENGTH,
  type TeamCommandValue,
  type TeamHealthReport,
  type TeamProjectionEvent,
  type TeamProjectionReason,
  type TeamState,
  type TeamSummary,
  type TeammateSummary,
} from '@/shared/channels/team'

export interface CreateTeamServiceOptions {
  db: TeamDatabase
  now?: () => Date
  /** 测试注入稳定 ID；缺省使用随机 UUID。 */
  newTeammateId?: () => string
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
  const newTeammateId = options.newTeammateId ?? (() => randomUUID())
  const listeners = new Set<TeamProjectionListener>()
  let seq = 0

  /** 领域错误原样抛出；底层异常压成稳定 databaseUnavailable。 */
  function withDatabase<T>(run: () => T): T {
    try {
      return run()
    } catch (err) {
      if (isTeamDomainError(err)) throw err
      throw teamError('databaseUnavailable')
    }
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

  function buildState(teamId?: string): TeamState {
    return {
      seq,
      asOf: now().getTime(),
      teams: readTeams(teamId),
      teammates: readTeammates(teamId),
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

  function archiveTeammate(record: Record<string, unknown>): TeammateSummary {
    const teammateId = record.teammateId
    if (!isTeammateId(teammateId)) throw teamError('invalidTeammateId')
    const teamId = resolveWriteTeamId(record.teamId, false)
    const row = withDatabase(() => findTeammateRow(db.connection, teamId, teammateId))
    if (!row) throw teamError('teammateNotFound', { teammateId })
    if (row.archived_at !== null) throw teamError('teammateArchived', { teammateId })

    const at = now().toISOString()
    withDatabase(() => archiveTeammateRow(db.connection, teammateId, at))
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
      case 'team.teammate.import':
        return importTeammate(record)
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
