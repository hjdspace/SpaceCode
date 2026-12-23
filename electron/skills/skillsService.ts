/**
 * Skills Service - Handles skill management and marketplace operations
 */

import { ipcMain, app } from 'electron'
import { join, dirname, basename, resolve, sep } from 'path'
import { readFileSync, readdirSync, statSync, existsSync, writeFileSync, mkdirSync, unlinkSync, renameSync, cpSync, rmSync, mkdtempSync, type Dirent } from 'fs'
import { tmpdir } from 'os'
import { execFile as execFileCallback } from 'child_process'
import { promisify } from 'util'
import { net } from 'electron'

const execFile = promisify(execFileCallback)

import { parseYamlFrontMatter } from '../infra/frontMatter'

// Types
export interface Skill {
  name: string
  description: string
  content: string
  source: 'global' | 'project' | 'plugin' | 'installed' | 'builtin'
  installedSource?: 'agents' | 'claude'
  filePath: string
  /** false when the skill file carries the `.disabled` suffix (hidden from Claude Code). */
  enabled?: boolean
}

const DISABLED_SKILL_SUFFIX = '.disabled'

export interface MarketplaceSkill {
  id: string
  skillId: string
  name: string
  installs: number
  source: string
  isInstalled?: boolean
  installedAt?: string
}

// Constants
const MARKETPLACE_API_URL = 'https://skills.sh/api/search'
const SKILL_MARKETPLACE_CACHE_TIME = 1000 * 60 * 60 // 1 hour

// Cache for marketplace skills
const marketplaceCache = new Map<string, { skills: MarketplaceSkill[]; timestamp: number }>()

/** Pick the repository path that contains the requested Skill markdown file. */
export function selectMarketplaceSkillPath(paths: string[], skillId: string): string | null {
  const normalizedId = skillId.trim().toLowerCase()
  if (!normalizedId) return null

  const normalized = paths
    .map((value) => value.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)

  const skillDirectories = normalized.filter((value) => /(?:^|\/)SKILL\.md$/i.test(value))
  const exactDirectory = skillDirectories.find((value) => {
    const parts = value.split('/')
    return parts.length >= 2 && parts[parts.length - 2].toLowerCase() === normalizedId
  })
  if (exactDirectory) return exactDirectory

  const exactMarkdown = normalized.find((value) => {
    const fileName = value.split('/').pop()?.toLowerCase()
    return fileName === `${normalizedId}.md`
  })
  if (exactMarkdown) return exactMarkdown

  // Whole-repo skills ship SKILL.md at the repository root. Trust it only when
  // it is the only SKILL.md in the tree, so multi-skill repositories never
  // resolve an unknown id to their root file.
  const rootSkillMd = skillDirectories.find((value) => !value.includes('/'))
  return rootSkillMd && skillDirectories.length === 1 ? rootSkillMd : null
}

/**
 * Get the path to global skills directory
 */
function getGlobalSkillsDirs(): string[] {
  return [
    join(app.getPath('home'), '.claude', 'commands'),
    join(app.getPath('home'), '.claude', 'skills')
  ]
}

/**
 * Get the paths to project skills directories
 */
function getProjectSkillsDirs(cwd: string): string[] {
  return [
    join(cwd, '.claude', 'commands'),
    join(cwd, '.claude', 'skills')
  ]
}

/**
 * Claude Code plugin metadata root.
 * CLI-managed plugins are discovered via installed_plugins.json + enabledPlugins,
 * with materialized sources under <root>/cache/{marketplace}/{plugin}/{version}/.
 */
function getGlobalPluginsRoot(): string {
  return join(app.getPath('home'), '.claude', 'plugins')
}

function getInstalledPluginsFilePath(): string {
  return join(getGlobalPluginsRoot(), 'installed_plugins.json')
}

function getKnownMarketplacesFilePath(): string {
  return join(getGlobalPluginsRoot(), 'known_marketplaces.json')
}

function getSettingsPath(scope: 'global' | 'project', cwd?: string): string {
  return scope === 'global'
    ? join(app.getPath('home'), '.claude', 'settings.json')
    : join(cwd || process.cwd(), '.claude', 'settings.json')
}

function sanitizePluginPathSegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9\-_.]/g, '-')
}

function getVersionedPluginCachePath(pluginId: string, version: string): string {
  const [pluginName, marketplaceName = 'unknown'] = pluginId.split('@')
  return join(
    getGlobalPluginsRoot(),
    'cache',
    sanitizePluginPathSegment(marketplaceName),
    sanitizePluginPathSegment(pluginName || pluginId),
    sanitizePluginPathSegment(version)
  )
}

/**
 * installed_plugins.json 的单条安装记录。文件由 Claude Code CLI 写盘，字段跨版本
 * 可能缺失，读取侧一律按可选处理。
 */
interface InstalledPluginEntry {
  scope?: string
  projectPath?: string
  installPath?: string
  version?: string
  installedAt?: string
  lastUpdated?: string
  gitCommitSha?: string
}

/** installed_plugins.json v2 形状：pluginId → 该插件在各 scope / 项目下的安装记录。 */
interface InstalledPluginsFile {
  version: 2
  plugins: Record<string, InstalledPluginEntry[]>
}

/** v1 旧格式里每个 pluginId 只对应一条记录（无 scope / projectPath）。 */
interface LegacyInstalledPluginEntry {
  installPath?: string
  version?: string
  installedAt?: string
  lastUpdated?: string
  gitCommitSha?: string
}

/** `.claude/settings.json` 中本模块读写的部分；其余键原样回写。 */
interface ClaudeSettingsFile {
  enabledPlugins?: Record<string, boolean>
  [key: string]: unknown
}

/** plugin.json 与 marketplace.json 条目里本模块会读的字段（两者按同一形状合并消费）。 */
interface PluginManifest {
  name?: string
  version?: string
  description?: string
  author?: string | { name?: string }
  homepage?: string
  license?: string
  category?: string
  keywords?: string[]
  /** plugin.json 里是技能目录/文件路径列表；marketplace 条目不带。 */
  skills?: string[]
  marketplaceName?: string
  source?: string
}

/** marketplace.json：name + 该市场收录的插件条目。 */
interface MarketplaceFile {
  name?: string
  plugins?: Array<{ name?: string; source?: string }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readJsonFile(filePath: string): unknown {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8'))
  } catch (e) {
    console.error(`Failed to parse JSON file ${filePath}:`, e)
    return null
  }
}

/**
 * 按调用方声明的形状读一份 JSON 文档；非对象（含 null / 数组 / 标量）与解析失败都回 null。
 * type-assertion: 这些文件由 Claude Code CLI 或用户手写，磁盘上无 schema 可依，这里只做
 * 「是不是对象」的下界校验，字段一律按可选读，不做逐项收窄以免改写合法值。
 */
function readJsonDocument<T>(filePath: string): T | null {
  const raw = readJsonFile(filePath)
  return isRecord(raw) ? (raw as T) : null
}

function writeJsonFile(filePath: string, value: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf-8')
}

function readInstalledPluginsFile(): InstalledPluginsFile {
  const raw = readJsonDocument<{ version?: unknown; plugins?: unknown }>(getInstalledPluginsFilePath())
  const plugins = raw?.plugins
  if (!raw || !isRecord(plugins)) return { version: 2, plugins: {} }

  // type-assertion: 磁盘 JSON 无 schema；v2 的每个值是一组安装记录，v1 的每个值是单条记录。
  if (raw.version === 2) {
    return { version: 2, plugins: plugins as Record<string, InstalledPluginEntry[]> }
  }

  const migrated: Record<string, InstalledPluginEntry[]> = {}
  for (const [pluginId, entry] of Object.entries(plugins as Record<string, LegacyInstalledPluginEntry>)) {
    migrated[pluginId] = [{
      scope: 'user',
      installPath: entry.installPath,
      version: entry.version,
      installedAt: entry.installedAt,
      lastUpdated: entry.lastUpdated,
      gitCommitSha: entry.gitCommitSha
    }]
  }
  return { version: 2, plugins: migrated }
}

function addInstalledPluginEntry(
  pluginId: string,
  scope: 'global' | 'project',
  installPath: string,
  version: string,
  cwd?: string
): void {
  const data = readInstalledPluginsFile()
  const now = new Date().toISOString()
  const cliScope = scope === 'global' ? 'user' : 'project'
  const projectPath = scope === 'project' ? (cwd || process.cwd()) : undefined
  const entries = data.plugins[pluginId] || []
  const nextEntry = {
    scope: cliScope,
    ...(projectPath ? { projectPath } : {}),
    installPath,
    version,
    installedAt: now,
    lastUpdated: now
  }
  const existingIndex = entries.findIndex((entry) =>
    entry.scope === cliScope && entry.projectPath === projectPath
  )
  if (existingIndex >= 0) entries[existingIndex] = nextEntry
  else entries.push(nextEntry)
  data.plugins[pluginId] = entries
  writeJsonFile(getInstalledPluginsFilePath(), data)
}

function removeInstalledPluginEntry(pluginId: string, scope: 'global' | 'project', cwd?: string): string[] {
  const data = readInstalledPluginsFile()
  const cliScope = scope === 'global' ? 'user' : 'project'
  const projectPath = scope === 'project' ? (cwd || process.cwd()) : undefined
  const entries = data.plugins[pluginId] || []
  const removedPaths = entries
    .filter((entry) => entry.scope === cliScope && entry.projectPath === projectPath)
    .map((entry) => entry.installPath)
    .filter((installPath): installPath is string => Boolean(installPath))
  const remaining = entries.filter((entry) =>
    !(entry.scope === cliScope && entry.projectPath === projectPath)
  )
  if (remaining.length > 0) data.plugins[pluginId] = remaining
  else delete data.plugins[pluginId]
  writeJsonFile(getInstalledPluginsFilePath(), data)
  return removedPaths
}

function setPluginEnabled(pluginId: string, scope: 'global' | 'project', enabled: boolean | undefined, cwd?: string): void {
  const settingsPath = getSettingsPath(scope, cwd)
  const settings = readJsonDocument<ClaudeSettingsFile>(settingsPath) || {}
  const enabledPlugins = { ...(settings.enabledPlugins || {}) }
  if (enabled === undefined) {
    delete enabledPlugins[pluginId]
  } else {
    enabledPlugins[pluginId] = enabled
  }
  writeJsonFile(settingsPath, { ...settings, enabledPlugins })
}

function readKnownMarketplacesFile(): Record<string, unknown> {
  return readJsonDocument<Record<string, unknown>>(getKnownMarketplacesFilePath()) || {}
}

function addKnownMarketplaceEntry(marketplaceName: string, installLocation: string): void {
  const config = readKnownMarketplacesFile()
  config[marketplaceName] = {
    source: {
      source: 'directory',
      path: installLocation
    },
    installLocation,
    lastUpdated: new Date().toISOString()
  }
  writeJsonFile(getKnownMarketplacesFilePath(), config)
}

function removeKnownMarketplaceEntryIfUnused(marketplaceName: string): void {
  const data = readInstalledPluginsFile()
  const stillInstalled = Object.keys(data.plugins).some(pluginId =>
    pluginId.endsWith(`@${marketplaceName}`)
  )
  if (stillInstalled) return

  const config = readKnownMarketplacesFile()
  delete config[marketplaceName]
  writeJsonFile(getKnownMarketplacesFilePath(), config)
}

function getMarketplaceNameFromPluginId(pluginId: string): string | null {
  const atIndex = pluginId.lastIndexOf('@')
  if (atIndex < 0 || atIndex === pluginId.length - 1) return null
  return pluginId.slice(atIndex + 1)
}

function isInstallPathReferenced(installPath: string): boolean {
  const data = readInstalledPluginsFile()
  return Object.values(data.plugins).some(entries =>
    entries.some((entry) => entry.installPath === installPath)
  )
}

function getPluginIdsForBundleName(bundleName: string): string[] {
  const data = readInstalledPluginsFile()
  return Object.keys(data.plugins).filter(pluginId => pluginId.split('@')[0] === bundleName)
}

function getLocalBundlePluginInfo(bundleDir: string): { name: string; version: string; marketplaceName: string; source: string; manifest: PluginManifest } | null {
  const pluginPath = join(bundleDir, '.claude-plugin', 'plugin.json')
  const marketplacePath = join(bundleDir, '.claude-plugin', 'marketplace.json')
  if (!existsSync(pluginPath) && !existsSync(marketplacePath)) return null

  const pluginManifest = existsSync(pluginPath) ? readJsonDocument<PluginManifest>(pluginPath) : null
  const marketplace = existsSync(marketplacePath) ? readJsonDocument<MarketplaceFile>(marketplacePath) : null
  const marketplacePlugins = marketplace?.plugins
  const marketplaceEntry = Array.isArray(marketplacePlugins)
    ? marketplacePlugins.find((entry) => !pluginManifest?.name || entry.name === pluginManifest.name) || marketplacePlugins[0]
    : null
  const manifest = { ...(pluginManifest || {}), ...(marketplaceEntry || {}) }
  const name = manifest.name || basename(bundleDir)
  return {
    name,
    version: manifest.version || 'unknown',
    marketplaceName: marketplace?.name || manifest.marketplaceName || 'local-skills',
    source: marketplaceEntry?.source || './',
    manifest
  }
}

function resolvePluginSourcePath(bundleDir: string, source: string): string {
  const resolvedBundle = resolve(bundleDir)
  const sourceSuffix = source.replace(/^\.\//, '')
  const resolvedSource = resolve(bundleDir, sourceSuffix || '.')
  if (resolvedSource !== resolvedBundle && !resolvedSource.startsWith(`${resolvedBundle}\\`) && !resolvedSource.startsWith(`${resolvedBundle}/`)) {
    throw new Error(`Plugin source escapes bundle directory: ${source}`)
  }
  return resolvedSource
}

function readPluginSkillsDir(skillsDir: string, pluginName: string): Skill[] {
  if (!existsSync(skillsDir)) return []
  const out: Skill[] = []
  try {
    const skillEntries = readdirSync(skillsDir, { withFileTypes: true })
    for (const entry of skillEntries) {
      const skillDir = join(skillsDir, entry.name)
      if (!entry.isDirectory() && !isDirectoryPath(skillDir)) continue
      out.push(...readPluginSkill(skillDir, pluginName))
    }
  } catch (err) {
    console.error(`[Skills] Failed to read plugin skills dir: ${skillsDir}`, err)
  }
  return out
}

function readPluginSkill(skillDir: string, pluginName: string): Skill[] {
  const filePath = join(skillDir, 'SKILL.md')
  if (!existsSync(filePath)) return []
  try {
    const content = readFileSync(filePath, 'utf-8')
    const fm = parseYamlFrontMatter(content)
    const rawName = fm?.name || basename(skillDir)
    const name = `${pluginName}:${rawName}`
    const description = fm?.description ||
      content.split('\n').find(l => l.trim() && !l.startsWith('#') && !l.startsWith('---'))?.trim() ||
      `Skill: /${name}`
    return [{ name, description, content, source: 'plugin', filePath, installedSource: 'claude', enabled: true }]
  } catch (err) {
    console.error(`[Skills] Failed to read plugin skill: ${filePath}`, err)
    return []
  }
}

function isPluginEntryInScope(entry: InstalledPluginEntry, cwd?: string): boolean {
  if (entry?.scope === 'user') return true
  if (!cwd || (entry?.scope !== 'project' && entry?.scope !== 'local')) return false
  return resolve(entry.projectPath || '') === resolve(cwd)
}

function readEnabledPlugins(cwd?: string): Record<string, boolean> {
  const globalSettings = readJsonDocument<ClaudeSettingsFile>(getSettingsPath('global'))
  const projectSettings = cwd ? readJsonDocument<ClaudeSettingsFile>(getSettingsPath('project', cwd)) : null
  return {
    ...(globalSettings?.enabledPlugins || {}),
    ...(projectSettings?.enabledPlugins || {}),
  }
}

/** Discover the enabled plugin instances that Claude Code records for this cwd. */
function readPluginSkills(cwd?: string): Skill[] {
  const installed = readInstalledPluginsFile()
  const enabledPlugins = readEnabledPlugins(cwd)
  const skills: Skill[] = []

  for (const [pluginId, entries] of Object.entries(installed.plugins)) {
    if (enabledPlugins[pluginId] !== true) continue
    const pluginName = pluginId.split('@')[0]
    const entry = entries.find(candidate => isPluginEntryInScope(candidate, cwd))
    if (!entry?.installPath || !existsSync(entry.installPath)) continue

    const manifest = readJsonDocument<PluginManifest>(join(entry.installPath, '.claude-plugin', 'plugin.json'))
    const rawSkills = manifest?.skills
    const configuredSkills: string[] = Array.isArray(rawSkills)
      ? rawSkills.filter((skillPath): skillPath is string => typeof skillPath === 'string')
      : []
    if (configuredSkills.length > 0) {
      for (const skillPath of configuredSkills) {
        const configuredPath = resolve(entry.installPath, skillPath)
        const discovered = existsSync(join(configuredPath, 'SKILL.md'))
          ? readPluginSkill(configuredPath, pluginName)
          : readPluginSkillsDir(configuredPath, pluginName)
        skills.push(...discovered)
      }
      continue
    }

    for (const skillsDir of [join(entry.installPath, 'skills'), join(entry.installPath, '.claude', 'skills')]) {
      skills.push(...readPluginSkillsDir(skillsDir, pluginName))
    }
  }

  return skills
}

function isDirectoryPath(filePath: string): boolean {
  try {
    return statSync(filePath).isDirectory()
  } catch {
    return false
  }
}

/**
 * Read skills from a directory
 */
function readSkillsFromDir(dirPath: string, source: Skill['source']): Skill[] {
  if (!existsSync(dirPath)) {
    return []
  }

  const skills: Skill[] = []
  try {
    const entries = readdirSync(dirPath, { withFileTypes: true })

    for (const entry of entries) {
      if (entry.isDirectory() || isDirectoryPath(join(dirPath, entry.name))) {
        const skillDir = join(dirPath, entry.name)
        const enabledPath = join(skillDir, 'SKILL.md')
        const disabledPath = `${enabledPath}${DISABLED_SKILL_SUFFIX}`
        const filePath = existsSync(enabledPath)
          ? enabledPath
          : existsSync(disabledPath)
            ? disabledPath
            : null
        if (!filePath) {
          continue
        }
        try {
          const content = readFileSync(filePath, 'utf-8')
          const frontMatter = parseYamlFrontMatter(content)
          const name = frontMatter?.name || entry.name
          const description = frontMatter?.description ||
            content.split('\n').find(line => line.trim() && !line.startsWith('#') && !line.startsWith('---'))?.trim() ||
            `Skill: /${name}`

          skills.push({
            name,
            description,
            content,
            source,
            filePath,
            enabled: filePath === enabledPath
          })
        } catch (err) {
          console.error(`[Skills] Failed to read skill file: ${filePath}`, err)
        }
      } else if (entry.isFile() && (entry.name.endsWith('.md') || entry.name.endsWith(`.md${DISABLED_SKILL_SUFFIX}`))) {
        const filePath = join(dirPath, entry.name)
        const enabled = !entry.name.endsWith(DISABLED_SKILL_SUFFIX)
        try {
          const content = readFileSync(filePath, 'utf-8')
          const frontMatter = parseYamlFrontMatter(content)
          const baseName = entry.name.replace(new RegExp(`\\.md(?:\\${DISABLED_SKILL_SUFFIX})?$`, 'i'), '')
          const name = frontMatter?.name || baseName
          const description = frontMatter?.description ||
            content.split('\n')[0]?.replace(/^#+\s*/, '') ||
            `Skill: /${name}`

          skills.push({
            name,
            description,
            content,
            source,
            filePath,
            enabled
          })
        } catch (err) {
          console.error(`[Skills] Failed to read skill file: ${filePath}`, err)
        }
      }
    }
  } catch (err) {
    console.error(`[Skills] Failed to read skills directory: ${dirPath}`, err)
  }

  return skills
}

/**
 * CLI Engine 内置的 bundled skills（与 engine/src/skills/bundled/index.ts 保持一致）
 * 这些技能编译在 CLI 二进制中，无需磁盘上的 .md 文件
 */
function getEngineRoot(): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, 'engine')
  }
  return join(__dirname, '../engine')
}

function getSkillsLibRoot(): string {
  if (app.isPackaged) {
    const primaryPath = join(process.resourcesPath, 'skills-lib')

    const fallbackPaths = [
      primaryPath,
      join(__dirname, '../resources/skills-lib'),
      join(app.getAppPath(), '..', 'resources', 'skills-lib'),
    ]

    for (const candidate of fallbackPaths) {
      if (existsSync(candidate)) {
        return candidate
      }
    }

    // If none exist, still return primary path (will fail later with clear error)
    console.warn(`[LocalLibrary] No resources/skills-lib found, using primary: ${primaryPath}`)
    return primaryPath
  }

  return join(__dirname, '../resources/skills-lib')
}

function resolveLocalLibPath(dirPath: string): string {
  // Support both 'resources/skills-lib' (new) and 'skills-lib' (legacy) prefixes
  const BUILTIN_PREFIXES = ['resources/skills-lib', 'skills-lib']
  for (const prefix of BUILTIN_PREFIXES) {
    if (dirPath.startsWith(prefix)) {
      const suffix = dirPath === prefix ? '' : dirPath.slice(prefix.length).replace(/^\//, '')
      return suffix ? join(getSkillsLibRoot(), suffix) : getSkillsLibRoot()
    }
  }
  return dirPath
}

function getBundledSkillContent(name: string, description: string): string {
  const skillMdPath = join(getEngineRoot(), 'src/skills/bundled', name, 'SKILL.md')
  if (existsSync(skillMdPath)) {
    try {
      const content = readFileSync(skillMdPath, 'utf-8').trim()
      if (content && content !== '# Skill') {
        return content
      }
    } catch (err) {
      console.error(`[Skills] Failed to read bundled skill file: ${skillMdPath}`, err)
    }
  }

  return `# /${name}

${description}

> Built-in CLI skill (read-only). This skill is bundled with Claude Code and cannot be edited or deleted.`
}

export const BUNDLED_SKILLS: Array<{ name: string; description: string }> = [
  { name: 'update-config', description: 'Update Claude Code configuration' },
  { name: 'keybindings-help', description: 'Show keyboard shortcuts help' },
  { name: 'verify', description: 'Verify implementation against requirements' },
  { name: 'debug', description: 'Debug issues with systematic analysis' },
  { name: 'lorem-ipsum', description: 'Generate lorem ipsum placeholder text' },
  { name: 'skillify', description: 'Convert a workflow into a reusable skill' },
  { name: 'remember', description: 'Remember context for future conversations' },
  { name: 'simplify', description: 'Simplify complex code or explanations' },
  { name: 'batch', description: 'Process multiple items in batch operations' },
  { name: 'stuck', description: 'Get unstuck when progress is blocked' },
  { name: 'loop', description: 'Iterate on a task until completion' },
  { name: 'cron-list', description: 'List scheduled cron jobs' },
  { name: 'cron-delete', description: 'Delete a cron job' },
  { name: 'dream', description: 'Generate creative ideas or solutions' },
  { name: 'hunter', description: 'Review code artifacts for quality (requires REVIEW_ARTIFACT)' },
  { name: 'schedule-remote-agents', description: 'Schedule remote agent triggers (requires AGENT_TRIGGERS_REMOTE)' },
  { name: 'claude-api', description: 'Build Claude API applications (requires BUILDING_CLAUDE_APPS)' },
  { name: 'claude-in-chrome', description: 'Use Claude in Chrome browser (when enabled)' },
  { name: 'run-skill-generator', description: 'Generate new skills from examples (requires RUN_SKILL_GENERATOR)' },
]

/**
 * Default marketplace skills - used when online marketplace is not available
 */
const DEFAULT_MARKETPLACE_SKILLS: MarketplaceSkill[] = [
  {
    id: 'skill-001',
    skillId: 'web-search',
    name: 'web-search',
    installs: 1250,
    source: 'anthropics/skills/web-search.md'
  },
  {
    id: 'skill-002',
    skillId: 'git-expert',
    name: 'git-expert',
    installs: 890,
    source: 'anthropics/skills/git-expert.md'
  },
  {
    id: 'skill-003',
    skillId: 'code-reviewer',
    name: 'code-reviewer',
    installs: 2100,
    source: 'anthropics/skills/code-reviewer.md'
  },
  {
    id: 'skill-004',
    skillId: 'test-writer',
    name: 'test-writer',
    installs: 650,
    source: 'anthropics/skills/test-writer.md'
  },
  {
    id: 'skill-005',
    skillId: 'doc-generator',
    name: 'doc-generator',
    installs: 430,
    source: 'anthropics/skills/doc-generator.md'
  }
]

interface MarketplaceFetchResult {
  skills: MarketplaceSkill[]
  /** True when the live API could not be reached and the bundled sample list is returned. */
  fallback?: boolean
}

/**
 * Fetch marketplace skills from skills.sh API or cache.
 * Fallback defaults are intentionally NOT cached so a transient network failure
 * does not pin the UI to the 5 built-in samples for an hour.
 */
async function fetchMarketplaceSkills(query: string = 'skill'): Promise<MarketplaceFetchResult> {
  const normalizedQuery = query.trim() || 'skill'
  const cached = marketplaceCache.get(normalizedQuery)
  if (cached && Date.now() - cached.timestamp < SKILL_MARKETPLACE_CACHE_TIME) {
    return { skills: cached.skills }
  }

  try {
    const url = `${MARKETPLACE_API_URL}?q=${encodeURIComponent(normalizedQuery)}&limit=200`
    const response = await net.fetch(url, {
      method: 'GET',
      headers: {
        'Accept': 'application/json'
      }
    })

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${response.statusText}`)
    }

    const text = await response.text()
    const data = JSON.parse(text)

    // The API returns skills in the 'skills' array
    if (data.skills && Array.isArray(data.skills)) {
      marketplaceCache.set(normalizedQuery, {
        skills: data.skills,
        timestamp: Date.now()
      })
      return { skills: data.skills }
    }

    return { skills: [] }
  } catch (err) {
    console.log('[Skills] Online marketplace not available, using default skills list:', err)
    return { skills: DEFAULT_MARKETPLACE_SKILLS, fallback: true }
  }
}

async function resolveMarketplaceSkillUrl(source: string, skillId: string): Promise<string | null> {
  const headers = { 'User-Agent': 'SpaceCode', 'Accept': 'application/vnd.github+json' }
  const branches = ['main', 'master']
  const directPaths = [
    ...branches.flatMap((branch) => [
      `${branch}/plugins/plugin-dev/skills/${skillId}/SKILL.md`,
      `${branch}/plugins/plugin-dev/skills/${skillId}.md`,
      `${branch}/skills/${skillId}.md`,
      `${branch}/skills/${skillId}/SKILL.md`,
      `${branch}/${skillId}.md`,
      `${branch}/${skillId}/SKILL.md`,
    ]),
  ]

  for (const repositoryPath of directPaths) {
    const url = `https://raw.githubusercontent.com/${source}/${repositoryPath}`
    try {
      const response = await net.fetch(url, { method: 'GET', headers })
      if (response.ok) return url
    } catch {
      // Try the repository tree fallback below.
    }
  }

  try {
    const repositoryResponse = await net.fetch(`https://api.github.com/repos/${source}`, { method: 'GET', headers })
    if (!repositoryResponse.ok) return null
    const repository = await repositoryResponse.json() as { default_branch?: string }
    const branch = repository.default_branch || 'main'
    const treeResponse = await net.fetch(
      `https://api.github.com/repos/${source}/git/trees/${encodeURIComponent(branch)}?recursive=1`,
      { method: 'GET', headers },
    )
    if (!treeResponse.ok) return null
    const tree = await treeResponse.json() as { tree?: Array<{ path?: string; type?: string }> }
    const skillPath = selectMarketplaceSkillPath(
      (tree.tree ?? []).filter((entry) => entry.type === 'blob' && entry.path).map((entry) => entry.path!),
      skillId,
    )
    return skillPath ? `https://raw.githubusercontent.com/${source}/${branch}/${skillPath}` : null
  } catch {
    return null
  }
}

/**
 * Parse a raw.githubusercontent URL that points at the repository-root SKILL.md.
 * A root SKILL.md means the whole repository is one skill, so installing only
 * that single file would miss the sibling scripts it depends on.
 */
function parseRootSkillResolution(url: string): { source: string; branch: string } | null {
  const match = /^https:\/\/raw\.githubusercontent\.com\/([^/]+\/[^/]+)\/([^/]+)\/SKILL\.md$/.exec(url)
  return match ? { source: match[1], branch: match[2] } : null
}

async function installRepositoryArchive(
  repo: { source: string; branch: string },
  targetDir: string,
  logs: string[],
): Promise<void> {
  const archiveUrl = `https://codeload.github.com/${repo.source}/tar.gz/refs/heads/${repo.branch}`
  logs.push(`Downloading repository archive: ${archiveUrl}`)
  const response = await net.fetch(archiveUrl, { method: 'GET', headers: { 'User-Agent': 'SpaceCode' } })
  if (!response.ok) {
    throw new Error(`Failed to download repository archive: HTTP ${response.status}`)
  }
  const tempDir = mkdtempSync(join(tmpdir(), 'spacecode-skill-'))
  const archivePath = join(tempDir, 'repository.tar.gz')
  try {
    writeFileSync(archivePath, Buffer.from(await response.arrayBuffer()))
    logs.push(`Extracting repository archive to: ${targetDir}`)
    await execFile('tar', ['-xzf', archivePath, '-C', targetDir, '--strip-components=1'])
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

/**
 * Check if a skill is installed
 */
function isSkillInstalled(skillName: string, globalSkills: Skill[]): boolean {
  return globalSkills.some(s => s.name.toLowerCase() === skillName.toLowerCase())
}

function getSkillInstallPath(targetDir: string, skillName: string): string {
  return join(targetDir, skillName, 'SKILL.md')
}

function removeInstalledSkillFromDir(dirPath: string, skillName: string): boolean {
  const skillDir = join(dirPath, skillName)
  const skillFile = join(skillDir, 'SKILL.md')
  const legacyFile = join(dirPath, `${skillName}.md`)
  let removed = false

  if (existsSync(skillFile)) {
    rmSync(skillDir, { recursive: true, force: true })
    removed = true
  }

  if (existsSync(legacyFile)) {
    unlinkSync(legacyFile)
    removed = true
  }

  return removed
}

function deleteSkillPath(filePath: string): void {
  if (!existsSync(filePath)) {
    return
  }

  if (basename(filePath) === 'SKILL.md') {
    rmSync(dirname(filePath), { recursive: true, force: true })
    return
  }

  unlinkSync(filePath)
}

/**
 * Register all skills-related IPC handlers
 */
export function registerSkillsIPCHandlers(): void {
  // Get all skills (global and project)
  ipcMain.handle('skills:getSkills', async (_event, cwd?: string) => {
    try {
      const globalDirs = getGlobalSkillsDirs()
      const globalSkills = globalDirs.flatMap(dir => readSkillsFromDir(dir, 'global'))

      const projectSkills = cwd ? getProjectSkillsDirs(cwd).flatMap(dir => readSkillsFromDir(dir, 'project')) : []

      const pluginSkills = readPluginSkills(cwd)

      // Combine and deduplicate
      const allSkills = [...globalSkills, ...projectSkills, ...pluginSkills]

      return { skills: allSkills }
    } catch (err) {
      console.error('[Skills] Failed to get skills:', err)
      return { skills: [] }
    }
  })

  // Get bundled skills (built into CLI engine binary)
  ipcMain.handle('skills:getBundledSkills', async () => {
    const skills: Skill[] = BUNDLED_SKILLS.map(({ name, description }) => ({
      name,
      description,
      content: getBundledSkillContent(name, description),
      source: 'builtin' as const,
      filePath: `builtin://${name}`,
      enabled: true,
    }))
    return { skills }
  })

  // Create a new skill
  ipcMain.handle('skills:createSkill', async (_event, name: string, scope: 'global' | 'project', content: string, cwd?: string) => {
    try {
      const dirPath = scope === 'global' ? getGlobalSkillsDirs()[0] : getProjectSkillsDirs(cwd || process.cwd())[0]

      if (!existsSync(dirPath)) {
        mkdirSync(dirPath, { recursive: true })
      }

      const filePath = getSkillInstallPath(dirPath, name)
      mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, content, 'utf-8')

      const skill: Skill = {
        name,
        description: content.split('\n')[0]?.replace(/^#+\s*/, '') || `Skill: /${name}`,
        content,
        source: scope,
        filePath
      }

      return { skill }
    } catch (err) {
      console.error('[Skills] Failed to create skill:', err)
      throw err
    }
  })

  // Save/update a skill
  ipcMain.handle('skills:saveSkill', async (_event, skill: Skill, content: string) => {
    if (skill.source === 'builtin') {
      throw new Error('Built-in skills cannot be modified')
    }
    try {
      writeFileSync(skill.filePath, content, 'utf-8')

      const updatedSkill: Skill = {
        ...skill,
        content,
        description: content.split('\n')[0]?.replace(/^#+\s*/, '') || skill.description
      }

      return { skill: updatedSkill }
    } catch (err) {
      console.error('[Skills] Failed to save skill:', err)
      throw err
    }
  })

  // Enable / disable a disk-backed skill by toggling the `.disabled` suffix.
  // Claude Code only loads `*.md` / `SKILL.md`, so the suffix hides the skill
  // from the engine without deleting it; the UI keeps listing it as disabled.
  ipcMain.handle('skills:setSkillEnabled', async (_event, filePath: string, enabled: boolean, cwd?: string) => {
    if (!filePath || filePath.startsWith('builtin://')) {
      throw new Error('Built-in skills cannot be disabled')
    }
    const allowedDirs = [
      ...getGlobalSkillsDirs(),
      ...(cwd ? getProjectSkillsDirs(cwd) : []),
    ]
    const resolvedFile = resolve(filePath)
    const withinManagedDir = allowedDirs.some((dir) => {
      const resolvedDir = resolve(dir)
      return resolvedFile === resolvedDir || resolvedFile.startsWith(`${resolvedDir}${sep}`)
    })
    if (!withinManagedDir) {
      throw new Error('Skill file is outside managed skill directories')
    }

    const isDisabled = resolvedFile.endsWith(DISABLED_SKILL_SUFFIX)
    const target = enabled
      ? isDisabled ? resolvedFile.slice(0, -DISABLED_SKILL_SUFFIX.length) : resolvedFile
      : isDisabled ? resolvedFile : `${resolvedFile}${DISABLED_SKILL_SUFFIX}`

    if (target !== resolvedFile) {
      if (!existsSync(resolvedFile)) {
        throw new Error(`Skill file not found: ${filePath}`)
      }
      if (existsSync(target)) {
        throw new Error(`Skill target already exists: ${target}`)
      }
      renameSync(resolvedFile, target)
    }
    return { success: true, filePath: target, enabled: Boolean(enabled) }
  })

  // Delete a skill
  ipcMain.handle('skills:deleteSkill', async (_event, filePath: string) => {
    if (filePath.startsWith('builtin://')) {
      throw new Error('Built-in skills cannot be deleted')
    }
    try {
      deleteSkillPath(filePath)
      return { success: true }
    } catch (err) {
      console.error('[Skills] Failed to delete skill:', err)
      throw err
    }
  })

  // Search marketplace skills
  ipcMain.handle('skills:searchMarketplace', async (_event, query: string) => {
    try {
      // Use the query parameter to fetch from API, default to the full skill index.
      const searchQuery = query && query.trim() ? query.trim() : 'skill'
      const { skills: marketplaceSkills, fallback } = await fetchMarketplaceSkills(searchQuery)
      const globalDirs = getGlobalSkillsDirs()
      const globalSkills = globalDirs.flatMap(dir => readSkillsFromDir(dir, 'global'))

      // Filter by query if provided (for local filtering on top of API results)
      let filtered = marketplaceSkills
      if (query && query.trim()) {
        const lowerQuery = query.toLowerCase()
        filtered = marketplaceSkills.filter(s =>
          s.name.toLowerCase().includes(lowerQuery) ||
          s.source.toLowerCase().includes(lowerQuery)
        )
      }

      // Check installation status
      const withStatus = filtered.map(s => ({
        ...s,
        isInstalled: isSkillInstalled(s.name, globalSkills)
      }))

      return fallback ? { skills: withStatus, fallback: true } : { skills: withStatus }
    } catch (err) {
      console.error('[Skills] Failed to search marketplace:', err)
      return { skills: [] }
    }
  })

  // Install a marketplace skill
  ipcMain.handle('skills:installMarketplaceSkill', async (_event, source: string, skillId: string, global: boolean = true, cwd?: string) => {
    const logs: string[] = []
    
    try {
      // Fetch the skill content from the marketplace
      // The source format is "owner/repo" and skillId is the specific skill file name
      // Build the GitHub raw URL for the skill
      let readmeUrl: string
      
      logs.push(`Installing skill: ${skillId}`)
      logs.push(`Source: ${source}`)
      logs.push(`Scope: ${global ? 'global' : 'project'}`)
      
      if (source.startsWith('http')) {
        // Full URL provided, convert to raw URL
        readmeUrl = source.replace('github.com', 'raw.githubusercontent.com').replace('/blob/', '/')
        logs.push(`Using provided URL: ${readmeUrl}`)
      } else {
        // Path format: owner/repo/skillId or owner/repo
        // Need to construct the full path to the skill file
        // The skill file is typically at: owner/repo/skills/{skillId}.md or owner/repo/{skillId}.md
        
        logs.push(`Resolving skill file from GitHub: ${source}`)
        
        logs.push('Searching for skill file in the repository...')
        const foundUrl = await resolveMarketplaceSkillUrl(source, skillId)
        const rootSkillRepo = foundUrl ? parseRootSkillResolution(foundUrl) : null
        if (rootSkillRepo) {
          logs.push(`✓ Found root SKILL.md at: ${foundUrl}`)
          const skillsDir = global ? getGlobalSkillsDirs()[1] : getProjectSkillsDirs(cwd || process.cwd())[1]
          const dirPath = join(skillsDir, skillId)
          logs.push(`Target directory: ${dirPath}`)
          if (!existsSync(dirPath)) {
            logs.push(`Creating directory: ${dirPath}`)
            mkdirSync(dirPath, { recursive: true })
          } else {
            logs.push(`Replacing existing directory: ${dirPath}`)
            rmSync(dirPath, { recursive: true, force: true })
            mkdirSync(dirPath, { recursive: true })
          }
          try {
            await installRepositoryArchive(rootSkillRepo, dirPath, logs)
          } catch (err) {
            rmSync(dirPath, { recursive: true, force: true })
            throw err
          }
          logs.push(`✓ Successfully installed ${skillId} to ${dirPath}`)
          return { success: true, skillName: skillId, installPath: dirPath, logs }
        }

        let content: string | null = null
        if (foundUrl) {
          const response = await net.fetch(foundUrl, {
            method: 'GET',
            headers: { 'User-Agent': 'SpaceCode' },
          })
          if (response.ok) {
            content = await response.text()
            logs.push(`✓ Found skill file at: ${foundUrl}`)
          }
        }

        if (!content) {
          throw new Error(`Could not find skill file for ${skillId} in ${source}`)
        }
        
        const dirPath = global ? getGlobalSkillsDirs()[1] : getProjectSkillsDirs(cwd || process.cwd())[1]
        
        logs.push(`Target directory: ${dirPath}`)

        if (!existsSync(dirPath)) {
          logs.push(`Creating directory: ${dirPath}`)
          mkdirSync(dirPath, { recursive: true })
        }

        const filePath = getSkillInstallPath(dirPath, skillId)
        mkdirSync(dirname(filePath), { recursive: true })
        logs.push(`Writing skill file: ${filePath}`)
        writeFileSync(filePath, content, 'utf-8')
        logs.push(`✓ Successfully installed ${skillId} to ${filePath}`)

        return { success: true, skillName: skillId, installPath: dirname(filePath), logs }
      }

      // If we have a full URL, fetch it directly
      logs.push(`Fetching from: ${readmeUrl}`)
      const response = await net.fetch(readmeUrl, {
        method: 'GET',
        headers: {
          'User-Agent': 'Claude-Code-Desktop'
        }
      })

      if (!response.ok) {
        throw new Error(`Failed to fetch skill: HTTP ${response.status}`)
      }

      const content = await response.text()
      logs.push(`✓ Downloaded skill content (${content.length} bytes)`)

      // Use skillId as the file name
      const skillName = skillId || source.split('/').pop()?.replace('.md', '') || 'unknown'
      const dirPath = global ? getGlobalSkillsDirs()[1] : getProjectSkillsDirs(cwd || process.cwd())[1]
      
      logs.push(`Target directory: ${dirPath}`)

      if (!existsSync(dirPath)) {
        logs.push(`Creating directory: ${dirPath}`)
        mkdirSync(dirPath, { recursive: true })
      }

      const filePath = getSkillInstallPath(dirPath, skillName)
      mkdirSync(dirname(filePath), { recursive: true })
      logs.push(`Writing skill file: ${filePath}`)
      writeFileSync(filePath, content, 'utf-8')
      logs.push(`✓ Successfully installed ${skillName} to ${filePath}`)

      return { success: true, skillName, installPath: dirname(filePath), logs }
    } catch (err) {
      console.error('[Skills] Failed to install marketplace skill:', err)
      logs.push(`✗ Error: ${(err as Error).message}`)
      return { success: false, error: (err as Error).message, logs }
    }
  })

  // Uninstall a marketplace skill
  ipcMain.handle('skills:uninstallMarketplaceSkill', async (_event, skillName: string, global: boolean = true, cwd?: string) => {
    try {
      const dirs = global ? getGlobalSkillsDirs() : getProjectSkillsDirs(cwd || process.cwd())
      let removed = false
      for (const dirPath of dirs) {
        removed = removeInstalledSkillFromDir(dirPath, skillName) || removed
      }
      if (!removed) {
        throw new Error(`Skill '${skillName}' is not installed`)
      }

      return { success: true }
    } catch (err) {
      console.error('[Skills] Failed to uninstall marketplace skill:', err)
      throw err
    }
  })

  // Fetch marketplace skill readme
  ipcMain.handle('skills:fetchMarketplaceReadme', async (_event, source: string, skillId: string) => {
    try {
      // Build full GitHub raw URL if source is a path like "owner/repo"
      // The skillId is used to construct the full path to the skill file
      let readmeUrl: string
      if (source.startsWith('http')) {
        // Full URL provided, convert to raw URL
        readmeUrl = source.replace('github.com', 'raw.githubusercontent.com').replace('/blob/', '/')
      } else {
        const resolvedUrl = await resolveMarketplaceSkillUrl(source, skillId)
        if (!resolvedUrl) {
          console.error(`[Skills] Could not find readme for ${skillId} in ${source}`)
          return { content: null }
        }
        readmeUrl = resolvedUrl
      }

      // If we have a full URL, fetch it directly
      const response = await net.fetch(readmeUrl, {
        method: 'GET',
        headers: {
          'User-Agent': 'Claude-Code-Desktop'
        }
      })

      if (!response.ok) {
        throw new Error(`Failed to fetch readme: HTTP ${response.status}`)
      }

      const content = await response.text()
      return { content }
    } catch (err) {
      console.error('[Skills] Failed to fetch marketplace readme:', err)
      return { content: null }
    }
  })

  ipcMain.handle('skills:discoverDynamicSkills', async (_event, filePaths: string[], cwd: string) => {
    try {
      const { dirname, join: pathJoin } = require('path')
      const { existsSync: exSync } = require('fs')
      const discoveredSkills: Skill[] = []
      const seenDirs = new Set<string>()

      for (const fp of filePaths) {
        let currentDir = dirname(fp)
        while (currentDir.length > 1 && currentDir.startsWith(cwd)) {
          const skillDir = pathJoin(currentDir, '.claude', 'skills')
          if (!seenDirs.has(skillDir)) {
            seenDirs.add(skillDir)
            if (exSync(skillDir)) {
              const skills = readSkillsFromDir(skillDir, 'project')
              discoveredSkills.push(...skills)
            }
          }
          currentDir = dirname(currentDir)
        }
      }

      return { skills: discoveredSkills }
    } catch (err) {
      console.error('[Skills] Failed to discover dynamic skills:', err)
      return { skills: [] }
    }
  })

  ipcMain.handle('skills:getConditionalSkills', async (_event, cwd: string) => {
    try {
      const allSkillDirs = [
        ...getGlobalSkillsDirs(),
        ...(cwd ? getProjectSkillsDirs(cwd) : []),
      ]

      const conditionalSkills: Array<Skill & { paths?: string[] }> = []
      for (const dir of allSkillDirs) {
        if (!existsSync(dir)) continue
        const entries = readdirSync(dir, { withFileTypes: true })
        for (const entry of entries) {
          if (!entry.isDirectory()) continue
          const skillFile = join(dir, entry.name, 'SKILL.md')
          if (!existsSync(skillFile)) continue
          try {
            const content = readFileSync(skillFile, 'utf-8')
            const fm = parseYamlFrontMatter(content)
            if (fm?.paths && Array.isArray(fm.paths) && fm.paths.length > 0) {
              const name = fm.name || entry.name
              const description = fm.description ||
                content.split('\n').find(l => l.trim() && !l.startsWith('#') && !l.startsWith('---'))?.trim() ||
                `Skill: /${name}`
              conditionalSkills.push({
                name,
                description,
                content,
                source: dir.includes(app.getPath('home')) ? 'global' : 'project',
                filePath: skillFile,
                paths: fm.paths,
              })
            }
          } catch {
            // skip
          }
        }
      }

      return { skills: conditionalSkills }
    } catch (err) {
      console.error('[Skills] Failed to get conditional skills:', err)
      return { skills: [] }
    }
  })

  console.log('[Skills] IPC handlers registered')
}

// ==================== Local Library Functions ====================

interface LocalSkill {
  name: string
  description: string
  content: string
  category: string
  tags?: string[]
  sourceDir: string
  skillPath: string
  isInstalled: boolean
  installedScope?: 'global' | 'project'
  installedAt?: Date
  bundleId?: string
  bundleName?: string
  packId?: string
  packName?: string
  packCategory?: string
}

/**
 * 内置技能包 —— 目录结构为 <packDir>/skills/<category>/<skill>/SKILL.md 的两层分组结构
 * （例如 resources/skills-lib/matt-skills），与需要 .claude-plugin 清单的 plugin bundle 区分。
 */
interface LocalSkillPack {
  id: string                 // packDir absolute path
  name: string               // 目录名
  description?: string
  category: string           // 推断出的分类 id（与 LocalSkill.category 同一体系）
  packDir: string            // absolute path
  categories: Array<{ name: string; skillCount: number }>
  skillCount: number
  installedCount: number
}

interface LocalSkillBundle {
  id: string                 // bundleDir absolute path
  name: string               // plugin.json.name
  version?: string
  description?: string
  author?: string
  homepage?: string
  license?: string
  keywords?: string[]
  category: string           // 推断出的分类 id（与 LocalSkill.category 同一体系）
  bundleDir: string          // absolute path
  hasHooks: boolean
  hasCommands: boolean
  hasAgents: boolean
  skillCount: number
  isInstalled: boolean
  installedScope?: 'global' | 'project' | 'mixed'
}

const getCustomDirsFile = () => join(app.getPath('userData'), 'custom-skill-dirs.json')

function loadCustomDirsFromFile(): string[] {
  try {
    const customDirsFile = getCustomDirsFile()
    if (existsSync(customDirsFile)) {
      const content = readFileSync(customDirsFile, 'utf-8')
      return JSON.parse(content)
    }
  } catch (err) {
    console.error('[LocalLibrary] Failed to load custom directories from file:', err)
  }
  return []
}

function saveCustomDirsToFile(directories: string[]): void {
  try {
    writeFileSync(getCustomDirsFile(), JSON.stringify(directories, null, 2), 'utf-8')
  } catch (err) {
    console.error('[LocalLibrary] Failed to save custom directories to file:', err)
    throw err
  }
}

/**
 * 分类覆盖表 —— 按技能名 / Bundle 名强制指定分类，优先级最高。
 * 避免依赖关键词推断（inferCategory）导致的误分类，且不修改第三方技能文件，
 * 技能更新后分类不会丢失。键为 SKILL.md frontmatter 的 name 或 plugin.json 的 name。
 */
const CATEGORY_OVERRIDES: Record<string, string> = {
  // AI/机器学习：约束 AI 行为、AI 工作流、LLM/MCP 技术相关
  'caveman': 'ai-ml',
  'planning-with-files': 'ai-ml',
  'superpowers': 'ai-ml',
  'claude-api': 'ai-ml',
  'mcp-builder': 'ai-ml',
  'grill-with-docs': 'ai-ml',
  'grill-me': 'ai-ml',
  'handoff': 'ai-ml',
  'skill-creator': 'ai-ml',
  'write-a-skill': 'ai-ml',
  'setup-matt-pocock-skills': 'ai-ml',
  'karpathy-guidelines': 'ai-ml',

  // 前端设计：UI/UX、前端代码、设计工具
  'ui-ux-pro-max': 'frontend-design',
  'theme-factory': 'frontend-design',
  'frontend-design': 'frontend-design',
  'impeccable': 'frontend-design',
  'web-artifacts-builder': 'frontend-design',
  'frontend-code-review': 'frontend-design',
  'huashu-design': 'frontend-design',
  'prototype': 'frontend-design',
  'brand-guidelines': 'frontend-design',

  // 开发工具：测试、调试、架构、工程流程
  'webapp-testing': 'development',
  'diagnose': 'development',
  'tdd': 'development',
  'improve-codebase-architecture': 'development',
  'zoom-out': 'development',
  'setup-pre-commit': 'development',
  'triage': 'development',
  'to-prd': 'development',
  'to-issues': 'development',
  'doc-coauthoring': 'development',

  // 办公文档
  'docx': 'office',
  'pptx': 'office',
  'xlsx': 'office',
  'pdf': 'office',
  'guizang-ppt-skill': 'office',
  'html-ppt': 'office',
  'officecli': 'office',
  'officecli-docx': 'office',
  'officecli-pptx': 'office',
  'officecli-xlsx': 'office',
  'officecli-academic-paper': 'office',
  'officecli-data-dashboard': 'office',
  'officecli-financial-model': 'office',
  'officecli-pitch-deck': 'office',
  'officecli-word-form': 'office',
  'morph-ppt': 'office',
  'morph-ppt-3d': 'office',

  // 创意/艺术
  'canvas-design': 'creative',
  'algorithmic-art': 'creative',
  'slack-gif-creator': 'creative',

  // 沟通协作
  'internal-comms': 'communication',
}

/**
 * 技能包分类覆盖表 —— 按包目录名强制指定包级分类，优先级最高，不修改第三方技能文件。
 * berkshire 是金融投资类技能包；matt-skills 是开发流程类技能包。
 */
const PACK_CATEGORY_OVERRIDES: Record<string, string> = {
  'berkshire': 'finance',
  'matt-skills': 'development',
}

/**
 * 推断技能包的分类。覆盖表优先，其余按子技能分类众数回退，空包归 other。
 */
function resolvePackCategory(packName: string, skills: LocalSkill[]): string {
  if (PACK_CATEGORY_OVERRIDES[packName]) {
    return PACK_CATEGORY_OVERRIDES[packName]
  }
  const counts: Record<string, number> = {}
  for (const skill of skills) {
    counts[skill.category] = (counts[skill.category] || 0) + 1
  }
  const top = Object.entries(counts).sort((a, b) => b[1] - a[1])[0]
  return top ? top[0] : 'other'
}

function inferCategory(skillPath: string, content: string): string {
  const frontMatter = parseYamlFrontMatter(content)

  if (frontMatter?.category) {
    return frontMatter.category.toLowerCase().replace(/[\s_]+/g, '-')
  }

  const dirName = dirname(skillPath).split(/[\\/]/).pop()?.toLowerCase() || ''
  const categoryMap: Record<string, string> = {
    'frontend': 'frontend-design',
    'ui': 'frontend-design',
    'design': 'frontend-design',
    'css': 'frontend-design',
    'office': 'office',
    'document': 'office',
    'excel': 'office',
    'word': 'office',
    'dev': 'development',
    'code': 'development',
    'programming': 'development',
    'api': 'development',
    'ai': 'ai-ml',
    'ml': 'ai-ml',
    'machine-learning': 'ai-ml',
    'nlp': 'ai-ml',
    'devops': 'devops',
    'docker': 'devops',
    'kubernetes': 'devops',
    'ci': 'devops',
    'creative': 'creative',
    'art': 'creative',
    'image': 'creative',
    'communication': 'communication',
    'chat': 'communication',
    'email': 'communication'
  }

  if (categoryMap[dirName]) {
    return categoryMap[dirName]
  }

  const lowerContent = content.toLowerCase()
  const keywordPatterns: Array<{ pattern: RegExp; category: string }> = [
    { pattern: /react|vue|angular|css|scss|tailwind|frontend/i, category: 'frontend-design' },
    { pattern: /excel|word|powerpoint|office|document|pdf/i, category: 'office' },
    { pattern: /api|rest|graphql|database|sql|backend/i, category: 'development' },
    { pattern: /machine.?learning|deep.?learning|neural|nlp|gpt|llm|ai/i, category: 'ai-ml' },
    { pattern: /docker|kubernetes|ci.?cd|deploy|pipeline/i, category: 'devops' },
    { pattern: /design|ui|ux|figma|sketch|creative|art/i, category: 'creative' },
    { pattern: /slack|discord|email|notification|chat|message/i, category: 'communication' }
  ]

  for (const { pattern, category } of keywordPatterns) {
    if (pattern.test(lowerContent)) {
      return category
    }
  }

  return 'other'
}

/**
 * 推断 bundle 的分类。三级回退策略：
 * 1. manifest 显式声明的 category 字段
 * 2. 子技能分类的众数（最能反映 bundle 实际用途）
 * 3. 由 bundle 元信息（name/description/keywords）走 inferCategory 兜底
 */
function inferBundleCategory(
  manifest: PluginManifest,
  bundleDir: string,
  childSkills: LocalSkill[]
): string {
  const bundleName: string = manifest.name || basename(bundleDir)

  // 0. 覆盖表优先（集中维护，不依赖关键词推断）
  if (CATEGORY_OVERRIDES[bundleName]) {
    return CATEGORY_OVERRIDES[bundleName]
  }

  // 1. manifest 显式声明的 category 字段
  if (typeof manifest.category === 'string' && manifest.category.trim()) {
    return manifest.category.toLowerCase().replace(/[\s_]+/g, '-')
  }

  // 2. 子技能分类众数（最能反映 bundle 实际用途）
  if (childSkills.length > 0) {
    const counts: Record<string, number> = {}
    for (const s of childSkills) {
      counts[s.category] = (counts[s.category] || 0) + 1
    }
    return Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0]
  }

  // 3. 由 bundle 元信息走 inferCategory 兜底
  const name = manifest.name || basename(bundleDir)
  const pseudoContent = [name, manifest.description || '', ...(Array.isArray(manifest.keywords) ? manifest.keywords : [])].join('\n')
  return inferCategory(bundleDir, pseudoContent)
}

let installedSkillNameCache: { cwd: string; names: Set<string> } | null = null

/** Build the installed-skill name set once per scan (avoids re-reading dirs per library skill). */
function collectInstalledSkillNames(cwd?: string): Set<string> {
  const names = new Set<string>()
  const add = (skill: Skill) => {
    names.add(skill.name.toLowerCase())
    const parts = skill.name.split(':')
    if (parts.length === 2) names.add(parts[1].toLowerCase())
  }
  for (const dir of getGlobalSkillsDirs()) {
    for (const skill of readSkillsFromDir(dir, 'global')) add(skill)
  }
  if (cwd) {
    for (const dir of getProjectSkillsDirs(cwd)) {
      for (const skill of readSkillsFromDir(dir, 'project')) add(skill)
    }
  }
  for (const skill of readPluginSkills(cwd)) add(skill)
  return names
}

function checkSkillInstalled(skillName: string, cwd?: string): boolean {
  const key = cwd ?? ''
  if (!installedSkillNameCache || installedSkillNameCache.cwd !== key) {
    installedSkillNameCache = { cwd: key, names: collectInstalledSkillNames(cwd) }
  }
  return installedSkillNameCache.names.has(skillName.toLowerCase())
}

function readLocalSkillFile(
  skillFile: string,
  fallbackName: string,
  sourceDir: string,
  cwd?: string,
  bundleId?: string,
  bundleName?: string
): LocalSkill | null {
  try {
    const content = readFileSync(skillFile, 'utf-8')
    const fm = parseYamlFrontMatter(content)
    const name = fm?.name || fallbackName
    const description = fm?.description ||
      content.split('\n').find(line => line.trim() && !line.startsWith('#') && !line.startsWith('---'))?.trim() ||
      `Skill: ${name}`
    const tags = fm?.tags ? (Array.isArray(fm.tags) ? fm.tags : [fm.tags]) : undefined
    return {
      name,
      description,
      content,
      category: CATEGORY_OVERRIDES[name] || inferCategory(skillFile, content),
      tags,
      sourceDir,
      skillPath: skillFile,
      isInstalled: checkSkillInstalled(name, cwd),
      bundleId,
      bundleName
    }
  } catch (err) {
    console.error(`[LocalLibrary] Failed to read skill: ${skillFile}`, err)
    return null
  }
}

function readLocalSkillsFromDir(
  skillsDir: string,
  sourceDir: string,
  cwd?: string,
  bundleId?: string,
  bundleName?: string
): LocalSkill[] {
  if (!existsSync(skillsDir)) return []
  const list: LocalSkill[] = []
  try {
    const entries = readdirSync(skillsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const skillFile = join(skillsDir, entry.name, 'SKILL.md')
        if (!existsSync(skillFile)) continue
        const skill = readLocalSkillFile(skillFile, entry.name, sourceDir, cwd, bundleId, bundleName)
        if (skill) list.push(skill)
      } else if (entry.isFile() && entry.name === 'SKILL.md') {
        // Only recognize SKILL.md as skill definition file
        // Filter out README.md, README.en.md and other non-skill .md files
        const skillFile = join(skillsDir, entry.name)
        const fallbackName = basename(skillsDir)
        const skill = readLocalSkillFile(skillFile, fallbackName, sourceDir, cwd, bundleId, bundleName)
        if (skill) list.push(skill)
      }
    }
  } catch (err) {
    console.error(`[LocalLibrary] Failed to read skills directory: ${skillsDir}`, err)
  }
  return list
}

function getLocalSkillDirs(rootDir: string): string[] {
  return [
    rootDir,
    join(rootDir, 'skills'),
    join(rootDir, '.claude', 'skills'),
    join(rootDir, '.claude', 'commands')
  ]
}

function readPluginManifest(bundleDir: string): PluginManifest | null {
  const pluginPath = join(bundleDir, '.claude-plugin', 'plugin.json')
  const marketplacePath = join(bundleDir, '.claude-plugin', 'marketplace.json')
  if (!existsSync(pluginPath) && !existsSync(marketplacePath)) {
    return null
  }
  try {
    const info = getLocalBundlePluginInfo(bundleDir)
    if (!info) return null
    const manifest: PluginManifest = {
      ...info.manifest,
      marketplaceName: info.marketplaceName,
      source: info.source
    }
    console.log(`[LocalLibrary] Parsed manifest:`, manifest.name)
    return manifest
  } catch (err) {
    console.error(`[LocalLibrary] Failed to parse plugin manifest: ${bundleDir}`, err)
    return null
  }
}

function bundleIsInstalled(bundleName: string, cwd?: string): { installed: boolean; scope?: 'global' | 'project' | 'mixed' } {
  const data = readInstalledPluginsFile()
  const pluginIds = Object.keys(data.plugins).filter(pluginId => pluginId.split('@')[0] === bundleName)
  const hasScope = (scope: 'user' | 'project') => pluginIds.some(pluginId =>
    (data.plugins[pluginId] || []).some((entry) =>
      entry.scope === scope && (scope !== 'project' || !cwd || entry.projectPath === cwd)
    )
  )
  const legacyGlobal = existsSync(join(getGlobalPluginsRoot(), bundleName, '.claude-plugin', 'plugin.json')) ||
    existsSync(join(getGlobalPluginsRoot(), bundleName, '.claude-plugin', 'marketplace.json'))
  const inGlobal = hasScope('user') || legacyGlobal
  const inProject = hasScope('project')
  if (inGlobal && inProject) return { installed: true, scope: 'mixed' }
  if (inGlobal) return { installed: true, scope: 'global' }
  if (inProject) return { installed: true, scope: 'project' }
  return { installed: false }
}

function readBundleSkills(bundleDir: string, bundleId: string, bundleName: string, cwd?: string, bundleInstalled?: boolean): LocalSkill[] {
  const list: LocalSkill[] = []
  const seen = new Set<string>()
  for (const skillsDir of [join(bundleDir, 'skills'), join(bundleDir, '.claude', 'skills'), join(bundleDir, '.claude', 'commands')]) {
    for (let skill of readLocalSkillsFromDir(skillsDir, bundleDir, cwd, bundleId, bundleName)) {
      if (seen.has(skill.skillPath)) continue
      seen.add(skill.skillPath)
      // If the bundle itself is installed, all its skills are considered installed
      if (bundleInstalled) {
        skill.isInstalled = true
      }
      list.push(skill)
    }
  }
  return list
}

/**
 * 判断目录是否为「技能包」：<dir>/skills 下按分类分组（两层结构），
 * 即 skills 的直接子目录都没有 SKILL.md，但其子目录中存在 SKILL.md。
 */
function isSkillPackDir(dirPath: string): boolean {
  const skillsDir = join(dirPath, 'skills')
  if (!existsSync(skillsDir)) return false

  let entries: Dirent[]
  try {
    entries = readdirSync(skillsDir, { withFileTypes: true })
  } catch {
    return false
  }

  const subDirs = entries.filter((entry) => entry.isDirectory())
  if (subDirs.length === 0) return false

  const hasDirectSkill = subDirs.some((entry) => existsSync(join(skillsDir, entry.name, 'SKILL.md')))
  if (hasDirectSkill) return false

  return subDirs.some((entry) => {
    const categoryDir = join(skillsDir, entry.name)
    try {
      return readdirSync(categoryDir, { withFileTypes: true }).some(
        (child) => child.isDirectory() && existsSync(join(categoryDir, child.name, 'SKILL.md'))
      )
    } catch {
      return false
    }
  })
}

/** 技能包内部布局。 */
type PackLayout = 'skills-grouped' | 'grouped' | 'flat'

/**
 * grouped 布局：<packDir>/<category>/<skill>/SKILL.md —— packDir 的直接子目录
 * 都不含 SKILL.md，但至少一个直接子目录（分类）下存在技能。
 */
function isGroupedPackDir(packDir: string): boolean {
  let entries: Dirent[]
  try {
    entries = readdirSync(packDir, { withFileTypes: true })
  } catch {
    return false
  }

  const subDirs = entries.filter((entry) => entry.isDirectory())
  if (subDirs.length === 0) return false
  if (subDirs.some((entry) => existsSync(join(packDir, entry.name, 'SKILL.md')))) return false

  return subDirs.some((entry) => {
    const categoryDir = join(packDir, entry.name)
    try {
      return readdirSync(categoryDir, { withFileTypes: true }).some(
        (child) => child.isDirectory() && existsSync(join(categoryDir, child.name, 'SKILL.md'))
      )
    } catch {
      return false
    }
  })
}

/** flat 布局：<packDir>/<skill>/SKILL.md —— packDir 的直接子目录中存在技能。 */
function isFlatPackDir(packDir: string): boolean {
  let entries: Dirent[]
  try {
    entries = readdirSync(packDir, { withFileTypes: true })
  } catch {
    return false
  }
  return entries.some(
    (entry) => entry.isDirectory() && existsSync(join(packDir, entry.name, 'SKILL.md'))
  )
}

/**
 * 识别技能包布局。目录自身含 SKILL.md 时视为单个技能而非技能包。
 * allowFlat 仅对内置技能库（skills-lib）顶层目录开启 —— flat 布局与「散装技能目录」
 * 结构相同，为不改变用户自定义目录的平铺行为，flat 只在内置库内识别。
 */
function detectSkillPackLayout(packDir: string, allowFlat: boolean): PackLayout | null {
  if (existsSync(join(packDir, 'SKILL.md'))) return null
  if (isSkillPackDir(packDir)) return 'skills-grouped'
  if (allowFlat && isFlatPackDir(packDir)) return 'flat'
  if (isGroupedPackDir(packDir)) return 'grouped'
  return null
}

/** 按布局读取技能包内的全部技能，返回分类列表与附加 pack 信息的技能数组。 */
function readSkillPackSkills(
  packDir: string,
  cwd?: string,
  layout: PackLayout = 'skills-grouped'
): { categories: Array<{ name: string; skillCount: number }>; skills: LocalSkill[] } {
  const categories: Array<{ name: string; skillCount: number }> = []
  const skills: LocalSkill[] = []
  const packId = packDir
  const packName = basename(packDir)
  const seen = new Set<string>()

  const collect = (categoryName: string, categoryDir: string) => {
    const categorySkills = readLocalSkillsFromDir(categoryDir, packDir, cwd)
      .filter((skill) => {
        if (seen.has(skill.skillPath)) return false
        seen.add(skill.skillPath)
        return true
      })
      .map((skill) => ({
        ...skill,
        packId,
        packName,
        packCategory: categoryName,
      }))
    if (categorySkills.length === 0) return
    categories.push({ name: categoryName, skillCount: categorySkills.length })
    skills.push(...categorySkills)
  }

  // flat 布局：包目录下直接是技能，无分类概念，UI 平铺展示
  if (layout === 'flat') {
    const flatSkills = readLocalSkillsFromDir(packDir, packDir, cwd)
      .filter((skill) => {
        if (seen.has(skill.skillPath)) return false
        seen.add(skill.skillPath)
        return true
      })
      .map((skill) => ({
        ...skill,
        packId,
        packName,
      }))
    return { categories: [], skills: flatSkills }
  }

  const baseDir = layout === 'skills-grouped' ? join(packDir, 'skills') : packDir
  let entries: Dirent[] = []
  try {
    entries = readdirSync(baseDir, { withFileTypes: true })
  } catch (err) {
    console.error(`[LocalLibrary] Failed to read pack skills dir: ${baseDir}`, err)
    return { categories, skills }
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    collect(entry.name, join(baseDir, entry.name))
  }

  return { categories, skills }
}

async function handleScanLocalLibrary(
  _event: Electron.IpcMainInvokeEvent,
  dirPaths: string[],
  cwd?: string
): Promise<{ skills: LocalSkill[]; bundles: LocalSkillBundle[]; packs: LocalSkillPack[] }> {
  try {
    installedSkillNameCache = null
    const allSkills: LocalSkill[] = []
    const allBundles: LocalSkillBundle[] = []
    const allPacks: LocalSkillPack[] = []

    console.log(`[LocalLibrary] Starting scan with dirs: ${JSON.stringify(dirPaths)}`)
    console.log(`[LocalLibrary] app.isPackaged: ${app.isPackaged}`)
    console.log(`[LocalLibrary] process.resourcesPath: ${process.resourcesPath}`)
    console.log(`[LocalLibrary] __dirname: ${__dirname}`)
    console.log(`[LocalLibrary] getSkillsLibRoot(): ${getSkillsLibRoot()}`)

    const tryAsBundle = (bundleDir: string): boolean => {
      try {
        const manifest = readPluginManifest(bundleDir)
        if (!manifest) {
          return false
        }
        console.log(`[LocalLibrary] Found bundle: ${bundleDir} -> ${manifest.name}`)
        const bundleName: string = manifest.name || basename(bundleDir)
        const bundleId = bundleDir
        const status = bundleIsInstalled(bundleName, cwd)
        const skills = readBundleSkills(bundleDir, bundleId, bundleName, cwd, status.installed)
        const author = typeof manifest.author === 'string'
          ? manifest.author
          : (manifest.author?.name || undefined)
        allBundles.push({
          id: bundleId,
          name: bundleName,
          version: manifest.version,
          description: manifest.description,
          author,
          homepage: manifest.homepage,
          license: manifest.license,
          keywords: Array.isArray(manifest.keywords) ? manifest.keywords : undefined,
          category: inferBundleCategory(manifest, bundleDir, skills),
          bundleDir,
          hasHooks: existsSync(join(bundleDir, 'hooks')),
          hasCommands: existsSync(join(bundleDir, 'commands')),
          hasAgents: existsSync(join(bundleDir, 'agents')),
          skillCount: skills.length,
          isInstalled: status.installed,
          installedScope: status.scope
        })
        allSkills.push(...skills)
        return true
      } catch (err) {
        console.error(`[LocalLibrary] Error in tryAsBundle for ${bundleDir}:`, err)
        return false
      }
    }

    for (const dirPath of dirPaths) {
      const fullPath = resolveLocalLibPath(dirPath)
      console.log(`[LocalLibrary] Processing dirPath: ${dirPath} -> resolved: ${fullPath}`)

      if (!existsSync(fullPath)) {
        console.log(`[LocalLibrary] Directory not found: ${fullPath}`)
        continue
      }

      console.log(`[LocalLibrary] Directory exists: ${fullPath}`)

      // The custom directory itself may already be a plugin bundle root.
      if (tryAsBundle(fullPath)) {
        continue
      }

      // The directory itself may be a skill pack root
      // (skills/<category>/<skill> or <category>/<skill>; flat 布局不用于目录根).
      const rootLayout = detectSkillPackLayout(fullPath, false)
      if (rootLayout) {
        const { categories, skills } = readSkillPackSkills(fullPath, cwd, rootLayout)
        if (skills.length > 0) {
          allPacks.push({
            id: fullPath,
            name: basename(fullPath),
            category: resolvePackCategory(basename(fullPath), skills),
            packDir: fullPath,
            categories,
            skillCount: skills.length,
            installedCount: skills.filter((skill) => skill.isInstalled).length,
          })
          allSkills.push(...skills)
          continue
        }
      }

      let entries: Dirent[]
      try {
        entries = readdirSync(fullPath, { withFileTypes: true })
        console.log(`[LocalLibrary] Read ${entries.length} entries from ${fullPath}:`, entries.map(e => e.name))
      } catch (err) {
        console.error(`[LocalLibrary] Failed to read directory ${fullPath}:`, err)
        continue
      }

      for (const entry of entries) {
        if (entry.isDirectory()) {
          const subDir = join(fullPath, entry.name)

          // Plugin bundle directory: <subDir>/.claude-plugin/plugin.json
          if (tryAsBundle(subDir)) {
            continue
          }

          // Skill pack directory: skills/<category>/<skill>, <category>/<skill>,
          // 以及 flat <skill>/SKILL.md（flat 仅在内置技能库顶层识别）。
          const allowFlat = fullPath === getSkillsLibRoot()
          const packLayout = detectSkillPackLayout(subDir, allowFlat)
          if (packLayout) {
            const { categories, skills } = readSkillPackSkills(subDir, cwd, packLayout)
            if (skills.length > 0) {
              allPacks.push({
                id: subDir,
                name: entry.name,
                category: resolvePackCategory(entry.name, skills),
                packDir: subDir,
                categories,
                skillCount: skills.length,
                installedCount: skills.filter((skill) => skill.isInstalled).length,
              })
              allSkills.push(...skills)
              continue
            }
          }

          const seen = new Set<string>()
          for (const skillsDir of getLocalSkillDirs(subDir)) {
            for (const skill of readLocalSkillsFromDir(skillsDir, fullPath, cwd)) {
              if (seen.has(skill.skillPath)) continue
              seen.add(skill.skillPath)
              allSkills.push(skill)
            }
          }
        } else if (entry.isFile() && entry.name === 'SKILL.md') {
          // Only recognize SKILL.md as skill definition file in root level
          const skill = readLocalSkillFile(join(fullPath, entry.name), basename(fullPath), fullPath, cwd)
          if (skill) allSkills.push(skill)
        }
      }
    }

    console.log(`[LocalLibrary] Scanned ${allSkills.length} skills, ${allBundles.length} bundles, ${allPacks.length} packs from ${dirPaths.length} directories`)
    console.log(`[LocalLibrary] Bundles found:`, allBundles.map(b => b.name))
    console.log(`[LocalLibrary] Packs found:`, allPacks.map(p => p.name))
    return { skills: allSkills, bundles: allBundles, packs: allPacks }
  } catch (err) {
    console.error('[LocalLibrary] Failed to scan library:', err)
    throw err
  }
}

async function handleInstallLocalBundle(
  _event: Electron.IpcMainInvokeEvent,
  bundleId: string,
  scope: 'global' | 'project',
  cwd?: string
): Promise<{ success: boolean; bundleName: string; targetDir: string }> {
  try {
    const bundleDir = bundleId
    if (!existsSync(bundleDir)) {
      throw new Error(`Bundle source not found: ${bundleDir}`)
    }
    const manifest = readPluginManifest(bundleDir)
    if (!manifest) {
      throw new Error(`Not a valid plugin bundle (missing .claude-plugin/plugin.json): ${bundleDir}`)
    }
    const info = getLocalBundlePluginInfo(bundleDir)
    if (!info) {
      throw new Error(`Not a valid Claude Code plugin bundle: ${bundleDir}`)
    }
    const bundleName = info.name
    const pluginId = `${info.name}@${info.marketplaceName}`
    const sourceDir = resolvePluginSourcePath(bundleDir, info.source)
    const targetDir = getVersionedPluginCachePath(pluginId, info.version)

    if (!existsSync(targetDir)) {
      mkdirSync(dirname(targetDir), { recursive: true })
      cpSync(sourceDir, targetDir, { recursive: true, force: false })
    }

    addInstalledPluginEntry(pluginId, scope, targetDir, info.version, cwd)
    setPluginEnabled(pluginId, scope, true, cwd)
    addKnownMarketplaceEntry(info.marketplaceName, targetDir)

    const legacyTargetDir = join(getGlobalPluginsRoot(), bundleName)
    if (existsSync(legacyTargetDir) && legacyTargetDir !== targetDir) {
      rmSync(legacyTargetDir, { recursive: true, force: true })
    }

    console.log(`[LocalLibrary] Installed bundle '${bundleName}' as ${pluginId} to ${targetDir}`)
    return { success: true, bundleName, targetDir }
  } catch (err) {
    console.error('[LocalLibrary] Failed to install bundle:', err)
    throw err
  }
}

async function handleUninstallLocalBundle(
  _event: Electron.IpcMainInvokeEvent,
  bundleName: string,
  cwd?: string
): Promise<{ success: boolean; removed: string[] }> {
  try {
    const removed: string[] = []
    const pluginIds = getPluginIdsForBundleName(bundleName)
    const scopes: Array<'global' | 'project'> = cwd ? ['global', 'project'] : ['global']

    for (const pluginId of pluginIds) {
      for (const scope of scopes) {
        setPluginEnabled(pluginId, scope, undefined, cwd)
        for (const installPath of removeInstalledPluginEntry(pluginId, scope, cwd)) {
          if (existsSync(installPath) && !isInstallPathReferenced(installPath)) {
            rmSync(installPath, { recursive: true, force: true })
            removed.push(installPath)
          }
        }
        const marketplaceName = getMarketplaceNameFromPluginId(pluginId)
        if (marketplaceName) {
          removeKnownMarketplaceEntryIfUnused(marketplaceName)
        }
      }
    }

    const legacyTarget = join(getGlobalPluginsRoot(), bundleName)
    if (existsSync(legacyTarget)) {
      rmSync(legacyTarget, { recursive: true, force: true })
      removed.push(legacyTarget)
    }

    const legacyProjectTarget = cwd ? join(cwd, '.claude', 'plugins', bundleName) : null
    if (legacyProjectTarget && existsSync(legacyProjectTarget)) {
      rmSync(legacyProjectTarget, { recursive: true, force: true })
      removed.push(legacyProjectTarget)
    }

    for (const target of Array.from(new Set(removed))) {
      if (existsSync(target)) {
        rmSync(target, { recursive: true, force: true })
      }
    }

    if (removed.length === 0) {
      throw new Error(`Bundle '${bundleName}' is not installed`)
    }
    console.log(`[LocalLibrary] Uninstalled bundle '${bundleName}' from ${removed.join(', ')}`)
    return { success: true, removed }
  } catch (err) {
    console.error('[LocalLibrary] Failed to uninstall bundle:', err)
    throw err
  }
}

/**
 * 在库根目录树中按名称查找 SKILL.md（支持技能包嵌套布局：<pack>/<category>/<skill>/SKILL.md）。
 * 命中规则与顶层扫描一致：frontmatter name 优先，缺失时回退为所在目录名。
 */
function findSkillMdByName(rootDir: string, skillName: string): string | null {
  const target = skillName.toLowerCase()
  const matchSkillMd = (skillDir: string): string | null => {
    const candidatePath = join(skillDir, 'SKILL.md')
    try {
      const frontMatter = parseYamlFrontMatter(readFileSync(candidatePath, 'utf-8'))
      const candidateName = frontMatter?.name || basename(skillDir)
      return candidateName.toLowerCase() === target ? candidatePath : null
    } catch {
      return null
    }
  }

  if (!existsSync(rootDir)) return null

  // 根目录自身是单个技能（散装 SKILL.md）
  if (existsSync(join(rootDir, 'SKILL.md'))) {
    return matchSkillMd(rootDir)
  }

  const walk = (dir: string, depth: number): string | null => {
    if (depth > 4) return null
    let entries: Dirent[]
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return null
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue
      const subDir = join(dir, entry.name)
      if (existsSync(join(subDir, 'SKILL.md'))) {
        const found = matchSkillMd(subDir)
        if (found) return found
        continue // 目录自身是技能，不再下钻
      }
      const found = walk(subDir, depth + 1)
      if (found) return found
    }
    return null
  }

  return walk(rootDir, 0)
}

async function handleInstallLocalSkill(
  _event: Electron.IpcMainInvokeEvent,
  skillName: string,
  scope: 'global' | 'project',
  cwd?: string,
  skillPath?: string
): Promise<{ success: boolean }> {
  try {
    const targetDir = scope === 'global' ? getGlobalSkillsDirs()[0] : getProjectSkillsDirs(cwd || process.cwd())[0]

    if (!existsSync(targetDir)) {
      mkdirSync(targetDir, { recursive: true })
    }

    const targetPath = getSkillInstallPath(targetDir, skillName)
    const legacyTargetPath = join(targetDir, `${skillName}.md`)

    if (existsSync(targetPath) || existsSync(legacyTargetPath)) {
      throw new Error(`Skill '${skillName}' is already installed`)
    }

    let sourceSkillPath = skillPath
    if (!sourceSkillPath || !existsSync(sourceSkillPath)) {
      const allDirPaths = ['resources/skills-lib']
      const customDirs = loadCustomDirsFromFile()
      allDirPaths.push(...customDirs)

      for (const dirPath of allDirPaths) {
        const fullPath = resolveLocalLibPath(dirPath)
        const found = findSkillMdByName(fullPath, skillName)
        if (found) {
          sourceSkillPath = found
          break
        }
      }
    }

    if (!sourceSkillPath || !existsSync(sourceSkillPath)) {
      throw new Error(`Skill '${skillName}' source not found`)
    }

    mkdirSync(dirname(targetPath), { recursive: true })
    if (basename(sourceSkillPath) === 'SKILL.md') {
      cpSync(dirname(sourceSkillPath), dirname(targetPath), { recursive: true, force: false })
    } else {
      writeFileSync(targetPath, readFileSync(sourceSkillPath, 'utf-8'), 'utf-8')
    }

    console.log(`[LocalLibrary] Installed skill '${skillName}' to ${scope}`)
    return { success: true }
  } catch (err) {
    console.error('[LocalLibrary] Failed to install skill:', err)
    throw err
  }
}

/**
 * 批量安装技能（技能包多选安装）。逐个复制技能目录到目标 scope,
 * 单个失败不影响其余,逐项返回结果。
 */
async function handleInstallLocalSkillsBatch(
  _event: Electron.IpcMainInvokeEvent,
  skills: Array<{ name: string; skillPath?: string }>,
  scope: 'global' | 'project',
  cwd?: string
): Promise<{ results: Array<{ name: string; success: boolean; error?: string }> }> {
  const targetDir = scope === 'global' ? getGlobalSkillsDirs()[0] : getProjectSkillsDirs(cwd || process.cwd())[0]

  if (!existsSync(targetDir)) {
    mkdirSync(targetDir, { recursive: true })
  }

  const results: Array<{ name: string; success: boolean; error?: string }> = []

  for (const item of skills) {
    const { name, skillPath } = item
    try {
      const targetPath = getSkillInstallPath(targetDir, name)
      const legacyTargetPath = join(targetDir, `${name}.md`)
      if (existsSync(targetPath) || existsSync(legacyTargetPath)) {
        throw new Error(`Skill '${name}' is already installed`)
      }

      let sourceSkillPath = skillPath
      if (!sourceSkillPath || !existsSync(sourceSkillPath)) {
        throw new Error(`Skill '${name}' source not found`)
      }

      mkdirSync(dirname(targetPath), { recursive: true })
      if (basename(sourceSkillPath) === 'SKILL.md') {
        cpSync(dirname(sourceSkillPath), dirname(targetPath), { recursive: true, force: false })
      } else {
        writeFileSync(targetPath, readFileSync(sourceSkillPath, 'utf-8'), 'utf-8')
      }

      results.push({ name, success: true })
      console.log(`[LocalLibrary] Batch installed skill '${name}' to ${scope}`)
    } catch (err) {
      const message = (err as Error).message
      results.push({ name, success: false, error: message })
      console.error(`[LocalLibrary] Batch install failed for '${name}':`, message)
    }
  }

  return { results }
}

async function handleUninstallLocalSkill(
  _event: Electron.IpcMainInvokeEvent,
  skillName: string,
  cwd?: string
): Promise<{ success: boolean }> {
  try {
    const globalDirs = getGlobalSkillsDirs()
    const projectDirs = cwd ? getProjectSkillsDirs(cwd) : []

    const allDirs = [...globalDirs, ...projectDirs]
    let removed = false

    for (const dir of allDirs) {
      removed = removeInstalledSkillFromDir(dir, skillName) || removed
    }

    if (!removed) {
      throw new Error(`Skill '${skillName}' is not installed`)
    }

    console.log(`[LocalLibrary] Uninstalled skill '${skillName}'`)
    return { success: true }
  } catch (err) {
    console.error('[LocalLibrary] Failed to uninstall skill:', err)
    throw err
  }
}

async function handleGetCustomDirectories(
  _event: Electron.IpcMainInvokeEvent
): Promise<{ directories: string[] }> {
  try {
    const directories = loadCustomDirsFromFile()
    return { directories }
  } catch (err) {
    console.error('[LocalLibrary] Failed to get custom directories:', err)
    return { directories: [] }
  }
}

async function handleAddCustomDirectory(
  _event: Electron.IpcMainInvokeEvent,
  dirPath: string
): Promise<{ success: boolean }> {
  try {
    if (!existsSync(dirPath)) {
      throw new Error(`Directory does not exist: ${dirPath}`)
    }

    const directories = loadCustomDirsFromFile()

    if (directories.includes(dirPath)) {
      throw new Error(`Directory already exists: ${dirPath}`)
    }

    directories.push(dirPath)
    saveCustomDirsToFile(directories)

    console.log(`[LocalLibrary] Added custom directory: ${dirPath}`)
    return { success: true }
  } catch (err) {
    console.error('[LocalLibrary] Failed to add custom directory:', err)
    throw err
  }
}

async function handleRemoveCustomDirectory(
  _event: Electron.IpcMainInvokeEvent,
  dirPath: string
): Promise<{ success: boolean }> {
  try {
    let directories = loadCustomDirsFromFile()
    directories = directories.filter(d => d !== dirPath)

    saveCustomDirsToFile(directories)

    console.log(`[LocalLibrary] Removed custom directory: ${dirPath}`)
    return { success: true }
  } catch (err) {
    console.error('[LocalLibrary] Failed to remove custom directory:', err)
    throw err
  }
}

export function registerLocalLibraryIPCHandlers(): void {
  ipcMain.handle('skills:scan-local-library', handleScanLocalLibrary)
  ipcMain.handle('skills:install-local', handleInstallLocalSkill)
  ipcMain.handle('skills:install-local-batch', handleInstallLocalSkillsBatch)
  ipcMain.handle('skills:uninstall-local', handleUninstallLocalSkill)
  ipcMain.handle('skills:install-local-bundle', handleInstallLocalBundle)
  ipcMain.handle('skills:uninstall-local-bundle', handleUninstallLocalBundle)
  ipcMain.handle('skills:get-custom-dirs', handleGetCustomDirectories)
  ipcMain.handle('skills:add-custom-dir', handleAddCustomDirectory)
  ipcMain.handle('skills:remove-custom-dir', handleRemoveCustomDirectory)

  console.log('[LocalLibrary] IPC handlers registered')
}

