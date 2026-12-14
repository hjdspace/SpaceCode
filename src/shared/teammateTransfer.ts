/**
 * 队友迁移与模板分享的文件格式契约（#172）。
 *
 * 两种格式互不复用（issue 明确「不要合并」）：
 *  - spacecode-transfer v1：整队迁移。单 JSON 文件：agents（含内联技能正文、
 *    记忆、头像）、频道（成员按 agent key 引用）、MCP 服务器定义（值已剥离）、
 *    侧边栏分组。SpaceCode 队友没有 per-teammate 工作区文件，JSON 足以承载
 *    全部内容；写盘在 electron 侧走 .part + rename 原子替换。
 *  - spacecode-agent-template v1：单人分享。指令、技能 SKILL.md 内联、头像与
 *    推荐起手；不含记忆、不含目录绑定、不含 MCP 引用。
 *
 * 这里是 main / renderer 共用的单一真相源（先例：shared/designExport.ts）。
 * decode 严格校验：坏条目丢弃 + warning，格式/版本错误抛 TransferFormatError，
 * 由 electron 侧映射成 TeamDomainError。版本号只增不改语义（对齐 OpenBot）。
 */
import {
  AGENT_MEMORY_MAX_TEXT_LENGTH,
  TEAMMATE_DIRECTORY_MAX_ITEMS,
  TEAMMATE_INSTRUCTIONS_MAX_LENGTH,
  TEAMMATE_LIST_ITEM_MAX_LENGTH,
  TEAMMATE_LIST_MAX_ITEMS,
  TEAMMATE_MODEL_MAX_LENGTH,
  TEAMMATE_NAME_MAX_LENGTH,
  TEAMMATE_PERMISSION_PROFILES,
  TEAMMATE_PROVIDER_MAX_LENGTH,
  TEAMMATE_TITLE_MAX_LENGTH,
  TEAMMATE_AVATAR_URL_MAX_LENGTH,
  TEAM_CHANNEL_NAME_MAX_LENGTH,
  TEAM_GROUP_NAME_MAX_LENGTH,
} from './channels/team'
import { EFFORT_LEVELS, type EffortLevel } from './effort'
import type { PermissionMode } from './channels/claudeCode'
import type { ModelRef } from './modelFailover'
import {
  isTeammateAvatarColor,
  isTeammateAvatarFace,
  isTeammateAvatarHue,
  isTeammateAvatarSeed,
  isTeammateAvatarShape,
  type TeammateAvatarFace,
  type TeammateAvatarHue,
  type TeammateAvatarShape,
} from './teammateAvatar'

// ── 常量 ─────────────────────────────────────────────────────────────

export const TRANSFER_FORMAT = 'spacecode-transfer'
export const TRANSFER_VERSION = 1
export const TEMPLATE_FORMAT = 'spacecode-agent-template'
export const TEMPLATE_VERSION = 1

/** 单文件里 agent 数量上限（对齐 OpenBot INPUT_LIMITS.hostAgents 量级）。 */
export const TRANSFER_MAX_AGENTS = 64
/** 单 agent 记忆条数上限。 */
export const TRANSFER_MAX_MEMORIES = 512
/** 频道条数上限。 */
export const TRANSFER_MAX_CHANNELS = 128
/** MCP 服务器定义条数上限。 */
export const TRANSFER_MAX_MCP_SERVERS = 64
/** 侧边栏分组条数上限。 */
export const TRANSFER_MAX_GROUPS = 64
/** 单条内联技能正文上限（字符）。 */
export const TRANSFER_SKILL_MARKDOWN_MAX_LENGTH = 1_000_000
/** 频道 purpose / instructions 上限。 */
export const TRANSFER_CHANNEL_TEXT_MAX_LENGTH = 10_000
/** 推荐起手条数与单条长度上限。 */
export const TEMPLATE_OPENERS_MAX_ITEMS = 8
export const TEMPLATE_OPENER_MAX_LENGTH = 500

// ── 迁移格式 ──────────────────────────────────────────────────────────

/** 技能条目：markdown 缺省 = 仅名称引用（builtin 或本机已有）。 */
export interface TransferSkillEntry {
  name: string
  markdown?: string
}

export interface TransferMemoryEntry {
  text: string
  inclusion: 'essential' | 'searchable'
}

/** MCP 定义：env/header 只带键名；值绝不进文件（#172 验收硬约束）。 */
export interface TransferMcpEntry {
  name: string
  type?: 'stdio' | 'sse' | 'http'
  command?: string
  args?: string[]
  url?: string
  /** 原配置里的 env 键名（值已清空）。 */
  envNames: string[]
  /** 原配置里的 header 键名（值已清空）。 */
  headerNames: string[]
}

export interface TransferAgentEntry {
  key: string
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
  /** 未迁移的工作目录数（路径不跨机器携带，导入时逐 agent 提示重绑）。 */
  directoryCount: number
  skills: TransferSkillEntry[]
  mcpServers: string[]
  permissionProfile: PermissionMode
  automationEnabled: boolean
  memories: TransferMemoryEntry[]
}

export interface TransferChannelEntry {
  key: string
  name: string
  purpose: string
  instructions: string
  /** 引用 manifest 内的 agent key；导入时映射成新队友 id。 */
  members: string[]
  coordinator: string | null
}

export interface TransferGroupEntry {
  name: string
  agentKeys: string[]
}

export interface TransferSettings {
  mcpServers: TransferMcpEntry[]
  groups: TransferGroupEntry[]
}

export interface TransferSource {
  appVersion: string
  exportedAt: string | null
}

export interface TransferManifestFile {
  format: typeof TRANSFER_FORMAT
  version: typeof TRANSFER_VERSION
  source: TransferSource
  agents: TransferAgentEntry[]
  channels: TransferChannelEntry[]
  settings: TransferSettings | null
}

// ── 模板格式 ──────────────────────────────────────────────────────────

export interface AgentTemplateFile {
  format: typeof TEMPLATE_FORMAT
  version: typeof TEMPLATE_VERSION
  source: TransferSource
  name: string
  title: string
  instructions: string
  provider: string
  model: string
  reasoningEffort: EffortLevel
  avatarSeed: string
  avatarHue: TeammateAvatarHue | null
  avatarColor: string | null
  avatarUrl: string | null
  avatarShape: TeammateAvatarShape | null
  avatarFace: TeammateAvatarFace | null
  skills: TransferSkillEntry[]
  /**
   * 推荐起手消息（格式 v1 契约字段；SpaceCode 0.9.x 导出端尚无录入入口，
   * 写空数组，第三方模板可携带；导入端只做展示建议，不落库）。
   */
  openers: string[]
}

// ── 错误 ──────────────────────────────────────────────────────────────

export type TransferFormatErrorCode =
  | 'invalidTransferFile'
  | 'transferNewerVersion'
  | 'transferEmpty'
  | 'invalidTemplateFile'
  | 'transferContainsSecret'

export type TransferFormatErrorParams = Record<string, string | number>

/** 共享层无法依赖 electron 的 TeamDomainError；service 侧按 code 重抛。 */
export class TransferFormatError extends Error {
  constructor(
    readonly code: TransferFormatErrorCode,
    readonly params: TransferFormatErrorParams = {},
  ) {
    super(`Transfer format error: ${code}`)
    this.name = 'TransferFormatError'
  }
}

// ── 导出内容 secret 扫描（验收：文件里没有任何 key/secret） ─────────────

/**
 * 常见密钥形态（对齐 OpenBot KNOWN_SECRET_PREFIXES 的主干，去掉 OpenBot
 * 专有的 oba1 前缀）。命中即认为用户把真实密钥写进了指令/记忆/技能正文。
 */
const SECRET_PATTERNS: RegExp[] = [
  /(?<![A-Za-z0-9_-])(?:sk-ant|sk-|sk_|xai-|ghp_|gho_|ghu_|ghr_|ghs_|github_pat_|AKIA|xox[abeoprs]-|xapp-|glpat-|rk_live_|rk_test_)[A-Za-z0-9._-]{8,}/,
  /whsec_[A-Za-z0-9+/=._-]{8,}/,
  /AIza[A-Za-z0-9_-]{30,}/,
  /ASIA[A-Z0-9]{16}(?![A-Za-z0-9])/,
  /ya29\.[A-Za-z0-9_-]{20,}/,
  /1\/\/0[A-Za-z0-9_-]{20,}/,
  /GOCSPX-[A-Za-z0-9_-]{20,}/,
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----/,
]

/** 文本里是否出现密钥形态；命中返回 true（不回传密钥本身）。 */
export function containsTransferSecret(text: string): boolean {
  if (!text) return false
  return SECRET_PATTERNS.some((pattern) => pattern.test(text))
}

// ── 解码 ──────────────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function boundedString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > maxLength) return null
  return trimmed
}

function optionalBoundedString(
  value: unknown,
  maxLength: number,
): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') return null
  if (value.length > maxLength) return null
  return value
}

export interface DecodedTransfer {
  manifest: TransferManifestFile
  /** 解码期丢弃坏条目的逐条警告（i18n 键 + 参数）。 */
  warnings: Array<{ key: string; params: TransferFormatErrorParams }>
}

/** 解析迁移文件：JSON → 严格校验；坏 agent/频道/设置丢弃并给出 warning。 */
export function decodeTransferManifest(raw: string): DecodedTransfer {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new TransferFormatError('invalidTransferFile')
  }
  if (!isRecord(value) || value.format !== TRANSFER_FORMAT) {
    throw new TransferFormatError('invalidTransferFile')
  }
  if (typeof value.version !== 'number' || !Number.isInteger(value.version)) {
    throw new TransferFormatError('invalidTransferFile')
  }
  if (value.version > TRANSFER_VERSION) {
    throw new TransferFormatError('transferNewerVersion', {
      version: value.version,
      supported: TRANSFER_VERSION,
    })
  }
  if (value.version < TRANSFER_VERSION) {
    throw new TransferFormatError('invalidTransferFile')
  }

  const source = decodeSource(value.source)
  const warnings: DecodedTransfer['warnings'] = []

  const agentValues = Array.isArray(value.agents) ? value.agents : []
  if (agentValues.length === 0) throw new TransferFormatError('transferEmpty')
  if (agentValues.length > TRANSFER_MAX_AGENTS) {
    throw new TransferFormatError('invalidTransferFile')
  }

  const agents: TransferAgentEntry[] = []
  const keys = new Set<string>()
  for (const [index, item] of agentValues.entries()) {
    const agent = decodeAgent(item)
    if (!agent || keys.has(agent.key)) {
      warnings.push({ key: 'team.transfer.warnings.agentInvalid', params: { number: index + 1 } })
      continue
    }
    keys.add(agent.key)
    agents.push(agent)
  }

  const channels = decodeChannels(value.channels, keys, warnings)
  const settings = decodeSettings(value.settings, warnings)

  if (agents.length === 0 && settings === null) {
    throw new TransferFormatError('transferEmpty')
  }
  return {
    manifest: { format: TRANSFER_FORMAT, version: TRANSFER_VERSION, source, agents, channels, settings },
    warnings,
  }
}

function decodeSource(value: unknown): TransferSource {
  const record = isRecord(value) ? value : {}
  const appVersion = boundedString(record.appVersion, 64) ?? 'unknown'
  let exportedAt: string | null = null
  if (typeof record.exportedAt === 'string' && !Number.isNaN(Date.parse(record.exportedAt))) {
    exportedAt = record.exportedAt
  }
  return { appVersion, exportedAt }
}

const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/[\],=-]*$/

function decodeAgent(value: unknown): TransferAgentEntry | null {
  if (!isRecord(value)) return null
  const key = boundedString(value.key, 128)
  const name = boundedString(value.name, TEAMMATE_NAME_MAX_LENGTH)
  if (!key || !name) return null
  const title = optionalBoundedString(value.title, TEAMMATE_TITLE_MAX_LENGTH) ?? ''
  const instructions =
    typeof value.instructions === 'string' && value.instructions.length <= TEAMMATE_INSTRUCTIONS_MAX_LENGTH
      ? value.instructions
      : null
  if (instructions === null) return null
  const provider =
    typeof value.provider === 'string' &&
    value.provider.length > 0 &&
    value.provider.length <= TEAMMATE_PROVIDER_MAX_LENGTH &&
    PROVIDER_PATTERN.test(value.provider)
      ? value.provider
      : null
  if (provider === null) return null
  const model =
    typeof value.model === 'string' &&
    value.model.length > 0 &&
    value.model.length <= TEAMMATE_MODEL_MAX_LENGTH &&
    MODEL_PATTERN.test(value.model)
      ? value.model
      : null
  if (model === null) return null
  const reasoningEffort = EFFORT_LEVELS.includes(value.reasoningEffort as EffortLevel)
    ? (value.reasoningEffort as EffortLevel)
    : null
  if (reasoningEffort === null) return null

  const backupModels = decodeBackupModels(value.backupModels)
  if (backupModels === null) return null

  const avatarSeed = isTeammateAvatarSeed(value.avatarSeed) ? value.avatarSeed : null
  if (avatarSeed === null) return null
  const avatarHue = value.avatarHue == null ? null : isTeammateAvatarHue(value.avatarHue) ? value.avatarHue : null
  if (value.avatarHue != null && avatarHue === null) return null
  const avatarColor = value.avatarColor == null ? null : isTeammateAvatarColor(value.avatarColor) ? value.avatarColor : null
  if (value.avatarColor != null && avatarColor === null) return null
  const avatarShape = value.avatarShape == null ? null : isTeammateAvatarShape(value.avatarShape) ? value.avatarShape : null
  if (value.avatarShape != null && avatarShape === null) return null
  const avatarFace = value.avatarFace == null ? null : isTeammateAvatarFace(value.avatarFace) ? value.avatarFace : null
  if (value.avatarFace != null && avatarFace === null) return null
  const avatarUrl = optionalBoundedString(value.avatarUrl, TEAMMATE_AVATAR_URL_MAX_LENGTH)

  const directoryCount =
    typeof value.directoryCount === 'number' &&
    Number.isInteger(value.directoryCount) &&
    value.directoryCount >= 0 &&
    value.directoryCount <= TEAMMATE_DIRECTORY_MAX_ITEMS
      ? value.directoryCount
      : null
  if (directoryCount === null) return null

  const skills = decodeSkills(value.skills)
  if (skills === null) return null

  const mcpServers = decodeNameList(value.mcpServers)
  if (mcpServers === null) return null

  const permissionProfile =
    typeof value.permissionProfile === 'string' &&
    (TEAMMATE_PERMISSION_PROFILES as readonly string[]).includes(value.permissionProfile)
      ? (value.permissionProfile as PermissionMode)
      : null
  if (permissionProfile === null) return null
  if (typeof value.automationEnabled !== 'boolean') return null

  const memories = decodeMemories(value.memories)
  if (memories === null) return null

  return {
    key,
    name,
    title,
    instructions,
    provider,
    model,
    reasoningEffort,
    backupModels,
    avatarSeed,
    avatarHue,
    avatarColor,
    avatarUrl,
    avatarShape,
    avatarFace,
    directoryCount,
    skills,
    mcpServers,
    permissionProfile,
    automationEnabled: value.automationEnabled,
    memories,
  }
}

function decodeBackupModels(value: unknown): ModelRef[] | null {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 8) return null
  const out: ModelRef[] = []
  for (const entry of value) {
    if (!isRecord(entry)) return null
    if (
      typeof entry.provider !== 'string' ||
      entry.provider.length === 0 ||
      entry.provider.length > TEAMMATE_PROVIDER_MAX_LENGTH ||
      !PROVIDER_PATTERN.test(entry.provider)
    ) {
      return null
    }
    if (
      typeof entry.model !== 'string' ||
      entry.model.length === 0 ||
      entry.model.length > TEAMMATE_MODEL_MAX_LENGTH ||
      !MODEL_PATTERN.test(entry.model)
    ) {
      return null
    }
    if (!EFFORT_LEVELS.includes(entry.effort as EffortLevel)) return null
    out.push({ provider: entry.provider, model: entry.model, effort: entry.effort as EffortLevel })
  }
  return out
}

function decodeSkills(value: unknown): TransferSkillEntry[] | null {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > TEAMMATE_LIST_MAX_ITEMS) return null
  const out: TransferSkillEntry[] = []
  for (const entry of value) {
    if (!isRecord(entry)) return null
    const name = boundedString(entry.name, TEAMMATE_LIST_ITEM_MAX_LENGTH)
    if (!name) return null
    if (entry.markdown !== undefined) {
      if (
        typeof entry.markdown !== 'string' ||
        entry.markdown.length === 0 ||
        entry.markdown.length > TRANSFER_SKILL_MARKDOWN_MAX_LENGTH
      ) {
        return null
      }
      out.push({ name, markdown: entry.markdown })
    } else {
      out.push({ name })
    }
  }
  return out
}

function decodeNameList(value: unknown): string[] | null {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > TEAMMATE_LIST_MAX_ITEMS) return null
  const out: string[] = []
  for (const entry of value) {
    const name = boundedString(entry, TEAMMATE_LIST_ITEM_MAX_LENGTH)
    if (!name) return null
    out.push(name)
  }
  return out
}

function decodeMemories(value: unknown): TransferMemoryEntry[] | null {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > TRANSFER_MAX_MEMORIES) return null
  const out: TransferMemoryEntry[] = []
  for (const entry of value) {
    if (!isRecord(entry)) return null
    const text =
      typeof entry.text === 'string' &&
      entry.text.trim().length > 0 &&
      entry.text.length <= AGENT_MEMORY_MAX_TEXT_LENGTH
        ? entry.text
        : null
    if (text === null) return null
    if (entry.inclusion !== 'essential' && entry.inclusion !== 'searchable') return null
    out.push({ text, inclusion: entry.inclusion })
  }
  return out
}

function decodeChannels(
  value: unknown,
  agentKeys: ReadonlySet<string>,
  warnings: DecodedTransfer['warnings'],
): TransferChannelEntry[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > TRANSFER_MAX_CHANNELS) {
    warnings.push({ key: 'team.transfer.warnings.channelsInvalid', params: {} })
    return []
  }
  const out: TransferChannelEntry[] = []
  const keys = new Set<string>()
  for (const [index, item] of value.entries()) {
    const channel = decodeChannel(item)
    if (!channel || keys.has(channel.key)) {
      warnings.push({ key: 'team.transfer.warnings.channelInvalid', params: { number: index + 1 } })
      continue
    }
    const members = [...new Set(channel.members)].filter((key) => agentKeys.has(key))
    if (members.length === 0) {
      warnings.push({ key: 'team.transfer.warnings.channelNoMembers', params: { name: channel.name } })
      continue
    }
    keys.add(channel.key)
    out.push({
      ...channel,
      members,
      coordinator: channel.coordinator && members.includes(channel.coordinator) ? channel.coordinator : null,
    })
  }
  return out
}

function decodeChannel(value: unknown): TransferChannelEntry | null {
  if (!isRecord(value)) return null
  const key = boundedString(value.key, 128)
  const name = boundedString(value.name, TEAM_CHANNEL_NAME_MAX_LENGTH)
  if (!key || !name) return null
  const purpose =
    typeof value.purpose === 'string' && value.purpose.length <= TRANSFER_CHANNEL_TEXT_MAX_LENGTH
      ? value.purpose
      : null
  if (purpose === null) return null
  const instructions =
    typeof value.instructions === 'string' && value.instructions.length <= TRANSFER_CHANNEL_TEXT_MAX_LENGTH
      ? value.instructions
      : null
  if (instructions === null) return null
  const members = decodeNameList(value.members)
  if (members === null) return null
  const coordinator = boundedString(value.coordinator, 128)
  return { key, name, purpose, instructions, members, coordinator }
}

function decodeSettings(
  value: unknown,
  warnings: DecodedTransfer['warnings'],
): TransferSettings | null {
  if (value === undefined || value === null) return null
  if (!isRecord(value)) {
    warnings.push({ key: 'team.transfer.warnings.settingsInvalid', params: {} })
    return null
  }
  if (value.mcpServers !== undefined && value.mcpServers !== null && !Array.isArray(value.mcpServers)) {
    warnings.push({ key: 'team.transfer.warnings.settingsInvalid', params: {} })
    return null
  }
  const mcpValues = Array.isArray(value.mcpServers) ? value.mcpServers : []
  if (mcpValues.length > TRANSFER_MAX_MCP_SERVERS) {
    warnings.push({ key: 'team.transfer.warnings.settingsInvalid', params: {} })
    return null
  }
  const mcpServers: TransferMcpEntry[] = []
  const seen = new Set<string>()
  for (const item of mcpValues) {
    const entry = decodeMcpEntry(item)
    if (!entry || seen.has(entry.name)) {
      warnings.push({ key: 'team.transfer.warnings.mcpInvalid', params: {} })
      continue
    }
    seen.add(entry.name)
    mcpServers.push(entry)
  }
  const groups = decodeGroups(value.groups)
  if (groups === null) {
    warnings.push({ key: 'team.transfer.warnings.settingsInvalid', params: {} })
    return mcpServers.length > 0 ? { mcpServers, groups: [] } : null
  }
  if (mcpServers.length === 0 && groups.length === 0) return null
  return { mcpServers, groups }
}

function decodeMcpEntry(value: unknown): TransferMcpEntry | null {
  if (!isRecord(value)) return null
  const name = boundedString(value.name, TEAMMATE_LIST_ITEM_MAX_LENGTH)
  if (!name) return null
  const type =
    value.type === 'stdio' || value.type === 'sse' || value.type === 'http' ? value.type : undefined
  const command = optionalBoundedString(value.command, 4096) ?? undefined
  const url = optionalBoundedString(value.url, 2048) ?? undefined
  if (command === undefined && url === undefined) return null
  const args = decodeNameList(value.args)
  if (args === null) return null
  const envNames = decodeNameList(value.envNames)
  if (envNames === null) return null
  const headerNames = decodeNameList(value.headerNames)
  if (headerNames === null) return null
  return {
    name,
    ...(type ? { type } : {}),
    ...(command ? { command } : {}),
    args,
    ...(url ? { url } : {}),
    envNames,
    headerNames,
  }
}

function decodeGroups(value: unknown): TransferGroupEntry[] | null {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > TRANSFER_MAX_GROUPS) return null
  const out: TransferGroupEntry[] = []
  for (const entry of value) {
    if (!isRecord(entry)) return null
    const name = boundedString(entry.name, TEAM_GROUP_NAME_MAX_LENGTH)
    if (!name) return null
    const agentKeys = decodeNameList(entry.agentKeys)
    if (agentKeys === null) return null
    out.push({ name, agentKeys })
  }
  return out
}

// ── 模板解码 ──────────────────────────────────────────────────────────

/** 解析模板文件：小文档从严——任一字段非法整体拒绝，不做部分容忍。 */
export function decodeAgentTemplate(raw: string): AgentTemplateFile {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new TransferFormatError('invalidTemplateFile')
  }
  if (!isRecord(value) || value.format !== TEMPLATE_FORMAT) {
    throw new TransferFormatError('invalidTemplateFile')
  }
  if (typeof value.version !== 'number' || !Number.isInteger(value.version)) {
    throw new TransferFormatError('invalidTemplateFile')
  }
  if (value.version > TEMPLATE_VERSION) {
    throw new TransferFormatError('transferNewerVersion', {
      version: value.version,
      supported: TEMPLATE_VERSION,
    })
  }
  if (value.version < TEMPLATE_VERSION) {
    throw new TransferFormatError('invalidTemplateFile')
  }
  const source = decodeSource(value.source)
  const name = boundedString(value.name, TEAMMATE_NAME_MAX_LENGTH)
  if (!name) throw new TransferFormatError('invalidTemplateFile')
  const title = optionalBoundedString(value.title, TEAMMATE_TITLE_MAX_LENGTH) ?? ''
  if (
    typeof value.instructions !== 'string' ||
    value.instructions.length > TEAMMATE_INSTRUCTIONS_MAX_LENGTH
  ) {
    throw new TransferFormatError('invalidTemplateFile')
  }
  const provider =
    typeof value.provider === 'string' &&
    value.provider.length > 0 &&
    value.provider.length <= TEAMMATE_PROVIDER_MAX_LENGTH &&
    PROVIDER_PATTERN.test(value.provider)
      ? value.provider
      : null
  if (provider === null) throw new TransferFormatError('invalidTemplateFile')
  const model =
    typeof value.model === 'string' &&
    value.model.length > 0 &&
    value.model.length <= TEAMMATE_MODEL_MAX_LENGTH &&
    MODEL_PATTERN.test(value.model)
      ? value.model
      : null
  if (model === null) throw new TransferFormatError('invalidTemplateFile')
  const reasoningEffort = EFFORT_LEVELS.includes(value.reasoningEffort as EffortLevel)
    ? (value.reasoningEffort as EffortLevel)
    : null
  if (reasoningEffort === null) throw new TransferFormatError('invalidTemplateFile')
  if (!isTeammateAvatarSeed(value.avatarSeed)) {
    throw new TransferFormatError('invalidTemplateFile')
  }
  const avatarHue = value.avatarHue == null ? null : isTeammateAvatarHue(value.avatarHue) ? value.avatarHue : null
  if (value.avatarHue != null && avatarHue === null) throw new TransferFormatError('invalidTemplateFile')
  const avatarColor = value.avatarColor == null ? null : isTeammateAvatarColor(value.avatarColor) ? value.avatarColor : null
  if (value.avatarColor != null && avatarColor === null) throw new TransferFormatError('invalidTemplateFile')
  const avatarShape = value.avatarShape == null ? null : isTeammateAvatarShape(value.avatarShape) ? value.avatarShape : null
  if (value.avatarShape != null && avatarShape === null) throw new TransferFormatError('invalidTemplateFile')
  const avatarFace = value.avatarFace == null ? null : isTeammateAvatarFace(value.avatarFace) ? value.avatarFace : null
  if (value.avatarFace != null && avatarFace === null) throw new TransferFormatError('invalidTemplateFile')
  const avatarUrl = optionalBoundedString(value.avatarUrl, TEAMMATE_AVATAR_URL_MAX_LENGTH)
  const skills = decodeSkills(value.skills)
  if (skills === null) throw new TransferFormatError('invalidTemplateFile')
  const openers = decodeOpeners(value.openers)
  if (openers === null) throw new TransferFormatError('invalidTemplateFile')
  return {
    format: TEMPLATE_FORMAT,
    version: TEMPLATE_VERSION,
    source,
    name,
    title,
    instructions: value.instructions,
    provider,
    model,
    reasoningEffort,
    avatarSeed: value.avatarSeed,
    avatarHue,
    avatarColor,
    avatarUrl,
    avatarShape,
    avatarFace,
    skills,
    openers,
  }
}

function decodeOpeners(value: unknown): string[] | null {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > TEMPLATE_OPENERS_MAX_ITEMS) return null
  const out: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string') return null
    const trimmed = entry.trim()
    if (trimmed.length === 0 || trimmed.length > TEMPLATE_OPENER_MAX_LENGTH) return null
    out.push(trimmed)
  }
  return out
}
