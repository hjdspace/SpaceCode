/**
 * Teammate 持久实体（PA-04 #133）。
 *
 * 领域校验与 SQLite 仓储都收在这里，服务门面只负责解析命令与广播投影。
 * 校验规则与 OpenBot 对齐的部分：seed 决定头像、hue/color 覆盖头色、
 * 权限档位沿用会话级 PermissionMode。模板导入是快照：调用方传入的模板对象
 * 会被逐字段复制成普通值，写入后与模板再无引用关系。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import { isAbsolute } from 'path'
import { isEffortLevel, type EffortLevel } from '@/shared/effort'
import {
  MAX_BACKUP_MODELS,
  normalizeBackupModels,
  normalizeModelRef,
  parseBackupModelsJson,
  type ModelRef,
} from '@/shared/modelFailover'
import type { PermissionMode } from '@/shared/channels/claudeCode'
import {
  TEAMMATE_AVATAR_URL_MAX_LENGTH,
  TEAMMATE_DIRECTORY_MAX_ITEMS,
  TEAMMATE_DIRECTORY_MAX_LENGTH,
  TEAMMATE_ID_MAX_LENGTH,
  TEAMMATE_INSTRUCTIONS_MAX_LENGTH,
  TEAMMATE_LIST_ITEM_MAX_LENGTH,
  TEAMMATE_LIST_MAX_ITEMS,
  TEAMMATE_MODEL_MAX_LENGTH,
  TEAMMATE_NAME_MAX_LENGTH,
  TEAMMATE_PERMISSION_PROFILES,
  TEAMMATE_PROVIDER_MAX_LENGTH,
  TEAMMATE_STATUSES,
  TEAMMATE_TEMPLATE_SOURCES,
  TEAMMATE_TITLE_MAX_LENGTH,
  type TeammateStatus,
  type TeammateSummary,
  type TeammateTemplateSource,
} from '@/shared/channels/team'
import {
  isTeammateAvatarColor,
  isTeammateAvatarFace,
  isTeammateAvatarHue,
  isTeammateAvatarSeed,
  isTeammateAvatarShape,
  type TeammateAvatarFace,
  type TeammateAvatarHue,
  type TeammateAvatarShape,
} from '@/shared/teammateAvatar'
import { teamError } from './errors'

const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/[\],=-]*$/

export interface NormalizedTeammate {
  name: string
  title: string
  instructions: string
  provider: string
  model: string
  reasoningEffort: EffortLevel
  backupModels: ModelRef[]
  avatarSeed: string
  avatarHue: TeammateAvatarHue | null
  avatarColor: string | null
  avatarUrl: string | null
  avatarShape: TeammateAvatarShape | null
  avatarFace: TeammateAvatarFace | null
  directoryBindings: string[]
  skills: string[]
  mcpServers: string[]
  permissionProfile: PermissionMode
}

export interface TeammateRow {
  id: string
  team_id: string
  name: string
  title: string
  instructions: string
  provider: string
  model: string
  reasoning_effort: string
  backup_models_json: string
  avatar_seed: string
  avatar_hue: number | null
  avatar_color: string | null
  avatar_url: string | null
  avatar_shape: string | null
  avatar_face: string | null
  directory_bindings_json: string
  skills_json: string
  mcp_servers_json: string
  permission_profile: string
  status: string
  archived_at: string | null
  created_at: string
  updated_at: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function defaultTeammateAvatarSeed(teammateId: string): string {
  return `teammate:${teammateId}`
}

export function isTeammateId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= TEAMMATE_ID_MAX_LENGTH
}

function requiredString(
  value: unknown,
  maxLength: number,
  code: 'invalidTeammateName' | 'invalidTeammateModel' | 'invalidTeammateProvider',
): string {
  if (typeof value !== 'string') throw teamError(code)
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLength) throw teamError(code)
  return trimmed
}

function optionalString(
  value: unknown,
  maxLength: number,
  fallback: string,
  code: 'invalidTeammateTitle' | 'invalidTeammateInput',
): string {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'string') throw teamError(code)
  const trimmed = value.trim()
  if (trimmed.length > maxLength) throw teamError(code)
  return trimmed
}

function validateModel(value: unknown): string {
  const model = requiredString(value, TEAMMATE_MODEL_MAX_LENGTH, 'invalidTeammateModel')
  if (!MODEL_PATTERN.test(model)) throw teamError('invalidTeammateModel')
  return model
}

function validateProvider(value: unknown): string {
  const provider = requiredString(value, TEAMMATE_PROVIDER_MAX_LENGTH, 'invalidTeammateProvider')
  if (!PROVIDER_PATTERN.test(provider)) throw teamError('invalidTeammateProvider')
  return provider
}

function validateReasoningEffort(value: unknown): EffortLevel {
  if (value === undefined || value === null) return 'high'
  if (!isEffortLevel(value)) throw teamError('invalidTeammateInput')
  return value
}

/**
 * 备用模型（#170）：显式写入时严格校验（非法条目 / 超过上限直接拒绝），
 * 按 provider/model 去重、保持顺序。读库走的是 parseBackupModelsJson，
 * 那条路径对坏数据宽容 —— 这里拒绝的是「用户刚提交的坏输入」。
 */
function validateBackupModels(value: unknown): ModelRef[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > MAX_BACKUP_MODELS) throw teamError('invalidTeammateInput')
  // 显式写入拒绝非法条目；去重与截断交给共享归一化，避免两套循环漂移。
  if (value.some(entry => normalizeModelRef(entry) === null)) throw teamError('invalidTeammateInput')
  return normalizeBackupModels(value)
}

function validateAvatarSeed(value: unknown, fallback: string): string {
  if (value === undefined || value === null || value === '') return fallback
  if (!isTeammateAvatarSeed(value)) throw teamError('invalidAvatar')
  return value
}

function validateAvatarHue(value: unknown): TeammateAvatarHue | null {
  if (value === undefined || value === null) return null
  if (!isTeammateAvatarHue(value)) throw teamError('invalidAvatar')
  return value
}

function validateAvatarColor(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (!isTeammateAvatarColor(value)) throw teamError('invalidAvatar')
  return value
}

function validateAvatarShape(value: unknown): TeammateAvatarShape | null {
  if (value === undefined || value === null) return null
  if (!isTeammateAvatarShape(value)) throw teamError('invalidAvatar')
  return value
}

function validateAvatarFace(value: unknown): TeammateAvatarFace | null {
  if (value === undefined || value === null) return null
  if (!isTeammateAvatarFace(value)) throw teamError('invalidAvatar')
  return value
}

function validateAvatarUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') throw teamError('invalidTeammateInput')
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length > TEAMMATE_AVATAR_URL_MAX_LENGTH) throw teamError('invalidTeammateInput')
  return trimmed
}

function validateDirectoryBindings(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw teamError('invalidDirectoryBinding')
  if (value.length > TEAMMATE_DIRECTORY_MAX_ITEMS) throw teamError('invalidDirectoryBinding')

  const seen = new Set<string>()
  const bindings: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') throw teamError('invalidDirectoryBinding')
    const trimmed = entry.trim()
    if (
      trimmed.length === 0
      || trimmed.length > TEAMMATE_DIRECTORY_MAX_LENGTH
      || !isAbsolute(trimmed)
    ) {
      throw teamError('invalidDirectoryBinding')
    }
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    bindings.push(trimmed)
  }
  return bindings
}

function validateStringList(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw teamError('invalidTeammateInput')
  if (value.length > TEAMMATE_LIST_MAX_ITEMS) throw teamError('invalidTeammateInput')

  const seen = new Set<string>()
  const items: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') throw teamError('invalidTeammateInput')
    const trimmed = entry.trim()
    if (trimmed.length === 0 || trimmed.length > TEAMMATE_LIST_ITEM_MAX_LENGTH) {
      throw teamError('invalidTeammateInput')
    }
    if (seen.has(trimmed)) continue
    seen.add(trimmed)
    items.push(trimmed)
  }
  return items
}

function validatePermissionProfile(value: unknown): PermissionMode {
  if (value === undefined || value === null) return 'default'
  if (
    typeof value !== 'string'
    || !(TEAMMATE_PERMISSION_PROFILES as readonly string[]).includes(value)
  ) {
    throw teamError('invalidTeammateInput')
  }
  return value as PermissionMode
}

/** 校验并归一化一份创建/导入输入；undefined 字段补稳定默认值。 */
export function normalizeTeammateDraft(
  raw: unknown,
  fallbackAvatarSeed: string,
): NormalizedTeammate {
  if (!isRecord(raw)) throw teamError('invalidTeammateInput')

  return {
    name: requiredString(raw.name, TEAMMATE_NAME_MAX_LENGTH, 'invalidTeammateName'),
    title: optionalString(raw.title, TEAMMATE_TITLE_MAX_LENGTH, '', 'invalidTeammateTitle'),
    instructions: optionalString(
      raw.instructions,
      TEAMMATE_INSTRUCTIONS_MAX_LENGTH,
      '',
      'invalidTeammateInput',
    ),
    provider: validateProvider(raw.provider ?? 'anthropic'),
    model: validateModel(raw.model),
    reasoningEffort: validateReasoningEffort(raw.reasoningEffort),
    backupModels: validateBackupModels(raw.backupModels),
    avatarSeed: validateAvatarSeed(raw.avatarSeed, fallbackAvatarSeed),
    avatarHue: validateAvatarHue(raw.avatarHue),
    avatarColor: validateAvatarColor(raw.avatarColor),
    avatarUrl: validateAvatarUrl(raw.avatarUrl),
    avatarShape: validateAvatarShape(raw.avatarShape),
    avatarFace: validateAvatarFace(raw.avatarFace),
    directoryBindings: validateDirectoryBindings(raw.directoryBindings),
    skills: validateStringList(raw.skills),
    mcpServers: validateStringList(raw.mcpServers),
    permissionProfile: validatePermissionProfile(raw.permissionProfile),
  }
}

/** 模板来源只接受 Chat Agent 与 Work Assistant；其余一律稳定拒绝。 */
export function normalizeTemplateSource(value: unknown): TeammateTemplateSource {
  if (
    typeof value !== 'string'
    || !(TEAMMATE_TEMPLATE_SOURCES as readonly string[]).includes(value)
  ) {
    throw teamError('invalidTeammateTemplate')
  }
  return value as TeammateTemplateSource
}

function parseStringArray(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : []
  } catch {
    return []
  }
}

function isTeammateStatus(value: string): value is TeammateStatus {
  return (TEAMMATE_STATUSES as readonly string[]).includes(value)
}

function isPermissionProfile(value: string): value is PermissionMode {
  return (TEAMMATE_PERMISSION_PROFILES as readonly string[]).includes(value)
}

export function rowToTeammate(row: TeammateRow): TeammateSummary {
  return {
    id: row.id,
    teamId: row.team_id,
    name: row.name,
    title: row.title,
    instructions: row.instructions,
    provider: row.provider,
    model: row.model,
    reasoningEffort: isEffortLevel(row.reasoning_effort) ? row.reasoning_effort : 'high',
    backupModels: parseBackupModelsJson(row.backup_models_json),
    avatarSeed: row.avatar_seed,
    avatarHue: isTeammateAvatarHue(row.avatar_hue) ? row.avatar_hue : null,
    avatarColor: isTeammateAvatarColor(row.avatar_color) ? row.avatar_color : null,
    avatarUrl: row.avatar_url,
    avatarShape: isTeammateAvatarShape(row.avatar_shape) ? row.avatar_shape : null,
    avatarFace: isTeammateAvatarFace(row.avatar_face) ? row.avatar_face : null,
    directoryBindings: parseStringArray(row.directory_bindings_json),
    skills: parseStringArray(row.skills_json),
    mcpServers: parseStringArray(row.mcp_servers_json),
    permissionProfile: isPermissionProfile(row.permission_profile)
      ? row.permission_profile
      : 'default',
    status: isTeammateStatus(row.status) ? row.status : 'idle',
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

export function findTeammateRow(
  db: DatabaseType,
  teamId: string,
  teammateId: string,
): TeammateRow | undefined {
  return db
    .prepare('SELECT * FROM teammates WHERE id = ? AND team_id = ?')
    .get(teammateId, teamId) as TeammateRow | undefined
}

export function listTeammateRows(
  db: DatabaseType,
  teamId?: string,
): TeammateSummary[] {
  const columns = `SELECT * FROM teammates WHERE archived_at IS NULL`
  const rows = teamId
    ? db.prepare(`${columns} AND team_id = ? ORDER BY created_at ASC, id ASC`).all(teamId)
    : db.prepare(`${columns} ORDER BY created_at ASC, id ASC`).all()
  return (rows as TeammateRow[]).map(rowToTeammate)
}

export function insertTeammateRow(
  db: DatabaseType,
  options: {
    id: string
    teamId: string
    teammate: NormalizedTeammate
    at: string
  },
): void {
  const { id, teamId, teammate, at } = options
  db.prepare(
    `INSERT INTO teammates(
       id, team_id, name, title, instructions, provider, model, reasoning_effort,
       backup_models_json,
       avatar_seed, avatar_hue, avatar_color, avatar_url, avatar_shape, avatar_face,
       directory_bindings_json, skills_json, mcp_servers_json,
       permission_profile, status, archived_at, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', NULL, ?, ?)`,
  ).run(
    id,
    teamId,
    teammate.name,
    teammate.title,
    teammate.instructions,
    teammate.provider,
    teammate.model,
    teammate.reasoningEffort,
    JSON.stringify(teammate.backupModels),
    teammate.avatarSeed,
    teammate.avatarHue,
    teammate.avatarColor,
    teammate.avatarUrl,
    teammate.avatarShape,
    teammate.avatarFace,
    JSON.stringify(teammate.directoryBindings),
    JSON.stringify(teammate.skills),
    JSON.stringify(teammate.mcpServers),
    teammate.permissionProfile,
    at,
    at,
  )
}

export function updateTeammateRow(
  db: DatabaseType,
  options: {
    id: string
    teammate: NormalizedTeammate
    at: string
  },
): void {
  const { id, teammate, at } = options
  db.prepare(
    `UPDATE teammates SET
       name = ?, title = ?, instructions = ?, provider = ?, model = ?, reasoning_effort = ?,
       backup_models_json = ?,
       avatar_seed = ?, avatar_hue = ?, avatar_color = ?, avatar_url = ?,
       avatar_shape = ?, avatar_face = ?,
       directory_bindings_json = ?, skills_json = ?, mcp_servers_json = ?,
       permission_profile = ?, updated_at = ?
     WHERE id = ?`,
  ).run(
    teammate.name,
    teammate.title,
    teammate.instructions,
    teammate.provider,
    teammate.model,
    teammate.reasoningEffort,
    JSON.stringify(teammate.backupModels),
    teammate.avatarSeed,
    teammate.avatarHue,
    teammate.avatarColor,
    teammate.avatarUrl,
    teammate.avatarShape,
    teammate.avatarFace,
    JSON.stringify(teammate.directoryBindings),
    JSON.stringify(teammate.skills),
    JSON.stringify(teammate.mcpServers),
    teammate.permissionProfile,
    at,
    id,
  )
}

export function archiveTeammateRow(db: DatabaseType, id: string, at: string): void {
  db.prepare('UPDATE teammates SET archived_at = ?, updated_at = ? WHERE id = ?').run(at, at, id)
}

/**
 * 主进程写队友运行状态（#161）。归档行不接收写入；状态未变化时返回 false，
 * 调用方据此决定是否广播。
 */
export function updateTeammateStatusRow(
  db: DatabaseType,
  options: { id: string; status: TeammateStatus },
): boolean {
  // 只写运行状态列：updated_at 继续表达「资料最后编辑」，不被每轮 turn 刷新。
  const result = db.prepare(
    `UPDATE teammates SET status = ?
     WHERE id = ? AND archived_at IS NULL AND status <> ?`,
  ).run(options.status, options.id, options.status)
  return result.changes > 0
}

/**
 * 启动时清理上次进程遗留的在飞状态：working / waiting / asleep / responded
 * 都是运行事实，进程重启后不再成立；failed 保留给用户处理。
 */
export function resetTransientTeammateStatuses(db: DatabaseType): number {
  return db.prepare(
    `UPDATE teammates SET status = 'idle'
     WHERE archived_at IS NULL AND status IN ('working', 'waiting', 'asleep', 'responded')`,
  ).run().changes
}
