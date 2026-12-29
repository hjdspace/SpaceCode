/**
 * Claude Code 原生 MCP 配置的只读状态 + 开关（user / local scope）。
 *
 * 这些服务器由 Claude Code CLI 自己发现（`~/.claude.json` 顶层 `mcpServers`
 * 是 user scope，`~/.claude.json → projects[<gitRoot>].mcpServers` 是 local
 * scope —— `claude mcp add` 的默认落点），不经过 SpaceCode 的
 * `mcp-servers.json` / `--mcp-config`。面板要把它们列出来并允许开关：
 *
 * - 读取：按引擎的优先级合并（local > user），同名条目只留一条。
 * - 开关：写引擎自己认的 `projects[<key>].disabledMcpServers`（`/mcp` 的开关
 *   也写这里，`isMcpServerDisabled` 在连接时对所有 scope 生效）。这是项目级
 *   状态，所以同一个 server 在不同项目里可以各自开关。
 *
 * `~/.claude.json` 是 Claude Code 的全局状态文件，写入时必须只动
 * `disabledMcpServers` 一个键，其余内容原样保留；解析失败就拒绝写。
 */
import { existsSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'fs'
import { dirname, join, normalize, resolve } from 'path'
import { homedir } from 'os'
import { warn } from '../infra/logger'
import type { PersistedMcpServer } from './mcpConfigStore'

const TAG = 'ClaudeMcpState'

export type ClaudeMcpScope = 'user' | 'local'

export interface ClaudeMcpServerEntry {
  name: string
  scope: ClaudeMcpScope
  config: PersistedMcpServer
  enabled: boolean
  /** 与 SpaceCode 托管配置同名且托管侧启用时，实际生效的是托管那条 */
  shadowedByManaged: boolean
}

export interface ClaudeMcpState {
  path: string
  projectKey: string
  servers: ClaudeMcpServerEntry[]
  disabled: string[]
}

export type ClaudeMcpToggleFailure = 'unreadable' | 'write-failed' | 'no-project'

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** 与引擎 `normalizePathForConfigKey` 同口径：JSON key 统一用正斜杠 */
function normalizeConfigKey(filePath: string): string {
  return normalize(filePath).replace(/\\/g, '/')
}

/**
 * `~/.claude.json` 的 projects key：git root（找不到则用项目目录）归一化。
 * 与引擎 `getProjectPathForConfig` 保持一致，否则读不到 / 写错项目条目。
 */
export function resolveClaudeProjectKey(projectRoot: string): string {
  if (!projectRoot || !projectRoot.trim()) return ''
  let base: string
  try {
    base = realpathSync(projectRoot)
  } catch {
    base = resolve(projectRoot)
  }

  let dir = base
  while (true) {
    if (existsSync(join(dir, '.git'))) break
    const parent = dirname(dir)
    if (parent === dir) {
      dir = base
      break
    }
    dir = parent
  }
  return normalizeConfigKey(dir)
}

/** 在 projects 里找与 projectKey 等价的已有 key（兼容大小写 / 分隔符差异） */
function findProjectEntryKey(
  projects: Record<string, unknown>,
  projectKey: string,
): string | null {
  if (!projectKey) return null
  if (Object.prototype.hasOwnProperty.call(projects, projectKey)) return projectKey
  const target = projectKey.toLowerCase()
  for (const key of Object.keys(projects)) {
    if (normalizeConfigKey(key).toLowerCase() === target) return key
  }
  return null
}

function readJsonRecord(filePath: string): Record<string, unknown> | null {
  if (!existsSync(filePath)) return null
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8'))
    return isRecord(parsed) ? parsed : null
  } catch (err) {
    warn(TAG, `Failed to parse ${filePath}: ${err}`)
    return null
  }
}

function extractServerMap(value: unknown): Map<string, PersistedMcpServer> {
  const result = new Map<string, PersistedMcpServer>()
  if (!isRecord(value)) return result
  for (const [name, entry] of Object.entries(value)) {
    if (name === 'mcpServers' || !isRecord(entry)) continue
    result.set(name, entry as PersistedMcpServer)
  }
  return result
}

function readDisabledList(
  projects: Record<string, unknown>,
  projectKey: string,
): string[] {
  const key = findProjectEntryKey(projects, projectKey)
  if (!key) return []
  const project = projects[key]
  if (!isRecord(project) || !Array.isArray(project.disabledMcpServers)) return []
  return project.disabledMcpServers.filter((item): item is string => typeof item === 'string')
}

export interface ReadClaudeMcpStateOptions {
  homeDir?: string
  /** 当前 SpaceCode 托管配置，用于标记同名覆盖（实际生效的是托管那条） */
  managed?: Record<string, PersistedMcpServer>
}

export function readClaudeMcpState(
  projectRoot: string,
  options: ReadClaudeMcpStateOptions = {},
): ClaudeMcpState {
  const homeDir = options.homeDir ?? homedir()
  const claudeJsonPath = join(homeDir, '.claude.json')
  const projectKey = resolveClaudeProjectKey(projectRoot)

  const claudeJson = readJsonRecord(claudeJsonPath) ?? {}
  const projects = isRecord(claudeJson.projects) ? claudeJson.projects : {}
  const disabled = readDisabledList(projects, projectKey)

  // user scope：~/.claude.json 顶层，其次兼容 ~/.claude/settings.json 与
  // ~/.claude/mcp.json（与旧 loadClaudeUserMcpServers 的候选顺序一致）
  const user = new Map<string, PersistedMcpServer>()
  const addMissing = (servers: Map<string, PersistedMcpServer>) => {
    for (const [name, config] of servers) {
      if (!user.has(name)) user.set(name, config)
    }
  }
  addMissing(extractServerMap(claudeJson.mcpServers))

  const settings = readJsonRecord(join(homeDir, '.claude', 'settings.json'))
  if (settings) addMissing(extractServerMap(settings.mcpServers))

  const legacyMcp = readJsonRecord(join(homeDir, '.claude', 'mcp.json'))
  if (legacyMcp) {
    const nested = isRecord(legacyMcp.mcpServers) ? legacyMcp.mcpServers : legacyMcp
    addMissing(extractServerMap(nested))
  }

  // local scope：projects[key].mcpServers，优先级高于 user
  const localKey = findProjectEntryKey(projects, projectKey)
  const localProject = localKey && isRecord(projects[localKey]) ? projects[localKey] : null
  const local = extractServerMap(localProject && isRecord(localProject.mcpServers) ? localProject.mcpServers : null)

  const managed = options.managed ?? {}
  const names = Array.from(new Set([...user.keys(), ...local.keys()])).sort()
  const servers: ClaudeMcpServerEntry[] = names.map(name => {
    const scope: ClaudeMcpScope = local.has(name) ? 'local' : 'user'
    const config = (local.get(name) ?? user.get(name)) as PersistedMcpServer
    const managedEntry = managed[name]
    return {
      name,
      scope,
      config,
      enabled: !disabled.includes(name),
      shadowedByManaged: !!managedEntry && managedEntry.enabled !== false,
    }
  })

  return {
    path: claudeJsonPath,
    projectKey,
    servers,
    disabled,
  }
}

export interface SetClaudeMcpEnabledOptions {
  homeDir?: string
}

/**
 * 打开/关闭一条 Claude 原生 MCP（写入项目级 disabledMcpServers）。
 * 只改这一个数组，其余字段原样保留；文件缺失或解析失败时拒绝写。
 */
export function setClaudeMcpEnabled(
  name: string,
  enabled: boolean,
  projectRoot: string,
  options: SetClaudeMcpEnabledOptions = {},
): { ok: boolean; reason?: ClaudeMcpToggleFailure } {
  const homeDir = options.homeDir ?? homedir()
  const claudeJsonPath = join(homeDir, '.claude.json')
  if (!existsSync(claudeJsonPath)) {
    warn(TAG, `Cannot toggle "${name}": ${claudeJsonPath} does not exist`)
    return { ok: false, reason: 'unreadable' }
  }

  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(claudeJsonPath, 'utf-8'))
  } catch (err) {
    warn(TAG, `Cannot toggle "${name}": ${claudeJsonPath} is not valid JSON (${err})`)
    return { ok: false, reason: 'unreadable' }
  }
  if (!isRecord(raw)) return { ok: false, reason: 'unreadable' }

  const projectKey = resolveClaudeProjectKey(projectRoot)
  if (!projectKey) return { ok: false, reason: 'no-project' }
  const projects = isRecord(raw.projects) ? raw.projects : {}
  const existingKey = findProjectEntryKey(projects, projectKey)
  const key = existingKey ?? projectKey
  const existingProject =
    existingKey && isRecord(projects[existingKey])
      ? (projects[existingKey] as Record<string, unknown>)
      : {}

  const current = Array.isArray(existingProject.disabledMcpServers)
    ? existingProject.disabledMcpServers.filter((item): item is string => typeof item === 'string')
    : []
  const has = current.includes(name)
  if (enabled ? !has : has) return { ok: true }

  const next = enabled ? current.filter(item => item !== name) : [...current, name]
  const nextProject = { ...existingProject, disabledMcpServers: next }
  const nextRaw = { ...raw, projects: { ...projects, [key]: nextProject } }

  const tmpPath = `${claudeJsonPath}.spacecode-${process.pid}.tmp`
  try {
    writeFileSync(tmpPath, `${JSON.stringify(nextRaw, null, 2)}\n`, 'utf-8')
    renameSync(tmpPath, claudeJsonPath)
  } catch (err) {
    try { unlinkSync(tmpPath) } catch { /* temp file may not exist */ }
    warn(TAG, `Failed to persist toggle for "${name}" | path=${claudeJsonPath} err=${err}`)
    return { ok: false, reason: 'write-failed' }
  }
  return { ok: true }
}
