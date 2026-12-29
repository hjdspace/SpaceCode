import { electronAPI } from './_context'
import type { ClaudeMcpState, PiMcpState } from '@/types/electron'
import type { InstallProgress } from '@/services/electronAPI'

/** mcp:getServers 响应 — 主进程 servers.json 原样透传，键名动态 */
export type McpServersPayload = { mcpServers?: Record<string, unknown> } & Record<string, unknown>

/** mcp:probeServer 响应 — 与 stores/mcp 的 McpProbeResult 同口径（probedAt 由调用方补） */
export interface McpProbeResultDto {
  status: 'connected' | 'failed' | 'probing'
  serverInfo?: { name: string; version: string }
  tools?: Array<{
    name: string
    description?: string
    annotations?: { readOnly?: boolean; destructive?: boolean; openWorld?: boolean }
  }>
  error?: string
  /** 探测时真正 spawn 的 command + args（内置服务器会被解析器改写） */
  effectiveCommand?: string
}

/** mcp:checkDependency 响应 — 主进程 EnvItemStatus（与 stores/mcp 的 McpDependencyStatus 同口径） */
export interface McpDependencyStatusDto {
  available: boolean
  version: string | null
  path: string | null
}

/** mcp:installDependency 响应 */
export interface McpInstallResult {
  success: boolean
  error?: string
}

export const mcp = {
  getServers: (): Promise<McpServersPayload | null> =>
    // type-assertion: electronAPI 面向 IPC 透传声明为 unknown，主进程实际返回 servers.json 投影
    (electronAPI?.mcp?.getServers() || Promise.resolve(null)) as Promise<McpServersPayload | null>,
  updateServers: (servers: Record<string, unknown>): Promise<void> =>
    electronAPI?.mcp?.updateServers(servers) || Promise.resolve(),
  addServer: (name: string, config: unknown): Promise<void> =>
    electronAPI?.mcp?.addServer(name, config) || Promise.resolve(),
  deleteServer: (name: string): Promise<void> =>
    electronAPI?.mcp?.deleteServer(name) || Promise.resolve(),
  toggleEnabled: (name: string, enabled: boolean): Promise<void> =>
    electronAPI?.mcp?.toggleEnabled(name, enabled) || Promise.resolve(),
  reconnectServer: (sessionId: string, serverName: string): Promise<void> =>
    electronAPI?.mcp?.reconnectServer(sessionId, serverName) || Promise.resolve(),
  toggleServerRuntime: (sessionId: string, serverName: string, enabled: boolean): Promise<void> =>
    electronAPI?.mcp?.toggleServerRuntime(sessionId, serverName, enabled) || Promise.resolve(),
  probeServer: (config: unknown): Promise<McpProbeResultDto | null> =>
    // type-assertion: 同 getServers —— IPC 面为 unknown，实际响应是探测结果对象
    (electronAPI?.mcp?.probeServer(config) || Promise.resolve(null)) as Promise<McpProbeResultDto | null>,
  checkDependency: (command: string): Promise<McpDependencyStatusDto | null> =>
    (electronAPI?.mcp?.checkDependency(command) || Promise.resolve(null)) as Promise<McpDependencyStatusDto | null>,
  installDependency: (command: 'uv'): Promise<McpInstallResult | null> =>
    (electronAPI?.mcp?.installDependency(command) || Promise.resolve({ success: false, error: 'electronAPI unavailable' })) as Promise<McpInstallResult | null>,
  // 非桌面端（H5 / IM）没有本机安装这回事，直接报「不适用」让调用方静默跳过
  localizeBuiltin: (
    key: string,
    source: { type?: string; command?: string; args?: string[] },
  ): Promise<{ status: string; error?: string }> =>
    electronAPI?.mcp?.localizeBuiltin?.(key, source) || Promise.resolve({ status: 'not-applicable' }),
  onInstallProgress: (callback: (progress: InstallProgress) => void): (() => void) =>
    // type-assertion: electronAPI 面向 IPC 透传把 progress 声明为 unknown，业务侧回调以 InstallProgress 收窄
    electronAPI?.mcp?.onInstallProgress?.(callback as (progress: unknown) => void) || (() => {}),
  getActiveMcpNames: (): Promise<string[]> =>
    electronAPI?.mcp?.getActiveMcpNames?.() || Promise.resolve([]),
  getPiState: (): Promise<PiMcpState | null> =>
    electronAPI?.mcp?.getPiState?.() || Promise.resolve(null),
  setPiServerEnabled: (name: string, enabled: boolean): Promise<{ ok: boolean; reason?: string }> =>
    electronAPI?.mcp?.setPiServerEnabled?.(name, enabled) || Promise.resolve({ ok: false, error: 'electronAPI unavailable' }),
  getClaudeState: (projectRoot?: string): Promise<ClaudeMcpState | null> =>
    electronAPI?.mcp?.getClaudeState?.(projectRoot) || Promise.resolve(null),
  setClaudeServerEnabled: (
    name: string,
    enabled: boolean,
    projectRoot?: string,
  ): Promise<{ ok: boolean; reason?: string }> =>
    electronAPI?.mcp?.setClaudeServerEnabled?.(name, enabled, projectRoot)
      || Promise.resolve({ ok: false, reason: 'electronAPI-unavailable' }),
}
