import { electronAPI } from './_context'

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

const EMPTY_LIST: PluginsListResult = {
  cliAvailable: false,
  installed: [],
  available: [],
  marketplaces: [],
}

export const plugins = {
  list: (cwd?: string): Promise<PluginsListResult> =>
    // type-assertion: electronAPI 面向 IPC 透传声明为 unknown，主进程返回 PluginsListResult
    (electronAPI?.plugins?.list(cwd) || Promise.resolve(EMPTY_LIST)) as Promise<PluginsListResult>,
  install: (pluginId: string, scope: PluginScope = 'user', cwd?: string): Promise<PluginMutationResult> =>
    (electronAPI?.plugins?.install(pluginId, scope, cwd) || Promise.resolve({ success: false, error: 'electronAPI unavailable' })) as Promise<PluginMutationResult>,
  uninstall: (pluginId: string, scope: PluginScope = 'user', cwd?: string): Promise<PluginMutationResult> =>
    (electronAPI?.plugins?.uninstall(pluginId, scope, cwd) || Promise.resolve({ success: false, error: 'electronAPI unavailable' })) as Promise<PluginMutationResult>,
  enable: (pluginId: string, scope?: PluginScope, cwd?: string): Promise<PluginMutationResult> =>
    (electronAPI?.plugins?.enable(pluginId, scope, cwd) || Promise.resolve({ success: false, error: 'electronAPI unavailable' })) as Promise<PluginMutationResult>,
  disable: (pluginId: string, scope?: PluginScope, cwd?: string): Promise<PluginMutationResult> =>
    (electronAPI?.plugins?.disable(pluginId, scope, cwd) || Promise.resolve({ success: false, error: 'electronAPI unavailable' })) as Promise<PluginMutationResult>,
  addMarketplace: (source: string): Promise<PluginMutationResult> =>
    (electronAPI?.plugins?.addMarketplace(source) || Promise.resolve({ success: false, error: 'electronAPI unavailable' })) as Promise<PluginMutationResult>,
}
