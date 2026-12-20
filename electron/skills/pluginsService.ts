/**
 * Plugins Service — Claude Code plugin discovery and lifecycle via `claude plugin` CLI.
 *
 * Discovery: `claude plugin list --json --available` gives installed/available entries,
 * enriched with ~/.claude/plugins/plugin-catalog-cache.json (category, author, components,
 * install count) and each installed plugin's `.claude-plugin/plugin.json`.
 *
 * Mutations (install / uninstall / enable / disable / marketplace add) delegate to the
 * same `claude plugin` subcommands the terminal CLI uses, so on-disk state stays owned
 * by Claude Code rather than re-implemented here.
 */

import { ipcMain, app } from 'electron'
import { existsSync, readFileSync, readdirSync } from 'fs'
import { basename, dirname, isAbsolute, join, resolve } from 'path'
import { execFile } from 'child_process'
import { resolveClaudeCliPath } from '../engine/cliDetector'

export type PluginScope = 'user' | 'project' | 'local'

export type PluginComponentType = 'skill' | 'command' | 'agent' | 'hook' | 'mcp' | 'lsp' | 'bin'

export interface PluginComponent {
  type: PluginComponentType
  name: string
}

export interface PluginComponentCounts {
  skills: number
  commands: number
  agents: number
  hooks: number
  mcpServers: number
  lspServers: number
  bin: number
}

export interface InstalledPlugin {
  id: string
  name: string
  description: string
  version: string
  scope: string
  enabled: boolean
  installPath?: string
  installedAt?: string
  lastUpdated?: string
  marketplaceName: string
  author?: string
  category?: string
  homepage?: string
  components: PluginComponent[]
  componentCounts: PluginComponentCounts
}

export interface AvailablePlugin {
  pluginId: string
  name: string
  description: string
  marketplaceName: string
  author?: string
  category?: string
  homepage?: string
  installCount?: number
  components: PluginComponent[]
  componentCounts: PluginComponentCounts
}

export interface PluginMarketplace {
  name: string
  source?: string
  installLocation?: string
  lastUpdated?: string
}

export interface PluginsListResult {
  cliAvailable: boolean
  installed: InstalledPlugin[]
  available: AvailablePlugin[]
  marketplaces: PluginMarketplace[]
  error?: string
}

export interface PluginMutationResult {
  success: boolean
  data?: unknown
  error?: string
}

interface CatalogMarketplaceEntry {
  description?: string
  author?: string | { name?: string }
  category?: string
  homepage?: string
}

export interface CatalogEntry {
  plugin?: string
  unique_installs?: number
  marketplace_entry?: CatalogMarketplaceEntry
  components?: Record<string, unknown>
}

interface RawInstalledPlugin {
  id?: string
  version?: string
  scope?: string
  enabled?: boolean
  installPath?: string
  installedAt?: string
  lastUpdated?: string
}

interface RawAvailablePlugin {
  pluginId?: string
  name?: string
  description?: string
  marketplaceName?: string
  installCount?: number
  /** CLI exposes the marketplace source (relative path, git-subdir descriptor, ...). */
  source?: unknown
}

interface PluginManifestFile {
  name?: string
  description?: string
  version?: string
  author?: string | { name?: string }
  category?: string
  homepage?: string
  skills?: unknown
  commands?: unknown
  agents?: unknown
  hooks?: unknown
  mcpServers?: unknown
  lspServers?: unknown
}

const LIST_TIMEOUT_MS = 60_000
const MUTATION_TIMEOUT_MS = 180_000
const isWindows = process.platform === 'win32'

function pluginsRoot(): string {
  return join(app.getPath('home'), '.claude', 'plugins')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readJsonFile(filePath: string): unknown {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8'))
  } catch {
    return null
  }
}

function quoteShellToken(token: string): string {
  if (token === '') return isWindows ? '""' : "''"
  const needsQuote = isWindows
    ? /[ \t"&|<>^();%!]/.test(token)
    : /[ \t"'\\$`&|<>^();*?[\]{}#~!]/.test(token)
  if (!needsQuote) return token
  if (isWindows) return `"${token}"`
  return `'${token.replace(/'/g, `'\\''`)}'`
}

function runExec(
  command: string,
  args: string[],
  timeout: number,
  cwd?: string,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const lower = command.toLowerCase()
    const useShell = isWindows && (lower.endsWith('.cmd') || lower.endsWith('.bat') || lower.endsWith('.ps1'))
    const finalCommand = useShell ? [command, ...args].map(quoteShellToken).join(' ') : command
    const finalArgs = useShell ? [] : args
    const workingDir = cwd && existsSync(cwd) ? cwd : undefined
    execFile(finalCommand, finalArgs, { timeout, windowsHide: true, shell: useShell, cwd: workingDir }, (err, stdout, stderr) => {
      if (err) {
        const error = err as Error & { stdout?: string; stderr?: string }
        error.stdout = String(stdout ?? '')
        error.stderr = String(stderr ?? '')
        reject(error)
        return
      }
      resolve({ stdout: String(stdout).trim(), stderr: String(stderr).trim() })
    })
  })
}

/** Parse a CLI `--json` line, tolerating leading log lines before the JSON payload. */
export function parseCliJsonOutput(stdout: string): unknown {
  const text = stdout.trim()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    // fall through
  }
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]
    if (!line.startsWith('{') && !line.startsWith('[')) continue
    try {
      return JSON.parse(line)
    } catch {
      // keep scanning
    }
  }
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      return JSON.parse(text.slice(start, end + 1))
    } catch {
      // ignore
    }
  }
  return null
}

function readCatalogCache(): Record<string, CatalogEntry> {
  const raw = readJsonFile(join(pluginsRoot(), 'plugin-catalog-cache.json'))
  if (!isRecord(raw) || !isRecord(raw.catalog)) return {}
  const plugins = raw.catalog.plugins
  return isRecord(plugins) ? (plugins as Record<string, CatalogEntry>) : {}
}

function readInstalledManifest(installPath?: string): PluginManifestFile | null {
  if (!installPath) return null
  const raw = readJsonFile(join(installPath, '.claude-plugin', 'plugin.json'))
  return isRecord(raw) ? (raw as PluginManifestFile) : null
}

function authorName(author: unknown): string | undefined {
  if (typeof author === 'string' && author.trim()) return author.trim()
  if (isRecord(author) && typeof author.name === 'string' && author.name.trim()) return author.name.trim()
  return undefined
}

function componentName(item: unknown): string | null {
  if (typeof item === 'string') return item
  if (isRecord(item) && typeof item.name === 'string') return item.name
  return null
}

const COMPONENT_TYPE_MAP: Array<[keyof PluginComponentCounts, PluginComponentType, string]> = [
  ['skills', 'skill', 'skills'],
  ['commands', 'command', 'commands'],
  ['agents', 'agent', 'agents'],
  ['hooks', 'hook', 'hooks'],
  ['mcpServers', 'mcp', 'mcpServers'],
  ['lspServers', 'lsp', 'lspServers'],
  ['bin', 'bin', 'bin'],
]

const COMPONENT_COUNT_KEY: Record<PluginComponentType, keyof PluginComponentCounts> = {
  skill: 'skills',
  command: 'commands',
  agent: 'agents',
  hook: 'hooks',
  mcp: 'mcpServers',
  lsp: 'lspServers',
  bin: 'bin',
}

function emptyComponentCounts(): PluginComponentCounts {
  return {
    skills: 0,
    commands: 0,
    agents: 0,
    hooks: 0,
    mcpServers: 0,
    lspServers: 0,
    bin: 0,
  }
}

/** Flatten a catalog entry's component arrays into typed names plus counts. */
export function extractPluginComponents(entry?: CatalogEntry): {
  components: PluginComponent[]
  componentCounts: PluginComponentCounts
} {
  const components: PluginComponent[] = []
  const componentCounts = emptyComponentCounts()
  const rawComponents = entry?.components
  if (!isRecord(rawComponents)) return { components, componentCounts }

  for (const [countKey, type, rawKey] of COMPONENT_TYPE_MAP) {
    const list = rawComponents[rawKey]
    if (!Array.isArray(list)) continue
    componentCounts[countKey] = list.length
    for (const item of list) {
      const name = componentName(item)
      if (name) components.push({ type, name })
    }
  }
  return { components, componentCounts }
}

function marketplaceNameFromId(pluginId: string): string {
  const at = pluginId.lastIndexOf('@')
  return at >= 0 && at < pluginId.length - 1 ? pluginId.slice(at + 1) : 'unknown'
}

function listDirEntries(dirPath: string) {
  try {
    return readdirSync(dirPath, { withFileTypes: true })
  } catch {
    return []
  }
}

function collectMarkdownComponentNames(dirPath: string): string[] {
  const names: string[] = []
  const walk = (dir: string, prefix: string, depth: number) => {
    if (depth > 4) return
    const entries = listDirEntries(dir).sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      if (entry.isDirectory()) {
        walk(join(dir, entry.name), prefix ? `${prefix}:${entry.name}` : entry.name, depth + 1)
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        const base = entry.name.slice(0, -3)
        names.push(prefix ? `${prefix}:${base}` : base)
      }
    }
  }
  walk(dirPath, '', 0)
  return names
}

function collectSkillDirNames(dirPath: string): string[] {
  const names: string[] = []
  if (existsSync(join(dirPath, 'SKILL.md'))) {
    const name = basename(dirPath)
    return name && name !== '.' ? [name] : []
  }
  const entries = listDirEntries(dirPath).sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue
    const skillDir = join(dirPath, entry.name)
    if (existsSync(join(skillDir, 'SKILL.md'))) {
      names.push(entry.name)
    } else {
      names.push(...collectSkillDirNames(skillDir))
    }
  }
  return names
}

function manifestPathList(value: unknown): string[] {
  if (typeof value === 'string' && value.trim()) return [value.trim()]
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && !!item.trim()).map(item => item.trim())
  }
  return []
}

function resolvePluginPath(rootDir: string, entryPath: string): string {
  return isAbsolute(entryPath) ? entryPath : resolve(rootDir, entryPath)
}

function collectManifestSkillNames(rootDir: string, value: unknown): string[] {
  const names: string[] = []
  for (const entryPath of manifestPathList(value)) {
    const abs = resolvePluginPath(rootDir, entryPath)
    if (!existsSync(abs)) continue
    if (abs.toLowerCase().endsWith('.md')) {
      const parent = basename(dirname(abs))
      names.push(parent && parent !== '.' ? parent : basename(abs, '.md'))
    } else {
      names.push(...collectSkillDirNames(abs))
    }
  }
  return names
}

function collectManifestMarkdownNames(rootDir: string, value: unknown): string[] {
  const names: string[] = []
  for (const entryPath of manifestPathList(value)) {
    const abs = resolvePluginPath(rootDir, entryPath)
    if (!existsSync(abs)) continue
    if (abs.toLowerCase().endsWith('.md')) {
      names.push(basename(abs, '.md'))
    } else {
      names.push(...collectMarkdownComponentNames(abs))
    }
  }
  return names
}

function collectHookEventNames(raw: unknown): string[] {
  if (!isRecord(raw)) return []
  const source = isRecord(raw.hooks) ? raw.hooks : raw
  return Object.keys(source).filter(key => Array.isArray(source[key]))
}

function collectHooksFromManifest(rootDir: string, value: unknown): string[] {
  if (typeof value === 'string') {
    return collectHookEventNames(readJsonFile(resolvePluginPath(rootDir, value)))
  }
  return collectHookEventNames(value)
}

function collectNamedServerKeys(raw: unknown, wrapperKey: string): string[] {
  if (!isRecord(raw)) return []
  const source = isRecord(raw[wrapperKey]) ? raw[wrapperKey] : raw
  return Object.keys(source).filter(key => {
    const value = source[key]
    return isRecord(value) || typeof value === 'string' || Array.isArray(value)
  })
}

function collectServersFromManifest(rootDir: string, value: unknown, wrapperKey: string): string[] {
  if (typeof value === 'string') {
    return collectNamedServerKeys(readJsonFile(resolvePluginPath(rootDir, value)), wrapperKey)
  }
  return collectNamedServerKeys(value, wrapperKey)
}

function collectBinNames(rootDir: string): string[] {
  return listDirEntries(join(rootDir, 'bin'))
    .filter(entry => !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort((a, b) => a.localeCompare(b))
}

/** Scan a plugin's on-disk directory following Claude Code's component layout. */
export function scanPluginDirectory(rootDir?: string): {
  components: PluginComponent[]
  componentCounts: PluginComponentCounts
} {
  if (!rootDir || !existsSync(rootDir)) {
    return { components: [], componentCounts: emptyComponentCounts() }
  }
  const manifest = readInstalledManifest(rootDir)
  const components: PluginComponent[] = []
  const push = (type: PluginComponentType, names: string[]) => {
    const seen = new Set<string>()
    for (const rawName of names) {
      const name = rawName.trim()
      if (!name || seen.has(name)) continue
      seen.add(name)
      components.push({ type, name })
    }
  }

  const skillNames = [
    ...collectSkillDirNames(join(rootDir, 'skills')),
    ...collectSkillDirNames(join(rootDir, '.claude', 'skills')),
    ...collectManifestSkillNames(rootDir, manifest?.skills),
  ]
  push('skill', skillNames)

  push('command', [
    ...collectMarkdownComponentNames(join(rootDir, 'commands')),
    ...collectManifestMarkdownNames(rootDir, manifest?.commands),
  ])
  push('agent', [
    ...collectMarkdownComponentNames(join(rootDir, 'agents')),
    ...collectManifestMarkdownNames(rootDir, manifest?.agents),
  ])
  push('hook', [
    ...collectHookEventNames(readJsonFile(join(rootDir, 'hooks', 'hooks.json'))),
    ...collectHooksFromManifest(rootDir, manifest?.hooks),
  ])
  push('mcp', [
    ...collectNamedServerKeys(readJsonFile(join(rootDir, '.mcp.json')), 'mcpServers'),
    ...collectServersFromManifest(rootDir, manifest?.mcpServers, 'mcpServers'),
  ])
  push('lsp', [
    ...collectNamedServerKeys(readJsonFile(join(rootDir, '.lsp.json')), 'lspServers'),
    ...collectServersFromManifest(rootDir, manifest?.lspServers, 'lspServers'),
  ])
  push('bin', collectBinNames(rootDir))

  const componentCounts = emptyComponentCounts()
  for (const component of components) {
    componentCounts[COMPONENT_COUNT_KEY[component.type]]++
  }
  return { components, componentCounts }
}

function mergePluginComponents(
  ...groups: Array<{ components: PluginComponent[]; componentCounts: PluginComponentCounts }>
): { components: PluginComponent[]; componentCounts: PluginComponentCounts } {
  const seen = new Set<string>()
  const components: PluginComponent[] = []
  for (const group of groups) {
    for (const component of group.components) {
      const key = `${component.type}:${component.name}`
      if (seen.has(key)) continue
      seen.add(key)
      components.push(component)
    }
  }
  const componentCounts = emptyComponentCounts()
  for (const component of components) {
    componentCounts[COMPONENT_COUNT_KEY[component.type]]++
  }
  return { components, componentCounts }
}

function resolveAvailablePluginDir(
  raw: RawAvailablePlugin,
  marketplaceRoots: Record<string, string>,
): string | undefined {
  const source = raw.source
  if (typeof source !== 'string' || !source.trim()) return undefined
  const root = raw.marketplaceName ? marketplaceRoots[raw.marketplaceName] : undefined
  const dir = isAbsolute(source)
    ? source
    : root ? resolve(root, source) : undefined
  return dir && existsSync(dir) ? dir : undefined
}

/** Merge raw `claude plugin list` arrays with catalog metadata and local plugin dirs. */
export function buildPluginList(
  rawInstalled: unknown,
  rawAvailable: unknown,
  catalog: Record<string, CatalogEntry>,
  marketplaceRoots: Record<string, string> = {},
): { installed: InstalledPlugin[]; available: AvailablePlugin[] } {
  const installedList = Array.isArray(rawInstalled) ? (rawInstalled as RawInstalledPlugin[]) : []
  const availableList = Array.isArray(rawAvailable) ? (rawAvailable as RawAvailablePlugin[]) : []

  const installed: InstalledPlugin[] = []
  for (const raw of installedList) {
    if (!raw || typeof raw.id !== 'string' || !raw.id) continue
    const catalogEntry = catalog[raw.id]
    const manifest = readInstalledManifest(raw.installPath)
    const meta = catalogEntry?.marketplace_entry
    const name = raw.id.split('@')[0]
    const { components, componentCounts } = mergePluginComponents(
      extractPluginComponents(catalogEntry),
      scanPluginDirectory(raw.installPath),
    )
    installed.push({
      id: raw.id,
      name: manifest?.name || name,
      description: manifest?.description || meta?.description || '',
      version: raw.version || manifest?.version || '',
      scope: raw.scope || 'user',
      enabled: raw.enabled !== false,
      installPath: raw.installPath,
      installedAt: raw.installedAt,
      lastUpdated: raw.lastUpdated,
      marketplaceName: marketplaceNameFromId(raw.id),
      author: authorName(manifest?.author) || authorName(meta?.author),
      category: manifest?.category || meta?.category,
      homepage: manifest?.homepage || meta?.homepage,
      components,
      componentCounts,
    })
  }

  const seenInstalled = new Set(installed.map(plugin => plugin.id))
  const available: AvailablePlugin[] = []
  for (const raw of availableList) {
    if (!raw || typeof raw !== 'object') continue
    const pluginId = typeof raw.pluginId === 'string' ? raw.pluginId : ''
    if (!pluginId || seenInstalled.has(pluginId)) continue
    const catalogEntry = catalog[pluginId]
    const meta = catalogEntry?.marketplace_entry
    const { components, componentCounts } = mergePluginComponents(
      extractPluginComponents(catalogEntry),
      scanPluginDirectory(resolveAvailablePluginDir(raw, marketplaceRoots)),
    )
    available.push({
      pluginId,
      name: raw.name || pluginId.split('@')[0],
      description: raw.description || meta?.description || '',
      marketplaceName: raw.marketplaceName || marketplaceNameFromId(pluginId),
      author: authorName(meta?.author),
      category: meta?.category,
      homepage: meta?.homepage,
      installCount: typeof raw.installCount === 'number' ? raw.installCount : catalogEntry?.unique_installs,
      components,
      componentCounts,
    })
  }

  return { installed, available }
}

function readMarketplaces(): PluginMarketplace[] {
  const raw = readJsonFile(join(pluginsRoot(), 'known_marketplaces.json'))
  if (!isRecord(raw)) return []
  const list: PluginMarketplace[] = []
  for (const [name, value] of Object.entries(raw)) {
    if (!isRecord(value)) {
      list.push({ name })
      continue
    }
    const source = isRecord(value.source)
      ? (typeof value.source.url === 'string'
        ? value.source.url
        : typeof value.source.path === 'string' ? value.source.path : undefined)
      : typeof value.source === 'string' ? value.source : undefined
    list.push({
      name,
      source,
      installLocation: typeof value.installLocation === 'string' ? value.installLocation : undefined,
      lastUpdated: typeof value.lastUpdated === 'string' ? value.lastUpdated : undefined,
    })
  }
  return list.sort((a, b) => a.name.localeCompare(b.name))
}

/** Fallback discovery straight from installed_plugins.json when the CLI is unavailable. */
function readInstalledFromDisk(): InstalledPlugin[] {
  const raw = readJsonFile(join(pluginsRoot(), 'installed_plugins.json'))
  if (!isRecord(raw) || !isRecord(raw.plugins)) return []
  const settings = readJsonFile(join(app.getPath('home'), '.claude', 'settings.json'))
  const enabledMap = isRecord(settings) && isRecord(settings.enabledPlugins) ? settings.enabledPlugins : {}

  const fakeInstalled: RawInstalledPlugin[] = []
  for (const [pluginId, value] of Object.entries(raw.plugins)) {
    if (Array.isArray(value)) {
      const first = value.find(isRecord)
      if (!first) continue
      fakeInstalled.push({
        id: pluginId,
        version: typeof first.version === 'string' ? first.version : undefined,
        scope: typeof first.scope === 'string' ? first.scope : 'user',
        enabled: enabledMap[pluginId] !== false,
        installPath: typeof first.installPath === 'string' ? first.installPath : undefined,
        installedAt: typeof first.installedAt === 'string' ? first.installedAt : undefined,
        lastUpdated: typeof first.lastUpdated === 'string' ? first.lastUpdated : undefined,
      })
    } else if (isRecord(value)) {
      fakeInstalled.push({
        id: pluginId,
        version: typeof value.version === 'string' ? value.version : undefined,
        scope: 'user',
        enabled: enabledMap[pluginId] !== false,
        installPath: typeof value.installPath === 'string' ? value.installPath : undefined,
        installedAt: typeof value.installedAt === 'string' ? value.installedAt : undefined,
        lastUpdated: typeof value.lastUpdated === 'string' ? value.lastUpdated : undefined,
      })
    }
  }
  return buildPluginList(fakeInstalled, [], readCatalogCache()).installed
}

export async function listPlugins(cwd?: string): Promise<PluginsListResult> {
  const marketplaces = readMarketplaces()
  const catalog = readCatalogCache()
  const cliPath = await resolveClaudeCliPath()

  if (!cliPath) {
    return {
      cliAvailable: false,
      installed: readInstalledFromDisk(),
      available: [],
      marketplaces,
      error: 'claude CLI not found',
    }
  }

  try {
    const { stdout } = await runExec(cliPath, ['plugin', 'list', '--json', '--available'], LIST_TIMEOUT_MS, cwd)
    const parsed = parseCliJsonOutput(stdout)
    const record = isRecord(parsed) ? parsed : {}
    const marketplaceRoots: Record<string, string> = {}
    for (const marketplace of marketplaces) {
      if (marketplace.installLocation) marketplaceRoots[marketplace.name] = marketplace.installLocation
    }
    const { installed, available } = buildPluginList(record.installed, record.available, catalog, marketplaceRoots)
    return { cliAvailable: true, installed, available, marketplaces }
  } catch (err) {
    const error = err as Error & { stdout?: string; stderr?: string }
    const detail = parseCliErrorMessage(error.stdout) || parseCliErrorMessage(error.stderr) || error.message
    return {
      cliAvailable: true,
      installed: readInstalledFromDisk(),
      available: [],
      marketplaces,
      error: detail,
    }
  }
}

function parseCliErrorMessage(output?: string): string | undefined {
  if (!output) return undefined
  const parsed = parseCliJsonOutput(output)
  if (isRecord(parsed)) {
    for (const key of ['error', 'message']) {
      if (typeof parsed[key] === 'string' && parsed[key]) return parsed[key] as string
    }
  }
  const text = output.trim()
  return text ? text.split(/\r?\n/).slice(-3).join(' ').slice(0, 400) : undefined
}

async function runPluginCli(args: string[], timeout = MUTATION_TIMEOUT_MS, cwd?: string): Promise<PluginMutationResult> {
  const cliPath = await resolveClaudeCliPath()
  if (!cliPath) return { success: false, error: 'claude CLI not found' }
  try {
    const { stdout } = await runExec(cliPath, args, timeout, cwd)
    const parsed = parseCliJsonOutput(stdout)
    return { success: true, data: parsed ?? (stdout || undefined) }
  } catch (err) {
    const error = err as Error & { stdout?: string; stderr?: string }
    return {
      success: false,
      error: parseCliErrorMessage(error.stdout) || parseCliErrorMessage(error.stderr) || error.message,
    }
  }
}

function scopeArgs(scope: PluginScope | undefined): string[] {
  return scope ? ['-s', scope] : []
}

export function registerPluginsIPCHandlers(): void {
  ipcMain.handle('plugins:list', async (_event, cwd?: string) => listPlugins(cwd))

  ipcMain.handle('plugins:install', async (_event, pluginId: string, scope: PluginScope = 'user', cwd?: string) => {
    if (!pluginId || typeof pluginId !== 'string') return { success: false, error: 'pluginId is required' }
    return runPluginCli(['plugin', 'install', pluginId, ...scopeArgs(scope), '-y', '--json'], MUTATION_TIMEOUT_MS, cwd)
  })

  ipcMain.handle('plugins:uninstall', async (_event, pluginId: string, scope: PluginScope = 'user', cwd?: string) => {
    if (!pluginId || typeof pluginId !== 'string') return { success: false, error: 'pluginId is required' }
    return runPluginCli(['plugin', 'uninstall', pluginId, ...scopeArgs(scope), '-y', '--json'], MUTATION_TIMEOUT_MS, cwd)
  })

  ipcMain.handle('plugins:enable', async (_event, pluginId: string, scope?: PluginScope, cwd?: string) => {
    if (!pluginId || typeof pluginId !== 'string') return { success: false, error: 'pluginId is required' }
    return runPluginCli(['plugin', 'enable', pluginId, ...scopeArgs(scope), '--json'], MUTATION_TIMEOUT_MS, cwd)
  })

  ipcMain.handle('plugins:disable', async (_event, pluginId: string, scope?: PluginScope, cwd?: string) => {
    if (!pluginId || typeof pluginId !== 'string') return { success: false, error: 'pluginId is required' }
    return runPluginCli(['plugin', 'disable', pluginId, ...scopeArgs(scope), '--json'], MUTATION_TIMEOUT_MS, cwd)
  })

  ipcMain.handle('plugins:addMarketplace', async (_event, source: string) => {
    const trimmed = typeof source === 'string' ? source.trim() : ''
    if (!trimmed) return { success: false, error: 'source is required' }
    return runPluginCli(['plugin', 'marketplace', 'add', trimmed, '--scope', 'user', '--json'])
  })
}
