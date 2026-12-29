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

export type ClaudeMcpScope = 'user' | 'local' | 'plugin'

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

export interface PluginMcpEntry {
  /** 引擎使用的 scoped 名：plugin:<pluginName>:<serverName> */
  name: string
  pluginId: string
  pluginName: string
  pluginSource: string
  config: PersistedMcpServer
}

function resolvePluginValue(value: string, root: string, dataDir: string): string {
  return value
    .replace(/\$\{CLAUDE_PLUGIN_ROOT\}/g, root)
    .replace(/\$\{CLAUDE_PLUGIN_DATA\}/g, dataDir)
}

function isNpxCommand(command: string | undefined): boolean {
  if (!command) return false
  const base = command.replace(/[\\/]/g, '/').split('/').pop()?.toLowerCase()
  return base === 'npx' || base === 'npx.cmd'
}

/**
 * 插件自带的 stdio MCP 在 Windows 上常用 `npx` 启动，而引擎以 shell:false
 * spawn，裸 `npx`（实际是 npx.cmd）会 ENOENT，SDK 连接不 reject 一直挂到
 * MCP_TIMEOUT。包成 `cmd /c npx …` 后引擎、面板探测与注入配置三处口径一致。
 */
export function wrapPluginMcpConfig(
  config: PersistedMcpServer,
  platform: NodeJS.Platform = process.platform,
): PersistedMcpServer {
  if (platform !== 'win32') return config
  if ((config.type ?? 'stdio') !== 'stdio') return config
  if (!isNpxCommand(config.command)) return config
  return {
    ...config,
    command: 'cmd',
    args: ['/c', 'npx', ...(config.args ?? [])],
  }
}

function resolvePluginConfig(
  config: PersistedMcpServer,
  installPath: string,
  dataDir: string,
): PersistedMcpServer | null {
  const type = config.type || 'stdio'
  const resolved: PersistedMcpServer = { ...config, type }

  if (resolved.command) resolved.command = resolvePluginValue(resolved.command, installPath, dataDir)
  if (Array.isArray(resolved.args)) {
    resolved.args = resolved.args.map(arg => resolvePluginValue(String(arg), installPath, dataDir))
  }
  if (isRecord(resolved.env)) {
    const env: Record<string, string> = {
      CLAUDE_PLUGIN_ROOT: installPath,
      CLAUDE_PLUGIN_DATA: dataDir,
    }
    for (const [key, value] of Object.entries(resolved.env)) {
      env[key] = resolvePluginValue(String(value), installPath, dataDir)
    }
    resolved.env = env
  } else if (type === 'stdio') {
    resolved.env = { CLAUDE_PLUGIN_ROOT: installPath, CLAUDE_PLUGIN_DATA: dataDir }
  }
  if (resolved.url) resolved.url = resolvePluginValue(resolved.url, installPath, dataDir)
  if (isRecord(resolved.headers)) {
    const headers: Record<string, string> = {}
    for (const [key, value] of Object.entries(resolved.headers)) {
      headers[key] = resolvePluginValue(String(value), installPath, dataDir)
    }
    resolved.headers = headers
  }

  if (type === 'stdio' && !resolved.command) return null
  if ((type === 'http' || type === 'sse') && !resolved.url) return null
  return wrapPluginMcpConfig(resolved)
}

function readPluginServerConfigs(installPath: string): Map<string, PersistedMcpServer> {
  const result = new Map<string, PersistedMcpServer>()
  const addFrom = (value: unknown) => {
    const map = isRecord(value) && isRecord(value.mcpServers) ? value.mcpServers : value
    for (const [name, config] of extractServerMap(map)) result.set(name, config)
  }

  const mcpFile = readJsonRecord(join(installPath, '.mcp.json'))
  if (mcpFile) addFrom(mcpFile)

  const manifest = readJsonRecord(join(installPath, '.claude-plugin', 'plugin.json'))
  const spec = manifest?.mcpServers
  if (typeof spec === 'string') {
    const file = readJsonRecord(join(installPath, spec))
    if (file) addFrom(file)
  } else if (Array.isArray(spec)) {
    for (const item of spec) {
      if (typeof item === 'string') {
        const file = readJsonRecord(join(installPath, item))
        if (file) addFrom(file)
      } else if (isRecord(item)) {
        addFrom(item)
      }
    }
  } else if (isRecord(spec)) {
    addFrom(spec)
  }

  return result
}

/**
 * 读取已启用插件里声明的 MCP 服务器（`~/.claude/plugins`）。
 *
 * 这些服务器由引擎按 `plugin:<插件名>:<服务器名>` 自动加载，不在
 * `~/.claude.json` 里。面板要展示它们，Windows 上的 npx 启动也要由宿主
 * 注入一份包装后的同名配置覆盖（见 buildEnabledMcpConfig）。
 */
export function readEnabledPluginMcpEntries(homeDir: string = homedir()): PluginMcpEntry[] {
  const settings = readJsonRecord(join(homeDir, '.claude', 'settings.json'))
  const enabledPlugins = settings && isRecord(settings.enabledPlugins) ? settings.enabledPlugins : null
  if (!enabledPlugins) return []

  const installed = readJsonRecord(join(homeDir, '.claude', 'plugins', 'installed_plugins.json'))
  const plugins = installed && isRecord(installed.plugins) ? installed.plugins : null
  if (!plugins) return []

  const result: PluginMcpEntry[] = []
  for (const [pluginId, rawEntries] of Object.entries(plugins)) {
    if (!(pluginId in enabledPlugins) || enabledPlugins[pluginId] === false) continue

    const entries = Array.isArray(rawEntries) ? rawEntries : [rawEntries]
    const installPath = entries
      .map(entry => (isRecord(entry) && typeof entry.installPath === 'string' ? entry.installPath : null))
      .find((value): value is string => !!value)
    if (!installPath) continue

    const at = pluginId.lastIndexOf('@')
    const pluginName = at > 0 ? pluginId.slice(0, at) : pluginId
    const pluginSource = at > 0 ? pluginId.slice(at + 1) : ''
    const dataDir = join(homeDir, '.claude', 'plugins', 'data', `${pluginName}-${pluginSource}`)

    for (const [serverName, config] of readPluginServerConfigs(installPath)) {
      const resolved = resolvePluginConfig(config, installPath, dataDir)
      if (!resolved) continue
      result.push({
        name: `plugin:${pluginName}:${serverName}`,
        pluginId,
        pluginName,
        pluginSource,
        config: resolved,
      })
    }
  }
  return result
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
  const pluginEntries = new Map(readEnabledPluginMcpEntries(homeDir).map(entry => [entry.name, entry]))
  const names = Array.from(new Set([...user.keys(), ...local.keys(), ...pluginEntries.keys()])).sort()
  const servers: ClaudeMcpServerEntry[] = names.map(name => {
    let scope: ClaudeMcpScope
    let config: PersistedMcpServer
    if (local.has(name)) {
      scope = 'local'
      config = local.get(name) as PersistedMcpServer
    } else if (user.has(name)) {
      scope = 'user'
      config = user.get(name) as PersistedMcpServer
    } else {
      scope = 'plugin'
      config = pluginEntries.get(name)!.config
    }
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
