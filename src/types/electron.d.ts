/**
 * ElectronAPI — preload.ts 中通过 contextBridge.exposeInMainWorld('electronAPI', ...)
 * 暴露给渲染进程的完整类型声明。
 *
 * 渲染进程通过 window.electronAPI 访问，无需 (window as any) 强制转换。
 */
import type {
  FileEntry,
  FileStat,
  FileSearchEntry,
  DebugFileEntry,
  TraceSessionEntry,
  AgentTraceEvent,
  TokenStatsResult,
  ExternalEditor,
  CronTask,
  CronRunEntry,
  CliDetectionResult,
  EnvironmentCheckResult,
  ProxyStatus,
  InstallProgress,
  ArtifactEntry,
  ArtifactsWatchStatus,
  DesignSystemSummary,
} from '@/services/electronAPI'
import type { GitRendererApi } from '@/shared/channels/git'
import type { TerminalRendererApi, TerminalEventApi } from '@/shared/channels/terminal'
import type { UpdateRendererApi, UpdateEventApi } from '@/shared/channels/update'
import type { VoiceRendererApi, VoiceEventApi } from '@/shared/channels/voice'
import type { TodoRendererApi, TodoEventApi } from '@/shared/channels/todo'
import type { FactoryRendererApi, FactoryEventApi } from '@/shared/channels/factory'
import type { ClaudeCodeRendererApi, ClaudeCodeEventApi } from '@/shared/channels/claudeCode'
import type { MemoryRendererApi } from '@/shared/channels/memory'
import type { SuperAgentRendererApi } from '@/shared/channels/superAgent'
import type { TeamRendererApi, TeamEventApi } from '@/shared/channels/team'
import type { QueueRendererApi, QueueEventApi } from '@/shared/channels/queue'
import type { DesignExportRequest, DesignExportResult } from '@/shared/designExport'
import type { EffortLevel } from '@/shared/effort'
import type { ImageModelListResult } from '@/shared/imageGenModels'
import type {
SkillManagerOverview,
SkillManagerSettings,
SkillSummary,
SkillDetail,
DeleteCenterSkillPreview,
AddCenterSkillInput,
AddCenterSkillPreview,
AddCenterSkillDecision,
AddCenterSkillResult,
InstallMode,
DistributionPreview,
DistributionResult,
AdoptOption,
AdoptPreview,
AdoptBatchItem,
AdoptBatchResult,
AgentInventoryScanResult,
AgentSkillInventoryAgent,
UnmanagedItemDto,
SkillPackSummary,
SkillPackDetail,
UpsertPackInput,
DeletePackPreview,
RemovePackFromAgentPreview,
RemovePackFromAgentResult,
CopySyncPreview,
CopySyncResult,
CopySyncAction,
CopyTargetDiffPreview,
DiagnosisIssue,
AgentSummary,
AgentDetail,
} from '@/types/skillManagerV2'

import type {
  TraceSessionList,
  TraceSession,
  TraceCallRecord,
} from '@/types/trace'

import type {
  SessionTurnCheckpoint,
  TurnCheckpointDiffResult,
  SessionFileDiffResult,
} from '@/types/turnCheckpoint'

import type {
  CuaDriverStatus,
  CuaDriverUpdateInfo,
  CuaDriverPermissions,
  HealthCheck,
  McpToolResult,
} from '@/types/computerUse'

import type {
  BrowserUseStatus,
  BrowserUseUpdateInfo,
  BrowserUseHealthCheck,
  BrowserUseInstallProgress,
  BrowserUseInstallOptions,
  BrowserUseToolResult,
  BrowserUseLiveSnapshot,
  BrowserUseAgentConfig,
} from '@/types/browserUse'

import type {
  PetConfig,
  PetPreferences,
  PetSyncPayload,
  PetWindowEvent,
} from './pet'

// ── 子接口定义 ──────────────────────────────────────────────────

export interface ElectronWindowAPI {
  minimize: () => void
  toggleMaximize: () => void
  close: () => void
  isMaximized: () => Promise<boolean>
  onMaximizeChanged: (callback: (maximized: boolean) => void) => () => void
}

export interface ElectronTerminalAPI extends TerminalRendererApi, TerminalEventApi {}

export interface ElectronGitAPI extends GitRendererApi {
  onStatusChanged: (callback: () => void) => () => void
}

// memory 面从 channel 定义表派生
export interface ElectronMemoryAPI extends MemoryRendererApi {}

// factory 面从 channel 定义表派生
export interface ElectronFactoryAPI extends FactoryRendererApi, FactoryEventApi {}

// superAgent 面从 channel 定义表派生
export interface ElectronSuperAgentAPI extends SuperAgentRendererApi {}

// team 面从 channel 定义表派生（持久 Teammate 团队域，PA-03）
export interface ElectronTeamAPI extends TeamRendererApi, TeamEventApi {}

// queue 面从 channel 定义表派生（消息队列持久化投影，#162）
export interface ElectronQueueAPI extends QueueRendererApi, QueueEventApi {}

// claudeCode 面从 channel 定义表派生（onError 由此变为必选，落实 ADR-0005）
export interface ElectronClaudeCodeAPI extends ClaudeCodeRendererApi, ClaudeCodeEventApi {}

export interface ElectronArtifactsAPI {
  list: (workingDir: string, options?: { scanWorkspaceRoot?: boolean }) => Promise<{ artifacts: ArtifactEntry[] }>
  open: (filePath: string) => Promise<{ success: boolean; error?: string }>
  reveal: (filePath: string) => Promise<{ success: boolean }>
  startWatch: (artifactsDir: string) => Promise<ArtifactsWatchStatus>
  stopWatch: () => Promise<boolean>
  onChanged: (callback: (data: { eventType: string; filename: string }) => void) => () => void
}

/** One PNG sheet of stacked pages returned by officecli:viewScreenshot */
export interface OfficeCliScreenshotResult {
  path: string
  pageCount: number
  start: number
  end: number
  width: number
  height: number
}

export interface ElectronOfficeCLIAPI {
version: () => Promise<string>
checkInstalled: () => Promise<boolean>
download: () => Promise<{ success: boolean; path?: string; error?: string }>
onDownloadProgress: (callback: (progress: { stage: string; message: string; percent: number }) => void) => () => void
exec: (options: { args: string[]; cwd?: string; timeout?: number; env?: Record<string, string> }) => Promise<unknown>
  viewHtml: (filePath: string, outputDir?: string) => Promise<string>
  viewScreenshot: (filePath: string, outputDir: string, start?: number) => Promise<OfficeCliScreenshotResult>
  watchStart: (filePath: string, port?: number) => Promise<{ id: string; filePath: string; port: number; url: string }>
  watchStop: (watchId: string) => Promise<boolean>
  watchStopAll: () => Promise<number>
  watchList: () => Promise<Array<{ id: string; filePath: string; url: string }>>
  readImageAsDataURL: (filePath: string) => Promise<string>
}

export interface ElectronImageAPI {
  save: (id: string, dataUrl: string) => Promise<{ success: boolean; error?: string }>
  load: (id: string) => Promise<string | null>
}

export interface ElectronLoggerAPI {
  debug: (scope: string, message: string, data?: unknown) => void
  info: (scope: string, message: string, data?: unknown) => void
  warn: (scope: string, message: string, data?: unknown) => void
  error: (scope: string, message: string, data?: unknown) => void
}

export interface ElectronDebugAPI {
  listFiles: () => Promise<DebugFileEntry[]>
  readFile: (filePath: string, maxBytes?: number) => Promise<{ success: boolean; content?: string; error?: string }>
  listTraceSessions: () => Promise<TraceSessionEntry[]>
  readTraceEvents: (sessionId: string, maxEvents?: number) => Promise<{ success: boolean; events?: AgentTraceEvent[]; error?: string }>
}

export interface ElectronTraceAPI {
  event: (event: AgentTraceEvent) => void
  list: (params?: { limit?: number; offset?: number; query?: string }) => Promise<TraceSessionList>
  statSession: (sessionId: string) => Promise<{ size: number; modifiedAt: number } | null>
  getTrace: (sessionId: string) => Promise<{ success: boolean; data?: TraceSession; error?: string }>
  getTraceCall: (sessionId: string, callId: string) => Promise<{ call?: TraceCallRecord } | null>
  getSettings: () => Promise<{ enabled: boolean; storageDir: string } | null>
  updateSettings: (settings: { enabled: boolean }) => Promise<{ success: boolean; error?: string }>
  openWindow: (sessionId: string) => void
}

export interface ElectronSessionAPI {
  getTurnCheckpoints: (sessionId: string, projectPath?: string) => Promise<{
    ok: boolean
    checkpoints: SessionTurnCheckpoint[]
    error: string | null
  }>
  getTurnRewindPreviewFiles: (
    sessionId: string,
    targetUserMessageId: string,
    userMessageIndex: number | undefined,
    projectPath?: string
  ) => Promise<{ ok: boolean; files: string[]; error: string | null }>
  getTurnCheckpointDiff: (
    sessionId: string,
    targetUserMessageId: string,
    filePath: string,
    userMessageIndex?: number,
    projectPath?: string
  ) => Promise<TurnCheckpointDiffResult>
  getSessionFileDiff: (
    sessionId: string,
    filePath: string,
    projectPath?: string
  ) => Promise<SessionFileDiffResult>
  rewindTurn: (
    sessionId: string,
    options: { targetUserMessageId: string; userMessageIndex?: number },
    projectPath?: string
  ) => Promise<{ ok: boolean; error: string | null }>
}

/** pi 的用户级 mcp.json 里一条不由 SpaceCode 管理的 server（用户自己或别的工具写的） */
export interface PiForeignServerInfo {
  name: string
  enabled: boolean
  transport: 'stdio' | 'http' | 'unknown'
  /** 展示用的一行启动命令或 URL */
  target: string
  description?: string
  /** pi 会拒掉这一条的原因码；null = 看起来合法 */
  invalid:
    | 'legacy-sse'
    | 'missing-target'
    | 'stdio-type-conflict'
    | 'http-type-unsupported'
    | 'not-an-object'
    | null
}

/** SpaceCode 的 MCP 面板配置投影到 pi 时的落点实况 (issue #53) */
export interface PiMcpState {
  path: string
  /** 会被写进 mcp.json 的条目；name 是 pi 侧最终名字，sourceKey 是面板里的 key */
  configured: Array<{ name: string; sourceKey: string; enabled: boolean }>
  /** 面板里存在、但进不了 pi 的条目及原因码（SSE、缺 command/url、撞名） */
  skipped: Array<{ key: string; reason: string; detail?: string }>
  foreign: PiForeignServerInfo[]
}

/** ~/.claude.json 里一条由 Claude Code 自己发现的 MCP server */
export interface ClaudeMcpServerInfo {
  name: string
  scope: 'user' | 'local' | 'plugin'
  enabled: boolean
  /** 与 SpaceCode 托管配置同名且托管侧启用时，实际生效的是托管那条 */
  shadowedByManaged: boolean
  config: {
    type?: 'stdio' | 'sse' | 'http'
    command?: string
    args?: string[]
    env?: Record<string, string>
    url?: string
    headers?: Record<string, string>
    [key: string]: unknown
  }
}

/** Claude 原生 MCP 状态（user/local scope + 当前项目的 disabledMcpServers） */
export interface ClaudeMcpState {
  path: string
  /** ~/.claude.json 里当前项目条目使用的 key（git root 归一化） */
  projectKey: string
  servers: ClaudeMcpServerInfo[]
  disabled: string[]
}

export interface ElectronMcpAPI {
  getServers: () => Promise<unknown>
  addServer: (name: string, server: unknown) => Promise<void>
  updateServers: (servers: Record<string, unknown>) => Promise<void>
  deleteServer: (name: string) => Promise<void>
  toggleEnabled: (name: string, enabled: boolean) => Promise<void>
  reconnectServer: (sessionId: string, serverName: string) => Promise<void>
  toggleServerRuntime: (sessionId: string, serverName: string, enabled: boolean) => Promise<void>
  probeServer: (config: unknown) => Promise<unknown>
  checkDependency: (command: string) => Promise<unknown>
  installDependency: (command: 'uv') => Promise<unknown>
  /**
   * 把 uvx/npx 形态的内置预设装到持久位置（启用预设时后台触发）。
   * source 是面板上那条记录的启动形态；status 见
   * electron/tools/builtinMcpInstaller 的 LocalizeResult。
   */
  localizeBuiltin: (
    key: string,
    source: { type?: string; command?: string; args?: string[] },
  ) => Promise<{ status: 'localized' | 'already-local' | 'not-applicable' | 'failed'; error?: string }>
  onInstallProgress: (callback: (progress: unknown) => void) => () => void
  getActiveMcpNames: () => Promise<string[]>
  getPiState: () => Promise<PiMcpState>
  setPiServerEnabled: (name: string, enabled: boolean) => Promise<{ ok: boolean; reason?: string }>
  getClaudeState: (projectRoot?: string) => Promise<ClaudeMcpState>
  setClaudeServerEnabled: (name: string, enabled: boolean, projectRoot?: string) => Promise<{ ok: boolean; reason?: string }>
}

export interface ElectronPetAPI {
  readConfig: () => Promise<PetConfig | null>
  writeConfig: (config: PetConfig) => Promise<void>
  createDesktopWindow: () => Promise<void>
  destroyDesktopWindow: () => Promise<void>
  syncPetState: (state: PetSyncPayload) => void
  /** 监听偏好变更（来自宠物窗口的偏好变更，主进程转发） */
  onPreferencesChanged: (callback: (patch: Partial<PetPreferences>) => void) => () => void
  /** 监听会话跳转请求（来自宠物窗口的 focusSession，主进程转发） */
  onNavigateSession: (callback: (sessionId: string) => void) => () => void
  /** 监听宠物窗口就绪请求（窗口 mount 后请求主应用推送一次完整状态） */
  onResyncRequest: (callback: () => void) => () => void
}

/**
 * PetWindowAPI — petPreload.ts 中通过 contextBridge.exposeInMainWorld('petWindowAPI', ...)
 * 暴露给独立宠物窗口渲染进程的 API 类型声明。
 *
 * 注意：此接口与 src/pet-window/pet-window.d.ts 中的声明通过接口合并合并，
 * 独立窗口通过 window.petWindowAPI 访问。
 */
export interface PetWindowAPI {
  getInitialState: () => Promise<unknown>
  onStateUpdate: (handler: (state: PetSyncPayload) => void) => () => void
  emitWindowEvent: (event: PetWindowEvent) => void
  requestReaction: (req: unknown) => Promise<string | null>
  getLocale: () => Promise<'zh-CN' | 'en-US'>
}

export interface ElectronComputerUseAPI {
  getStatus: () => Promise<CuaDriverStatus>
  install: () => Promise<{ success: boolean; error?: string }>
  onInstallProgress: (callback: (progress: { stage: string; message: string; percent: number }) => void) => () => void
  /** fresh=true 先换掉驱动子进程再探测；macOS 改完 TCC 授权后必须这样才看得见新结果 */
  doctor: (fresh?: boolean) => Promise<{ ok: boolean; checks: HealthCheck[] }>
  getPermissions: () => Promise<CuaDriverPermissions>
  grantPermissions: () => Promise<{ success: boolean; error?: string }>
  /** 丢弃当前驱动子进程，下一次探测重新拉起 */
  restart: () => Promise<{ success: boolean }>
  checkUpdate: () => Promise<CuaDriverUpdateInfo>
  callTool: (name: string, args: Record<string, unknown>) => Promise<McpToolResult>
}

export interface ElectronBrowserUseAPI {
  getStatus: () => Promise<BrowserUseStatus>
  install: (options?: BrowserUseInstallOptions) => Promise<{ success: boolean; error?: string }>
  onInstallProgress: (callback: (progress: BrowserUseInstallProgress) => void) => () => void
  doctor: () => Promise<{ ok: boolean; checks: BrowserUseHealthCheck[] }>
  checkUpdate: () => Promise<BrowserUseUpdateInfo>
  callTool: (name: string, args: Record<string, unknown>) => Promise<BrowserUseToolResult>
  config: (config?: Record<string, unknown>) => Promise<BrowserUseAgentConfig | null>
  navigate: (url: string) => Promise<BrowserUseToolResult>
  getLiveSnapshot: () => Promise<BrowserUseLiveSnapshot | null>
  onLiveSnapshot: (callback: (snapshot: BrowserUseLiveSnapshot) => void) => () => void
}

export interface ElectronSkillsAPI {
  getSkills: (cwd?: string) => Promise<unknown>
  getBundledSkills: () => Promise<unknown>
  createSkill: (name: string, scope: string, content: string, cwd?: string) => Promise<unknown>
  saveSkill: (skill: unknown, content: string) => Promise<unknown>
  deleteSkill: (filePath: string) => Promise<void>
  setSkillEnabled: (filePath: string, enabled: boolean, cwd?: string) => Promise<{ success: boolean; filePath: string; enabled: boolean }>
  searchMarketplace: (query: string) => Promise<unknown>
  installMarketplaceSkill: (source: string, skillId: string, global: boolean, cwd?: string) => Promise<unknown>
  uninstallMarketplaceSkill: (skillName: string, global: boolean, cwd?: string) => Promise<void>
  fetchMarketplaceReadme: (source: string, skillId: string) => Promise<string | null>
  scanLocalLibrary: (dirPaths: string[], cwd?: string) => Promise<unknown>
  installLocal: (skillName: string, scope: string, cwd?: string, skillPath?: string) => Promise<void>
  installLocalSkillsBatch: (skills: Array<{ name: string; skillPath?: string }>, scope: string, cwd?: string) => Promise<{ results: Array<{ name: string; success: boolean; error?: string }> }>
  uninstallLocal: (skillName: string, cwd?: string) => Promise<void>
  installLocalBundle: (bundleId: string, scope: string, cwd?: string) => Promise<void>
  uninstallLocalBundle: (bundleName: string, cwd?: string) => Promise<void>
  getCustomDirs: () => Promise<unknown>
  addCustomDir: (dirPath: string) => Promise<void>
  removeCustomDir: (dirPath: string) => Promise<void>
}

export interface ElectronPluginsAPI {
  list: (cwd?: string) => Promise<unknown>
  install: (pluginId: string, scope: 'user' | 'project' | 'local', cwd?: string) => Promise<unknown>
  uninstall: (pluginId: string, scope: 'user' | 'project' | 'local', cwd?: string) => Promise<unknown>
  enable: (pluginId: string, scope?: 'user' | 'project' | 'local', cwd?: string) => Promise<unknown>
  disable: (pluginId: string, scope?: 'user' | 'project' | 'local', cwd?: string) => Promise<unknown>
  addMarketplace: (source: string) => Promise<unknown>
}

export interface ElectronAgentsAPI {
  scanLibrary: (cwd?: string) => Promise<unknown>
  install: (agentName: string, scope: string, cwd?: string) => Promise<void>
  uninstall: (agentName: string, scope: string, cwd?: string) => Promise<void>
  getInstalled: (cwd?: string) => Promise<unknown>
  saveCustom: (agentName: string, content: string) => Promise<{ success: boolean; path: string }>
}

export interface ElectronMobileAPI {
  startServer: () => Promise<{ url: string; token: string; port: number; ip: string }>
  stopServer: () => Promise<void>
  getStatus: () => Promise<{ running: boolean; connected: boolean }>
  onConnected: (cb: (clientInfo: string) => void) => () => void
  onDisconnected: (cb: () => void) => () => void
}

export interface ElectronH5AccessAPI {
  enable: () => Promise<{ status: { running: boolean; port: number; ip: string; publicUrl: string | null; connectedClients: number; sandboxPort: number; sandboxRunning: boolean }; token: string }>
  disable: () => Promise<void>
  regenerateToken: () => Promise<{ status: { running: boolean; port: number; ip: string; publicUrl: string | null; connectedClients: number; sandboxPort: number; sandboxRunning: boolean }; token: string }>
  getStatus: () => Promise<{ running: boolean; port: number; ip: string; publicUrl: string | null; connectedClients: number; sandboxPort: number; sandboxRunning: boolean }>
  getSettings: () => Promise<{ enabled: boolean; token: string | null; tokenPreview: string | null; publicBaseUrl: string | null; fixedPort: number | null; sandboxPort: number | null }>
  updateSettings: (input: Partial<Pick<{ publicBaseUrl: string | null; fixedPort: number | null; sandboxPort: number | null }, 'publicBaseUrl' | 'fixedPort' | 'sandboxPort'>>) => Promise<{ enabled: boolean; token: string | null; tokenPreview: string | null; publicBaseUrl: string | null; fixedPort: number | null; sandboxPort: number | null }>
  setMirrorSession: (sessionId: string | null, projectPath: string | null) => Promise<void>
  checkBuild: () => Promise<{ built: boolean; path: string }>
}

export interface RtkStatus {
  binaryInstalled: boolean
  version: string | null
  hookInstalled: boolean
  platform: NodeJS.Platform
  binaryPath: string
  isWindows: boolean
}

export interface RtkGainStats {
  totalCommands?: number
  totalSavedTokens?: number
  totalSavedUsd?: number
  saveRate?: number
  daily?: Array<{ date: string; commands: number; savedTokens: number }>
  weekly?: Array<{ weekStart: string; weekEnd: string; commands: number; savedTokens: number }>
  monthly?: Array<{ month: string; commands: number; savedTokens: number }>
  byCommand?: Record<string, { commands: number; savedTokens: number }>
}

export interface RtkUpdateInfo {
  current: string | null
  latest: string
  hasUpdate: boolean
}

export interface ElectronRtkAPI {
  getStatus: () => Promise<RtkStatus>
  enable: () => Promise<{ success: boolean; error?: string; status: RtkStatus }>
  disable: () => Promise<{ success: boolean; error?: string; status: RtkStatus }>
  downloadBinary: () => Promise<{ success: boolean; error?: string; status?: RtkStatus }>
  getStats: () => Promise<RtkGainStats | null>
  checkUpdate: () => Promise<RtkUpdateInfo | null>
  getBinaryPath: () => Promise<string>
  onDownloadProgress: (callback: (progress: { downloaded: number; total: number; percent: number }) => void) => () => void
}

export interface ElectronUpdateAPI extends UpdateRendererApi, UpdateEventApi {}

export interface ElectronVoiceAPI extends VoiceRendererApi, VoiceEventApi {}

export interface ElectronTodoAPI extends TodoRendererApi, TodoEventApi {}

export interface ElectronImWechatAPI {
  startQrLogin: () => Promise<{ qrcodeUrl: string; qrcodeId: string }>
  checkQrStatus: (qrcodeId: string) => Promise<{
    status: 'waiting' | 'scanned' | 'confirmed' | 'expired'
    accountId?: string
    botToken?: string
    baseUrl?: string
    userId?: string
  }>
  unbind: () => Promise<void>
  isBound: () => Promise<boolean>
}

export interface ElectronCronAPI {
  setProjectRoot: (projectRoot: string) => void
  list: (projectRoot: string) => Promise<CronTask[]>
  create: (projectRoot: string, task: Omit<CronTask, 'id'>) => Promise<CronTask | null>
  update: (projectRoot: string, id: string, updates: Partial<CronTask>) => Promise<void>
  delete: (projectRoot: string, id: string) => Promise<void>
  run: (projectRoot: string, id: string) => Promise<{ success: boolean; error?: string } | null>
  runs: (projectRoot: string, limit?: number) => Promise<CronRunEntry[]>
  taskRuns: (projectRoot: string, taskId: string) => Promise<CronRunEntry[]>
  validate: (cron: string) => Promise<{ valid: boolean; error?: string }>
  describe: (cron: string) => Promise<string>
  saveAttachment: (
    projectRoot: string,
    attachment: { id: string; name: string; dataUrl: string },
  ) => Promise<{ path?: string; error?: string } | null>
  onTaskFired: (callback: (data: { taskId: string; taskName: string; [key: string]: unknown }) => void) => () => void
  onRunCompleted: (callback: (data: { runId: string; taskId: string; status: string; [key: string]: unknown }) => void) => () => void
}

// ── 主接口 ──────────────────────────────────────────────────────

export interface ElectronAPI {
  platform: string

  sendMessage: (text: string) => Promise<unknown>
  onMessage: (callback: (msg: unknown) => void) => void
  getAppState: () => Promise<unknown>

  window: ElectronWindowAPI

  readDir: (dirPath: string) => Promise<FileEntry[]>
  readFile: (filePath: string) => Promise<string | null>
  readFileAsBase64: (filePath: string) => Promise<string | null>
  writeFile: (filePath: string, content: string) => Promise<{ success: boolean; error?: string }>
  stat: (filePath: string) => Promise<FileStat | null>
  paste: {
    saveText: (text: string) => Promise<{ success: boolean; path?: string; size?: number; error?: string }>
  }
  searchFiles: (dirPath: string, query: string, options?: { maxResults?: number }) => Promise<FileSearchEntry[]>
  copyFile: (srcPath: string, destPath: string) => Promise<{ success: boolean; error?: string }>
  moveFile: (srcPath: string, destPath: string) => Promise<{ success: boolean; error?: string }>
  renameFile: (filePath: string, newName: string) => Promise<{ success: boolean; error?: string; newPath?: string }>
  deleteFile: (filePath: string, permanent?: boolean) => Promise<{ success: boolean; error?: string }>

  getEnv: (key: string) => Promise<string | undefined>

  showDiff: (diff: unknown) => void
  onDiffRequested: (callback: (diff: unknown) => void) => void

  showInfoPanel: (mode: 'diff' | 'file' | 'markdown' | 'tool-diff' | 'webview') => void
  hideInfoPanel: () => void
  onShowInfoPanel: (callback: (mode: string) => void) => void
  onHideInfoPanel: (callback: () => void) => void

  onToolResult: (callback: (result: unknown) => void) => void

  onMenuNewChat: (callback: () => void) => void
  onMenuOpenFolder: (callback: (path: string) => void) => void
  onMenuCloseFolder: (callback: () => void) => void

  openExternal: (url: string) => Promise<void>
  openInEditor: (editor: ExternalEditor, targetPath: string) => Promise<{ success: boolean; error?: string }>

  httpFetch: (url: string, options?: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }) =>
    Promise<{ ok: boolean; status: number; data: string; error?: string } | null>

  getCwd: () => Promise<string>
  getClaudeCliPath: () => Promise<string | null>
  getPiCliPath: () => Promise<string | null>

  injectGuiModelsToSettings: (models: {
    primaryModel: string
    haikuModel?: string
    sonnetModel?: string
    opusModel?: string
    effortLevel?: EffortLevel
    permissionMode?: 'default' | 'plan' | 'acceptEdits' | 'bypassPermissions'
  }) => Promise<{ success: boolean; error?: string }>

  saveGuiSettings: (data: string) => Promise<{
    success: boolean
    error?: string
    proxy?: { state: 'not-needed' | 'unchanged' | 'aligned' | 'failed'; error?: string }
  }>
  loadGuiSettings: () => Promise<{ success: boolean; data: string | null; error?: string }>

  listImageGenModels: (baseUrl: string, apiKey?: string) => Promise<ImageModelListResult>

  profilesLoad: () => Promise<{ success: boolean; data: string | null; error?: string }>
  profilesSave: (data: string) => Promise<{ success: boolean; error?: string }>
  profilesBackupCorrupt: (data: string) => Promise<{ success: boolean; backupPath?: string; error?: string }>

  loadHooksSettings: (scope?: string, projectRoot?: string) => Promise<{ success: boolean; data: string | null; error?: string }>
  saveHooksSettings: (hooksJson: string, scope?: string, projectRoot?: string) => Promise<{ success: boolean; error?: string }>
  getBuiltinHooksRoot: () => Promise<{ success: boolean; path?: string; error?: string }>
  checkNode: () => Promise<{ success: boolean; version?: string; error?: string }>

  getTokenUsageStats: () => Promise<{ success: boolean; data?: TokenStatsResult; error?: string }>

  selectFolder: () => Promise<{ canceled: boolean; filePaths: string[] }>
  selectFiles: () => Promise<{ canceled: boolean; filePaths: string[] }>
  /** 助手头像：选中图片后回一个已裁方缩图的 data URL，用户取消时为 null。 */
  selectAvatarImage: () => Promise<{ canceled: boolean; dataUrl: string | null }>

  /** 迁移/模板文件对话框（#172）：主进程的 save/open 对话框与文件定位。 */
  transfer: {
    saveFile: (defaultFileName?: string) => Promise<{ path: string } | null>
    openFile: () => Promise<{ path: string } | null>
    revealFile: (path: string) => Promise<void>
  }

  ensureDefaultWorkspace: () => Promise<string>
  ensureDir: (dirPath: string) => Promise<boolean>

  optimizePrompt: (prompt: string, options?: { workingDirectory?: string }) =>
    Promise<{ success: boolean; result?: string; error?: string }>

  terminal: ElectronTerminalAPI
  git: ElectronGitAPI
  memory: ElectronMemoryAPI
  claudeCode: ElectronClaudeCodeAPI
  artifacts: ElectronArtifactsAPI
  officecli: ElectronOfficeCLIAPI
  image: ElectronImageAPI
  logger: ElectronLoggerAPI
  debug: ElectronDebugAPI
  trace: ElectronTraceAPI
  session: ElectronSessionAPI
  mcp: ElectronMcpAPI
  pet: ElectronPetAPI
  computerUse: ElectronComputerUseAPI
  browserUse: ElectronBrowserUseAPI
  skills: ElectronSkillsAPI
  agents: ElectronAgentsAPI
  plugins: ElectronPluginsAPI
  mobile: ElectronMobileAPI
  h5Access: ElectronH5AccessAPI
  rtk: ElectronRtkAPI
  update: ElectronUpdateAPI
  voice: ElectronVoiceAPI
  todo: ElectronTodoAPI
  cron: ElectronCronAPI
  factory: ElectronFactoryAPI
  superAgent: ElectronSuperAgentAPI
  team: ElectronTeamAPI
  queue: ElectronQueueAPI

  changelog: {
    getReleaseNotes: (version: string) => Promise<{ content: string; source: 'local' | 'remote' } | null>
  }

  getAppVersion: () => Promise<string>

  app: {
    getPath: (name: string) => Promise<string>
  }

  shell: {
    openExternal: (url: string) => Promise<void>
    openPath: (path: string) => Promise<void>
    showItemInFolder: (path: string) => Promise<void>
  }

  clipboard: {
    writeText: (text: string) => Promise<void>
  }

  showNotification: (options: { title: string; message: string; sessionId?: string }) => void
  onNotificationClicked: (callback: (detail: { sessionId: string }) => void) => () => void

  preview: {
    getUrl: (filePath: string) => Promise<string | null>
    getFrameUrl: (filePath: string) => Promise<string | null>
  }

  design: {
    listSystems: () => Promise<DesignSystemSummary[]>
    createSystem: (input: {
      title: string
      category?: string
      summary?: string
      accentColor?: string
    }) => Promise<DesignSystemSummary>
    deleteSystem: (systemId: string) => Promise<void>
    getSystemPreview: (systemId: string, pagePath: string) => Promise<string>
    getSystemFile: (systemId: string, filePath: string) => Promise<string>
    getSystemShowcase: (systemId: string) => Promise<string>
    getSystemTokensHtml: (systemId: string) => Promise<string>
    composePromptStack: (input: {
      designSystemId?: string
      skillBody?: string
      skillName?: string
      locale: string
    }) => Promise<string>
    startFileWatcher: (sessionId: string, workspacePath: string) => Promise<void>
    stopFileWatcher: () => Promise<void>
    exportArtifact: (options: DesignExportRequest) => Promise<DesignExportResult>
    onFileChanged: (callback: (event: { sessionId: string; filepath: string }) => void) => () => void
  }

  im: {
    getConfig: () => Promise<unknown>
    updateConfig: (config: unknown) => Promise<void>
    startServer: () => Promise<void>
    stopServer: () => Promise<void>
    getServerStatus: () => Promise<{ running: boolean; port?: number; healthy?: boolean }>
    startAdapter: (platform: string) => Promise<void>
    stopAdapter: (platform: string) => Promise<void>
    getAdapterStatuses: () => Promise<Record<string, { running: boolean; pid?: number; port?: number }>>
    generatePairingCode: () => Promise<{ code: string; expiresAt: number }>
    clearPairingCode: () => Promise<void>
    wechat: ElectronImWechatAPI
  }

skillManagerV2: {
bootstrap: () => Promise<{ success: boolean }>
init: () => Promise<SkillManagerOverview>
getOverview: () => Promise<SkillManagerOverview>
refresh: () => Promise<SkillManagerOverview>
getSettings: () => Promise<SkillManagerSettings>
updateSettings: (patch: Partial<SkillManagerSettings>) => Promise<SkillManagerSettings>
listCenterSkills: () => Promise<SkillSummary[]>
getSkillDetail: (skillId: string) => Promise<SkillDetail | null>
previewDeleteCenterSkill: (skillId: string) => Promise<DeleteCenterSkillPreview | null>
executeDeleteCenterSkill: (skillId: string) => Promise<void>
openPath: (targetPath: string) => Promise<string>
previewAddCenterSkill: (input: AddCenterSkillInput) => Promise<AddCenterSkillPreview>
executeAddCenterSkill: (input: AddCenterSkillInput, decisions: AddCenterSkillDecision[]) => Promise<AddCenterSkillResult>
previewDistribute: (skillIds: string[], targetAgentIds: string[], requestedMode: InstallMode) => Promise<DistributionPreview>
executeDistribute: (preview: DistributionPreview) => Promise<DistributionResult>
deleteTarget: (targetId: string) => Promise<void>
scanAgentInventory: (agentId: string) => Promise<AgentInventoryScanResult>
listUnmanaged: () => Promise<UnmanagedItemDto[]>
listAgentSkillInventory: () => Promise<AgentSkillInventoryAgent[]>
previewAdopt: (agentId: string, unmanagedId: string) => Promise<AdoptPreview>
executeAdopt: (agentId: string, unmanagedId: string, option: AdoptOption, renamedId?: string) => Promise<void>
executeAdoptBatch: (items: AdoptBatchItem[]) => Promise<AdoptBatchResult>
// Skill Packs
listPacks: () => Promise<SkillPackSummary[]>
getPackDetail: (packId: string) => Promise<SkillPackDetail | null>
upsertPack: (input: UpsertPackInput) => Promise<SkillPackDetail>
previewDeletePack: (packId: string) => Promise<DeletePackPreview>
deletePack: (packId: string) => Promise<void>
previewApplyPack: (packId: string, targetAgentIds: string[], requestedMode: InstallMode) => Promise<DistributionPreview>
executeApplyPack: (packId: string, targetAgentIds: string[], requestedMode: InstallMode) => Promise<DistributionResult>
previewRemovePackFromAgent: (packId: string, agentId: string) => Promise<RemovePackFromAgentPreview>
executeRemovePackFromAgent: (packId: string, agentId: string) => Promise<RemovePackFromAgentResult>
// Copy Sync
previewSyncCopy: (targetId: string) => Promise<CopySyncPreview>
executeSyncCopy: (targetId: string, action: CopySyncAction) => Promise<CopySyncResult>
previewCopyTargetDiff: (targetId: string) => Promise<CopyTargetDiffPreview>
// Diagnosis
runDiagnosis: () => Promise<DiagnosisIssue[]>
listDiagnosisIssues: () => Promise<DiagnosisIssue[]>
executeSafeFixes: () => Promise<{ fixedCount: number; details: string[] }>
exportSnapshot: () => Promise<Record<string, unknown>>
// Agent Management
listAgents: () => Promise<AgentSummary[]>
getAgentDetail: (agentId: string) => Promise<AgentDetail | null>
scanAgentDetail: (agentId: string) => Promise<AgentDetail | null>
refreshAgentVersions: () => Promise<AgentSummary[]>
extractArchive: (archivePath: string) => Promise<{ success: boolean; localPath?: string; error?: string }>
// GitHub Clone
cloneGitHubRepo: (url: string, branch?: string, subPath?: string) => Promise<{ success: boolean; localPath?: string; error?: string }>
}
}

// ── Window 全局声明 ─────────────────────────────────────────────

declare global {
  interface Window {
    electronAPI: ElectronAPI | undefined
    petWindowAPI?: PetWindowAPI
  }
}

export {}
