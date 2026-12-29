import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import type { ClaudeMcpState, PiMcpState } from '@/types/electron'
import {
  BUILTIN_MCP_PRESETS,
  BUILTIN_MCP_SOURCE,
  DEPRECATED_BUILTIN_KEY_ALIASES,
  isBuiltinServer,
} from '@/lib/builtinMcp'

/** 内置 MCP 依赖命令的检测结果（来自 electron 的 EnvItemStatus）*/
export interface McpDependencyStatus {
  available: boolean
  version: string | null
  path: string | null
}

/** 内置 MCP 依赖安装进度（来自 electron 的 InstallProgress）*/
export interface McpInstallProgress {
  stage: 'downloading' | 'installing' | 'verifying' | 'done' | 'error'
  message: string
  percent?: number
}

export type MCPServerType = 'stdio' | 'sse' | 'http'

export interface MCPServer {
  id: string
  name: string
  command: string
  args: string[]
  env: Record<string, string>
  enabled: boolean
  type?: MCPServerType
  url?: string
  headers?: Record<string, string>
  _source?: string
  /** 内置预设配置版本号，用于检测预设 config 变更并自动更新 */
  _configVersion?: number
}

export interface McpToolInfo {
  name: string
  description?: string
  annotations?: {
    readOnly?: boolean
    destructive?: boolean
    openWorld?: boolean
  }
}

export interface McpProbeResult {
  status: 'connected' | 'failed' | 'probing'
  serverInfo?: { name: string; version: string }
  tools?: McpToolInfo[]
  error?: string
  /** 探测时真正 spawn 的 command + args（内置服务器会被解析器改写） */
  effectiveCommand?: string
  probedAt?: number
}

export interface McpRuntimeStatus {
  name: string
  status: 'connected' | 'failed' | 'needs-auth' | 'pending' | 'disabled'
  serverInfo?: { name: string; version: string }
  error?: string
  tools?: McpToolInfo[]
}

import { api } from '@/services/electronAPI'

const MCP_STORAGE_KEY = 'claude_desktop_mcp_servers'

/** Strip Vue reactive Proxy — Electron IPC uses structured clone which
 *  cannot serialize Proxy objects, causing "An object could not be cloned". */
function toPlain<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj))
}

export const useMcpStore = defineStore('mcp', () => {
  const servers = ref<Record<string, MCPServer>>({})
  const runtimeStatus = ref<McpRuntimeStatus[]>([])
  const loading = ref(false)
  const runtimeLoading = ref(false)
  const error = ref<string | null>(null)
  const activeSessionId = ref<string | null>(null)
  const probeResults = ref<Record<string, McpProbeResult>>({})

  // ── 内置 MCP 依赖检测 / 一键安装 ──
  /** 按命令名（如 'uvx' / 'npx'）缓存的依赖检测结果 */
  const dependencyStatus = ref<Record<string, McpDependencyStatus>>({})
  /** 当前正在安装的安装器标识（如 'uv'），null 表示空闲 */
  const installingDependency = ref<string | null>(null)
  /** 当前安装进度（仅 installingDependency 非空时有效） */
  const installProgress = ref<McpInstallProgress | null>(null)
  /** 最近一次依赖安装失败的错误信息（成功后清空） */
  const installError = ref<string | null>(null)
  /** electron IPC 进度订阅句柄，store 销毁时复用 */
  let installProgressUnsub: (() => void) | null = null

  // ── 内置预设本地化（uvx/npx → 一次性安装） ──
  /** 正在后台本地化的预设 key；UI 据此显示「正在本地化」 */
  const localizingPresets = ref<Record<string, boolean>>({})
  /** 已确认本地直连的预设 key（本次运行内）；下次会话 spawn 起不再付 launcher 成本 */
  const localizedPresets = ref<Record<string, boolean>>({})

  /** 当前会被注入到 claude-code CLI 的 MCP 服务器名列表（用于「已加载」徽标） */
  const activeMcpNames = ref<string[]>([])

  const serverList = computed(() => Object.entries(servers.value).map(([name, server]) => ({
    ...server,
    name
  })))

  const enabledCount = computed(() =>
    Object.values(servers.value).filter(s => s.enabled !== false).length
  )

  const serverCount = computed(() => Object.keys(servers.value).length)

  /** Normalize raw server data from IPC or localStorage into MCPServer records */
  function normalizeServers(raw: Record<string, unknown>): Record<string, MCPServer> {
    // Handle double-nested { mcpServers: { ... } } that may slip through
    const wrapped = raw.mcpServers
    if (wrapped && typeof wrapped === 'object' && !raw.command && !raw.type) {
      raw = wrapped as Record<string, unknown>
    }

    const result: Record<string, MCPServer> = {}
    for (const [name, entry] of Object.entries(raw)) {
      const server = entry as Partial<MCPServer> | null
      if (!server || typeof server !== 'object') continue
      // Skip keys that look like wrapper objects rather than server configs
      if (name === 'mcpServers') continue
      result[name] = {
        id: server.id || crypto.randomUUID(),
        name: server.name || name,
        command: server.command ?? '',
        args: server.args || [],
        env: server.env || {},
        enabled: server.enabled !== false,
        type: server.type,
        url: server.url,
        headers: server.headers,
        _source: server._source,
        _configVersion: server._configVersion,
      }
    }
    return result
  }

  /**
   * 同步内置 MCP 预设到已加载的服务器列表。
   *
   * 行为约定：
   * - 内置预设默认 **disabled**（它们依赖 uv/npx 与浏览器扩展等外部环境，
   *   自动启用可能触发连接失败）。用户在 UI 上手动开启后才生效。
   * - 如果某个内置服务器已经存在于配置中（用户之前开关过/改过），**保留
   *   用户的现有状态**（enabled、args、env 等都不覆盖），只补上 `_source`
   *   标记与缺失字段。
   * - 仅在内存里合并；持久化由调用方（fetchServers）在有变化时触发一次。
   *
   * @returns 是否发生了变更（需要持久化）
   */
  function syncBuiltinServers(existing: Record<string, MCPServer>): { servers: Record<string, MCPServer>; changed: boolean } {
    let changed = false
    const merged: Record<string, MCPServer> = { ...existing }

    // 迁移历史 key：把 DEPRECATED_BUILTIN_KEY_ALIASES 里记录的旧 key 记录
    // 搬到新 key（保留用户 enabled/args/env 等状态），并删除旧 key。
    // 这一步必须先做，否则旧记录（如 'computer-use'）会继续被
    // buildEnabledMcpConfig 注入 CLI，触发引擎保留名检查导致 exit(1)。
    for (const [oldKey, newKey] of Object.entries(DEPRECATED_BUILTIN_KEY_ALIASES)) {
      const legacy = merged[oldKey]
      if (!legacy) continue
      // 新 key 已有记录：旧 key 直接丢弃（新记录优先，避免覆盖用户在新 key 下的最新状态）
      if (!merged[newKey]) {
        merged[newKey] = { ...legacy, _source: BUILTIN_MCP_SOURCE }
      }
      delete merged[oldKey]
      changed = true
    }

    for (const preset of BUILTIN_MCP_PRESETS) {
      const current = merged[preset.key]
      if (current) {
        // 检测预设配置版本是否变更（如 command 从 npx 改为 cua-driver）。
        // 版本不匹配时，用预设最新 config 覆盖 command/args/env/type/url/headers，
        // 但保留用户的 enabled 状态和 id/name。
        const presetVersion = preset.configVersion
        if (presetVersion !== undefined && current._configVersion !== presetVersion) {
          merged[preset.key] = {
            ...current,
            command: preset.config.command ?? '',
            args: preset.config.args ?? [],
            env: preset.config.env ?? {},
            type: preset.config.type,
            url: preset.config.url,
            headers: preset.config.headers,
            _source: BUILTIN_MCP_SOURCE,
            _configVersion: presetVersion,
          }
          changed = true
          continue
        }
        // 已存在且版本匹配：保留用户状态，仅确保 _source 标记存在
        if (current._source !== BUILTIN_MCP_SOURCE) {
          merged[preset.key] = { ...current, _source: BUILTIN_MCP_SOURCE }
          changed = true
        }
        continue
      }

      // 不存在：注入默认（disabled）的内置服务器
      merged[preset.key] = {
        id: crypto.randomUUID(),
        name: preset.name,
        command: preset.config.command ?? '',
        args: preset.config.args ?? [],
        env: preset.config.env ?? {},
        enabled: false,
        type: preset.config.type,
        url: preset.config.url,
        headers: preset.config.headers,
        _source: BUILTIN_MCP_SOURCE,
        _configVersion: preset.configVersion,
      }
      changed = true
    }

    return { servers: merged, changed }
  }

  async function fetchServers() {
    loading.value = true
    error.value = null
    try {
      let rawServers: Record<string, MCPServer> = {}
      const data = await api.mcp.getServers()
      if (data?.mcpServers) {
        rawServers = normalizeServers(data.mcpServers)
      } else {
        // Fallback: load from localStorage
        const stored = localStorage.getItem(MCP_STORAGE_KEY)
        if (stored) {
          rawServers = normalizeServers(JSON.parse(stored))
        }
      }

      // 注入/同步内置 MCP 预设（默认 disabled，不覆盖用户已改过的状态）
      const { servers: merged, changed } = syncBuiltinServers(rawServers)
      servers.value = merged

      // 把新增的内置预设持久化一次，保证下次加载时状态一致
      if (changed) {
        try {
          await api.mcp.updateServers(toPlain(merged))
        } catch (err) {
          console.error('Failed to persist builtin MCP presets:', err)
        }
      }
      if (changed) {
        localStorage.setItem(MCP_STORAGE_KEY, JSON.stringify(merged))
      }
    } catch (err) {
      console.error('Failed to fetch MCP servers:', err)
      error.value = 'Failed to connect to API'
    } finally {
      loading.value = false
    }

    // 拉完服务器列表后，顺手把内置 MCP 的依赖命令也探一遍，让 UI 立刻
    // 显示「已安装/未安装」状态。失败不阻塞 fetchServers 主流程。
    checkAllBuiltinDependencies().catch(err =>
      console.warn('Failed to check builtin MCP dependencies:', err)
    )
    // 同步「会被注入到 CLI」的服务器名列表，供 UI 显示「已加载到 Claude Code」徽标
    fetchActiveMcpNames().catch(() => {})
  }

  /**
   * 并行检测所有内置 MCP 预设声明的依赖命令是否在 PATH 上可用，
   * 把结果写入 dependencyStatus（按命令名去重）。
   */
  /**
   * 拉取当前会被注入到 claude-code CLI 的 MCP 服务器名列表。
   *
   * 这是「真正能在对话里调到的服务器」的权威列表（buildArgs 写出去的就是它）。
   * 启用 / 禁用 / 安装依赖完成后都应该刷新一次，让 UI 上「已加载到 CLI」徽标
   * 始终反映真实状态。
   */
  async function fetchActiveMcpNames(): Promise<void> {
    try {
      const names = await api.mcp.getActiveMcpNames()
      activeMcpNames.value = Array.isArray(names) ? names : []
    } catch (err) {
      console.warn('Failed to fetch active MCP names:', err)
    }
  }

  // ── Pi 引擎的 MCP 实况 (#53) ──
  /** null = 尚未拉取，或当前引擎不是 pi */
  const piState = ref<PiMcpState | null>(null)

  /** 会被 pi 连上的服务器（按面板 key），和 activeMcpNames 是两条引擎各自的账 */
  const piActiveNames = computed(() =>
    (piState.value?.configured ?? []).filter(item => item.enabled).map(item => item.sourceKey),
  )

  async function fetchPiState(): Promise<void> {
    try {
      const state = await api.mcp.getPiState()
      piState.value = state && typeof state === 'object' ? state : null
    } catch (err) {
      console.warn('Failed to fetch pi MCP state:', err)
      piState.value = null
    }
  }

  /**
   * 开关一条用户自有的 pi server：只改那一条的 enabled，不把它的配置接管过来。
   *
   * 失败原因原样带回，由调用方把开关弹回原位并出本地化文案 —— 界面不能显示一个
   * 磁盘上没发生过的状态。
   */
  async function togglePiForeignServer(
    name: string,
    enabled: boolean,
  ): Promise<{ ok: boolean; reason?: string }> {
    const result = await api.mcp.setPiServerEnabled(name, enabled)
    if (!result?.ok) return { ok: false, reason: result?.reason || 'write-failed' }
    await fetchPiState()
    return { ok: true }
  }

  /**
   * 面板改动会让主进程重新投影，所以正在展示 pi 实况时要跟着刷新。
   * 只在已经拉过时刷新 —— 纯 Claude 的配置没有理由去读用户自己的 pi 文件。
   */
  function refreshPiStateIfShown(): void {
    if (piState.value !== null) fetchPiState().catch(() => {})
  }

  // ── Claude 引擎原生配置（~/.claude.json user/local scope）──
  const claudeState = ref<ClaudeMcpState | null>(null)
  const claudeProjectRoot = ref('')

  async function fetchClaudeState(projectRoot: string): Promise<void> {
    claudeProjectRoot.value = projectRoot
    try {
      const state = await api.mcp.getClaudeState(projectRoot)
      claudeState.value = state && typeof state === 'object' ? state : null
    } catch (err) {
      console.warn('Failed to fetch Claude MCP state:', err)
      claudeState.value = null
    }
  }

  /** 开关一条 Claude 原生 server（写项目级 disabledMcpServers）；失败原因原样带回 */
  async function toggleClaudeServer(
    name: string,
    enabled: boolean,
  ): Promise<{ ok: boolean; reason?: string }> {
    const result = await api.mcp.setClaudeServerEnabled(name, enabled, claudeProjectRoot.value)
    if (!result?.ok) return { ok: false, reason: result?.reason || 'write-failed' }
    await fetchClaudeState(claudeProjectRoot.value)
    return { ok: true }
  }

  /** 托管配置变动会影响「同名覆盖」标记，正在展示时刷新一次 */
  function refreshClaudeStateIfShown(): void {
    if (claudeState.value !== null) fetchClaudeState(claudeProjectRoot.value).catch(() => {})
  }

  async function checkAllBuiltinDependencies() {
    const commands = new Set<string>()
    for (const preset of BUILTIN_MCP_PRESETS) {
      if (preset.dependency?.command) commands.add(preset.dependency.command)
    }
    await Promise.allSettled(
      Array.from(commands).map(async cmd => {
        const result = await api.mcp.checkDependency(cmd)
        if (result && typeof result === 'object') {
          dependencyStatus.value = { ...dependencyStatus.value, [cmd]: result }
        }
      })
    )
  }

  /**
   * 单独检测某个命令（用于安装后立刻刷新状态）。
   */
  async function checkDependency(command: string): Promise<McpDependencyStatus | null> {
    const result = await api.mcp.checkDependency(command)
    if (result && typeof result === 'object') {
      dependencyStatus.value = { ...dependencyStatus.value, [command]: result }
      return result
    }
    return null
  }

  /**
   * 一键安装某个依赖（当前 installer 仅支持 'uv'，安装后会提供 uvx 命令）。
   *
   * 副作用：
   * - 订阅 mcp:installProgress 通道实时更新 installProgress；
   * - 完成后重新 checkAllBuiltinDependencies；
   * - 若安装成功，对所有依赖该命令的内置 MCP 自动 probe 一次，让连接状态即时刷新。
   */
  async function installDependency(installer: 'uv'): Promise<{ success: boolean; error?: string }> {
    if (installingDependency.value) {
      return { success: false, error: 'Another installation is in progress' }
    }
    installingDependency.value = installer
    installError.value = null
    installProgress.value = { stage: 'downloading', message: 'Starting...', percent: 0 }

    // 订阅安装进度
    installProgressUnsub?.()
    installProgressUnsub = api.mcp.onInstallProgress((progress: McpInstallProgress) => {
      installProgress.value = progress
    })

    try {
      const result = await api.mcp.installDependency(installer)
      if (result?.success) {
        // 重新检测所有依赖，并对依赖刚装好的命令的内置 MCP 触发一次 probe
        await checkAllBuiltinDependencies()
        for (const preset of BUILTIN_MCP_PRESETS) {
          if (preset.dependency?.installer === installer) {
            probeServer(preset.key).catch(() => {})
          }
        }
        return { success: true }
      }
      installError.value = result?.error || 'Installation failed'
      return { success: false, error: installError.value || undefined }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      installError.value = msg
      return { success: false, error: msg }
    } finally {
      installingDependency.value = null
      installProgressUnsub?.()
      installProgressUnsub = null
    }
  }

  /**
   * 把一条内置预设从 uvx/npx 形态就地本地化（`uv tool install` / `npm install -g`）。
   *
   * 由 `toggleServerEnabled` 在用户**启用**内置预设时后台触发 —— 启用的那一刻就是
   * 授权往这台机器上写这个包的信号，没启用过的永远不碰。
   *
   * 纯增益路径，四条都不打扰用户：
   * - 主进程判断该不该装（非 launcher 形态 / 用户改写过 command → not-applicable）；
   * - 已本地直连 → already-local，什么都不做；
   * - 失败只写 console，配置一个字不改，下次 spawn 照旧回落到钉版本 launcher；
   * - 成功才刷新依赖状态并 probe 这一条，让 UI 立刻反映「本地直连」。
   *
   * 已存在的会话不受影响：本地入口在下次 spawn 才被 resolver 取用。
   */
  async function localizeBuiltinPreset(name: string): Promise<void> {
    if (localizingPresets.value[name] || localizedPresets.value[name]) return
    const server = servers.value[name]
    if (!server) return

    localizingPresets.value = { ...localizingPresets.value, [name]: true }
    try {
      const result = await api.mcp.localizeBuiltin(name, {
        type: server.type,
        command: server.command,
        // server 来自响应式 store，args 是 Vue Proxy 数组；必须拷成普通数组再走 IPC
        args: [...(server.args ?? [])],
      })
      if (result?.status === 'localized' || result?.status === 'already-local') {
        localizedPresets.value = { ...localizedPresets.value, [name]: true }
        if (result.status === 'localized') {
          // 与 installDependency 同一套收尾：依赖状态跟着变，这条服务器重连一次。
          await checkAllBuiltinDependencies()
        }
        // 本地就已经装好时也探测一次，让面板立刻看到真实工具列表与连接结果。
        await probeServer(name).catch(() => {})
      } else if (result?.status === 'failed') {
        console.warn(`Failed to localize builtin MCP "${name}":`, result.error)
      }
    } catch (err) {
      console.warn(`Failed to localize builtin MCP "${name}":`, err)
    } finally {
      const next = { ...localizingPresets.value }
      delete next[name]
      localizingPresets.value = next
    }
  }

  async function fetchRuntimeStatus() {
    runtimeLoading.value = true
    try {
      const claudeCode = api.claudeCode
      if (!claudeCode?.getMcpStatus) return

      // 1. 找一个正在运行的 engine session。
      //    MCP 连接只在 engine session 启动后才会建立（由 engine 在
      //    initialize 时去 spawn stdio / 连 SSE / HTTP），所以没有
      //    active session 就拿不到 runtime 状态。
      let sessionId: string | null = null
      if (typeof claudeCode.getActiveSessions === 'function') {
        const sessions = await claudeCode.getActiveSessions()
        if (Array.isArray(sessions) && sessions.length > 0) {
          const first = sessions[0] as { sessionId?: string; id?: string }
          sessionId = first.sessionId ?? first.id ?? null
        }
      }

      if (!sessionId) {
        activeSessionId.value = null
        runtimeStatus.value = []
        return
      }

      // 2. 拉取该 session 的 MCP 运行时状态。
      //    引擎返回的 schema 是 { mcpServers: McpServerStatus[] }
      //    （见 engine/src/cli/print.ts:2972-2975 的 mcp_status handler）
      const data = await claudeCode.getMcpStatus(sessionId)
      const payload = data as { mcpServers?: McpRuntimeStatus[] } | null | undefined
      if (payload && Array.isArray(payload.mcpServers)) {
        runtimeStatus.value = payload.mcpServers
        activeSessionId.value = sessionId
      } else {
        activeSessionId.value = sessionId
        runtimeStatus.value = []
      }
    } catch (err) {
      console.error('Failed to fetch runtime status:', err)
    } finally {
      runtimeLoading.value = false
    }
  }

  async function addServer(name: string, server: Omit<MCPServer, 'id' | 'name'>) {
    try {
      const newServer = { ...server, id: crypto.randomUUID(), name }
      await api.mcp.addServer(name, toPlain(server))
      servers.value = { ...servers.value, [name]: newServer }
      localStorage.setItem(MCP_STORAGE_KEY, JSON.stringify(servers.value))
      refreshPiStateIfShown()
      refreshClaudeStateIfShown()
    } catch (err) {
      console.error('Failed to add MCP server:', err)
      throw err
    }
  }

  async function updateServer(name: string, server: Omit<MCPServer, 'id' | 'name'>, originalName?: string) {
    try {
      let updated = { ...servers.value }

      if (originalName && originalName !== name) {
        const original = servers.value[originalName]
        delete updated[originalName]
        updated[name] = { ...server, id: original?.id || crypto.randomUUID(), name, _source: original?._source }
      } else {
        const original = servers.value[name]
        updated[name] = { ...server, id: original?.id || crypto.randomUUID(), name, _source: original?._source }
      }

      await api.mcp.updateServers(toPlain(updated))
      servers.value = updated
      localStorage.setItem(MCP_STORAGE_KEY, JSON.stringify(servers.value))
      refreshPiStateIfShown()
      refreshClaudeStateIfShown()
      return true
    } catch (err) {
      console.error('Failed to update MCP server:', err)
      throw err
    }
  }

  async function deleteServer(name: string) {
    // 内置 MCP 不允许删除，只能在 UI 上关闭。删除后下次 fetchServers
    // 会重新注入，对用户来说就是「删不掉」，所以直接拦截并提示。
    if (isBuiltinServer(servers.value[name])) {
      throw new Error('builtinServerCannotDelete')
    }
    if (servers.value[name]?._source === 'claude.json') {
      throw new Error('claudeConfigServerReadonly')
    }
    try {
      await api.mcp.deleteServer(name)
      const updated = { ...servers.value }
      delete updated[name]
      servers.value = updated
      localStorage.setItem(MCP_STORAGE_KEY, JSON.stringify(servers.value))
      refreshPiStateIfShown()
      refreshClaudeStateIfShown()
      return true
    } catch (err) {
      console.error('Failed to delete MCP server:', err)
      throw err
    }
  }

  async function toggleServerEnabled(name: string, enabled: boolean) {
    if (servers.value[name]?._source === 'claude.json') {
      throw new Error('claudeConfigServerReadonly')
    }
    try {
      const updated = { ...servers.value }
      if (updated[name]) {
        updated[name] = { ...updated[name], enabled }
      }

      try {
        await api.mcp.toggleEnabled(name, enabled)
      } catch {
        await api.mcp.updateServers(toPlain(updated))
      }
      servers.value = updated
      localStorage.setItem(MCP_STORAGE_KEY, JSON.stringify(servers.value))
      // 启用/禁用会改变下次 CLI spawn 时实际加载的 MCP 列表，立刻刷新一次
      fetchActiveMcpNames().catch(() => {})
      refreshPiStateIfShown()
      refreshClaudeStateIfShown()
      // 启用内置预设 = 用户授权这条预设在这台机器上跑。顺手把它从 uvx/npx 形态
      // 一次性本地化，免掉以后每次 spawn 都要付的包解析握手。后台跑，不 await：
      // 装不装得上都不该影响这个开关本身。
      if (enabled && isBuiltinServer(updated[name])) {
        void localizeBuiltinPreset(name)
      }
    } catch (err) {
      console.error('Failed to toggle MCP server:', err)
      await fetchServers()
    }
  }

  async function reconnectServer(serverName: string) {
    if (!activeSessionId.value) return
    try {
      await api.mcp.reconnectServer(activeSessionId.value, serverName)
    } catch (err) {
      console.error('Failed to reconnect server:', err)
    }
  }

  async function toggleServerRuntime(serverName: string, enabled: boolean) {
    if (!activeSessionId.value) return
    try {
      await api.mcp.toggleServerRuntime(activeSessionId.value, serverName, enabled)
    } catch (err) {
      console.error('Failed to toggle server runtime:', err)
    }
  }

  async function saveJsonConfig(jsonStr: string) {
    try {
      const parsed = JSON.parse(jsonStr) as Record<string, Omit<MCPServer, 'id' | 'name'>>

      // 保留两类不可通过 JSON 编辑覆盖的服务器：
      //   1. _source === 'claude.json'：由 Claude CLI 管理，只读
      //   2. _source === 'builtin'    ：内置预设，状态由列表页开关管理
      const preservedServers: Record<string, MCPServer> = {}
      for (const [name, server] of Object.entries(servers.value)) {
        if (server._source === 'claude.json' || server._source === BUILTIN_MCP_SOURCE) {
          preservedServers[name] = server
        }
      }

      const settingsServers: Record<string, MCPServer> = {}
      for (const [name, server] of Object.entries(parsed)) {
        settingsServers[name] = { ...server, id: crypto.randomUUID(), name, _source: 'settings.json' }
      }

      const merged = { ...preservedServers, ...settingsServers }

      await api.mcp.updateServers(toPlain(merged))
      servers.value = merged
      localStorage.setItem(MCP_STORAGE_KEY, JSON.stringify(servers.value))
      refreshPiStateIfShown()
      refreshClaudeStateIfShown()
    } catch (err) {
      console.error('Failed to save MCP config:', err)
      throw err
    }
  }

  function getRuntimeStatusForServer(name: string): McpRuntimeStatus | undefined {
    return runtimeStatus.value.find(s => s.name === name)
  }

  function getProbeResult(name: string): McpProbeResult | undefined {
    return probeResults.value[name]
  }

  async function probeServer(name: string) {
    const server = servers.value[name]
    const claudeEntry = claudeState.value?.servers.find(item => item.name === name)
    if (!server && !claudeEntry) return

    probeResults.value = {
      ...probeResults.value,
      [name]: { status: 'probing', probedAt: Date.now() },
    }

    try {
      const source = server ?? claudeEntry!.config
      const config = {
        type: source.type || 'stdio',
        command: source.command || undefined,
        args: source.args || [],
        env: source.env || {},
        url: source.url || undefined,
        headers: source.headers || {},
      }

      const result = await api.mcp.probeServer(toPlain(config))
      if (result) {
        probeResults.value = {
          ...probeResults.value,
          [name]: {
            ...result,
            probedAt: Date.now(),
          },
        }
      } else {
        probeResults.value = {
          ...probeResults.value,
          [name]: { status: 'failed', error: 'No response from probe', probedAt: Date.now() },
        }
      }
    } catch (err) {
      probeResults.value = {
        ...probeResults.value,
        [name]: {
          status: 'failed',
          error: err instanceof Error ? err.message : String(err),
          probedAt: Date.now(),
        },
      }
    }
  }

  /** Collect all MCP tools from probe results and runtime status */
  const allMcpTools = computed<{ serverName: string; tool: McpToolInfo }[]>(() => {
    const tools: { serverName: string; tool: McpToolInfo }[] = []
    const seen = new Set<string>()

    // 1) From probe results (has description)
    for (const [serverName, probe] of Object.entries(probeResults.value)) {
      if (probe.status === 'connected' && probe.tools) {
        for (const tool of probe.tools) {
          const key = `${serverName}::${tool.name}`
          if (!seen.has(key)) {
            seen.add(key)
            tools.push({ serverName, tool })
          }
        }
      }
    }

    // 2) From runtime status
    for (const rs of runtimeStatus.value) {
      if (rs.tools) {
        for (const tool of rs.tools) {
          const key = `${rs.name}::${tool.name}`
          if (!seen.has(key)) {
            seen.add(key)
            tools.push({ serverName: rs.name, tool })
          }
        }
      }
    }

    return tools
  })

  async function probeAllServers() {
    const names = Object.keys(servers.value).filter(
      n => servers.value[n].enabled !== false
    )
    await Promise.allSettled(names.map(n => probeServer(n)))
  }

  return {
    servers,
    serverList,
    runtimeStatus,
    loading,
    runtimeLoading,
    error,
    activeSessionId,
    probeResults,
    enabledCount,
    serverCount,
    fetchServers,
    fetchRuntimeStatus,
    addServer,
    updateServer,
    deleteServer,
    toggleServerEnabled,
    reconnectServer,
    toggleServerRuntime,
    saveJsonConfig,
    getRuntimeStatusForServer,
    getProbeResult,
    probeServer,
    probeAllServers,
    allMcpTools,
    // 内置 MCP 依赖检测 / 一键安装
    dependencyStatus,
    installingDependency,
    installProgress,
    installError,
    checkDependency,
    checkAllBuiltinDependencies,
    installDependency,
    // 内置预设本地化（启用时后台把 uvx/npx 换成一次性安装）
    localizingPresets,
    localizedPresets,
    localizeBuiltinPreset,
    // CLI 已加载的 MCP 服务器名列表（用于「已加载到 Claude Code」徽标）
    activeMcpNames,
    fetchActiveMcpNames,
    // pi 引擎的 MCP 实况（投影结果 + 用户级 mcp.json 里的外部条目）
    piState,
    piActiveNames,
    fetchPiState,
    togglePiForeignServer,
    // Claude 引擎原生 MCP（~/.claude.json user/local scope）
    claudeState,
    fetchClaudeState,
    toggleClaudeServer,
  }
})
