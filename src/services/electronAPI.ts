/**
 * electronAPI — 渲染进程访问 Electron 主进程 IPC 桥接的统一聚合层。
 *
 * 本模块是 thin aggregator：
 * - 类型定义集中在此文件（被 src/types/electron.d.ts 等消费）
 * - 按领域拆分的命名空间位于 ./api/*.ts（每个 < 100 行）
 * - 共享运行时状态（electronAPI、_isH5Mode、h5Adapter）位于 ./api/_context.ts
 * - 扁平方法（无子命名空间的方法）保留在此文件
 * - 通过 spread 组合命名空间对象到 api 导出
 */
import type { ThinkingUpdateTiming } from '@/shared/channels/claudeCode'
import type { EffortLevel } from '@/shared/effort'
import { parseImageModelIds } from '@/shared/imageGenModels'
import type { ImageModelListResult } from '@/shared/imageGenModels'

export type {
  CuaDriverStatus,
  CuaDriverUpdateInfo,
  CuaDriverPermissions,
  HealthCheck,
  McpToolResult,
} from '@/types/computerUse'

export interface FileEntry {
  name: string
  path: string
  isDirectory: boolean
  isFile: boolean
}

export interface ArtifactEntry {
  name: string
  path: string
  ext: string
  size: number
  mtime: number
}

/**
 * `artifacts:startWatch` 的如实回报（issue #44）：
 * `watching=false` 表示实时推送不可用（一个 watcher 都没建成）。
 */
export interface ArtifactsWatchStatus {
  watching: boolean
  watchCount: number
}

export interface PreviewPage {
  path: string
  role: string
  title: string
}

export interface DesignSystemSwatch {
  name: string
  value: string
}

export interface DesignSystemSummary {
  id: string
  name: string
  category: string
  description?: string
  previewPages: PreviewPage[]
  swatches?: DesignSystemSwatch[]
  officialUrl?: string
  /** 缺失即 built-in：随包只读库里的一律不可删改。 */
  source?: 'built-in' | 'user'
}

export interface FileStat {
  size: number
  isDirectory: boolean
  isFile: boolean
  mtime: number
}

export interface FileSearchEntry {
  name: string
  path: string
  relativePath: string
  isDirectory: boolean
  isFile: boolean
}

export interface DebugFileEntry {
  name: string
  path: string
  size: number
  modifiedAt: number
  kind: 'app' | 'session' | 'trace'
}

export interface TraceSessionEntry {
  sessionId: string
  path: string
  size: number
  modifiedAt: number
}

export interface AgentTraceEvent {
  id?: string
  sessionId: string
  engineSessionId?: string
  turnId?: string
  messageId?: string
  timestamp?: string
  source?: 'renderer' | 'electron' | 'engine'
  actor?: 'user' | 'assistant' | 'tool' | 'system'
  type: string
  status?: 'started' | 'running' | 'completed' | 'failed'
  title?: string
  input?: unknown
  output?: unknown
  artifacts?: Array<{ kind: string; path?: string; content?: string }>
  evidence?: Array<{ kind: string; result?: string; detail: string }>
  error?: { message: string; stack?: string }
  metadata?: Record<string, unknown>
}

export interface TokenStatsDailyEntry {
  date: string
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cacheCreationInputTokens: number
  cacheReadInputTokens: number
  sessionCount: number
  messageCount: number
  tokensByModel: Record<string, number>
}

export interface TokenStatsSummary {
  totalTokens: number
  inputTokens: number
  outputTokens: number
  cacheCreationInputTokens: number
  cacheReadInputTokens: number
  sessionCount: number
  messageCount: number
}

export interface TokenStatsResult {
  generatedAt: string
  sourceDir: string
  firstDate: string | null
  lastDate: string | null
  today: TokenStatsSummary
  yesterday: TokenStatsSummary
  last30Days: TokenStatsSummary
  allTime: TokenStatsSummary
  daily: TokenStatsDailyEntry[]
  modelUsage: Record<string, TokenStatsSummary>
}

export type ExternalEditor =
  | 'vscode'
  | 'visualstudio'
  | 'cursor'
  | 'fileExplorer'
  | 'terminal'
  | 'gitBash'
  | 'wsl'
  | 'androidStudio'

export interface GitDiffHunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  content?: string
  [key: string]: unknown
}

export interface GitDiffResult {
  path?: string
  hunks?: GitDiffHunk[]
  additions?: number
  deletions?: number
  [key: string]: unknown
}

export interface GitFullDiffFileStats {
  path: string
  linesAdded: number
  linesRemoved: number
  isBinary: boolean
  isUntracked?: boolean
  isStaged?: boolean
  [key: string]: unknown
}

export interface GitFullDiffResult {
  stats: {
    filesCount: number
    linesAdded: number
    linesRemoved: number
  }
  files: GitFullDiffFileStats[]
  hunks: Record<string, GitDiffHunk[]>
  [key: string]: unknown
}

export interface GitChangeStatFile {
  /** 相对 cwd 的路径，正斜杠 */
  path: string
  insertions: number
  deletions: number
  isUntracked: boolean
  isBinary: boolean
  /** 工作区里已经不存在（被删除）时为 -1 */
  mtimeMs: number
  size: number
}

/**
 * 工作区相对 HEAD 的改动指纹，不含 diff 正文。
 *
 * 会话改动要按"两次快照之间哪些文件的指纹变了"来判断命令写了哪些文件，
 * 这要求采样点上的即时数据 —— scm.fileStats 是防抖 + 异步刷新的，拿它当
 * 快照会在命令结束时尚未更新，把改动漏掉。
 */
export interface GitChangeStatsResult {
  generatedAt: number
  files: GitChangeStatFile[]
}

export interface GitStatusFile {
  path: string
  originalPath?: string
  index?: string
  working_dir?: string
  statusCode: string
  status: 'modified' | 'added' | 'deleted' | 'renamed' | 'copied' | 'untracked' | 'ignored' | 'conflict'
  staged: boolean
  isTracked: boolean
  [key: string]: unknown
}

export interface GitStatus {
  isRepo: boolean
  branch: string
  upstream?: string | null
  ahead: number
  behind: number
  staged: GitStatusFile[]
  unstaged: GitStatusFile[]
  untracked: GitStatusFile[]
  conflicted: GitStatusFile[]
  [key: string]: unknown
}

export interface GitBranch {
  name: string
  current: boolean
  isRemote: boolean
  commit?: string
  upstream?: string
  ahead?: number
  behind?: number
  [key: string]: unknown
}

export interface GitLogEntry {
  hash: string
  shortHash: string
  subject: string
  message: string
  author: string
  date: string
  refs: string
  /** Parent commit hashes (first = mainline); empty for root commits. */
  parents?: string[]
  [key: string]: unknown
}

export interface GitCommitFileStat {
  path: string
  originalPath?: string
  statusCode: string
  /** null for binary files */
  additions: number | null
  deletions: number | null
  isBinary: boolean
  [key: string]: unknown
}

export interface GitDiscardResult {
  success: boolean
  /** Requested paths git refused to discard; the rest of the request went through. */
  failedPaths: string[]
  error?: string
}

export interface CronAttachment {
  id: string
  name: string
  path: string
}

export interface CronTask {
  id: string
  cron: string
  prompt: string
  createdAt: number
  lastFiredAt?: number
  recurring?: boolean
  permanent?: boolean
  scheduleMode?: 'once' | 'repeat' | 'interval'
  startsAt?: number
  endsAt?: number
  name?: string
  enabled?: boolean
  frequency?: string
  scheduledTime?: string
  workspace?: string
  branch?: string
  model?: string
  effort?: string
  agent?: string
  permissionMode?: string
  attachments?: CronAttachment[]
  command?: string
  projectRoot?: string
  [key: string]: unknown
}

export interface CronRunEntry {
  id: string
  taskId: string
  taskName: string
  status: 'running' | 'completed' | 'failed' | 'timeout'
  startedAt: string
  completedAt?: string
  prompt: string
  output?: string
  error?: string
  durationMs?: number
  sessionId?: string
  agent?: string
  agentApplied?: boolean | null
  agentExtensionLoaded?: boolean
  [key: string]: unknown
}

export interface CliDetectionResult {
  available: boolean
  path: string | null
  version: string | null
  versionCompatible?: boolean
  [key: string]: unknown
}

export interface CliUpdateCheck {
  installed: boolean
  installedVersion: string | null
  latestVersion: string | null
  hasUpdate: boolean
  /** 二进制在 PATH 上但 `claude --version` 跑不出版本号 —— 安装已损坏，需要重装修复。 */
  unusable: boolean
  /** 已装但没能问到最新版（无网络 / npm 不可用）。不能把它当成「已是最新」。 */
  checkFailed: boolean
}

export interface CliUpdateState {
  result: CliUpdateCheck
  checkedAt: number
  stale: boolean
}

export interface EnvironmentCheckResult {
  node: { available: boolean; version: string | null; path: string | null }
  npm: { available: boolean; version: string | null; path: string | null }
  git: { available: boolean; version: string | null; path: string | null }
  [key: string]: unknown
}

export interface ProxyStatus {
  running: boolean
  port: number
  pid?: number
  requestsProcessed: number
  errorsCount: number
  lastError?: string
  [key: string]: unknown
}

export interface InstallProgress {
  stage: 'downloading' | 'installing' | 'verifying' | 'done' | 'error'
  message: string
  percent?: number
  [key: string]: unknown
}

// ── 共享运行时状态（由 _context.ts 初始化 H5 适配器） ──
import { electronAPI, _isH5Mode, h5Adapter } from './api/_context'
import { h5ApiClient } from './h5ApiClient'
import type { ElectronClaudeCodeAPI } from '@/types/electron'

// ── 按领域拆分的命名空间 ──
import { agents } from './api/agents'
import { artifacts } from './api/artifacts'
import { app as appApi } from './api/app'
import { browserUse } from './api/browserUse'
import { changelog } from './api/changelog'
import { computerUse } from './api/computerUse'
import { cron } from './api/cron'
import { debug } from './api/debug'
import { design } from './api/design'
import { factory } from './api/factory'
import { git } from './api/git'
import { h5Access } from './api/h5Access'
import { mcp } from './api/mcp'
import { memory } from './api/memory'
import { mobile } from './api/mobile'
import { officecli } from './api/officecli'
import { paste } from './api/paste'
import { petApi } from './api/pet'
import { plugins } from './api/plugins'
import { queue } from './api/queue'
import { rtk } from './api/rtk'
import { session } from './api/session'
import { shell } from './api/shell'
import { skills } from './api/skills'
import { superAgent } from './api/superAgent'
import { team } from './api/team'
import { terminal } from './api/terminal'
import { todo } from './api/todo'
import { trace } from './api/trace'
import { update } from './api/update'
import { voice } from './api/voice'

export const api = {
  // ── 扁平方法（无子命名空间） ──
  sendMessage: (text: string) => electronAPI?.sendMessage(text) || Promise.resolve({ success: false }),
  onMessage: (callback: (msg: unknown) => void) => electronAPI?.onMessage(callback),
  getAppState: () => electronAPI?.getAppState() || Promise.resolve({ sessions: [], currentSessionId: null, theme: 'dark' }),
  readDir: (dirPath: string): Promise<FileEntry[]> => {
    if (electronAPI?.readDir) return electronAPI.readDir(dirPath)
    if (_isH5Mode) return h5ApiClient.readDir(dirPath)
    return Promise.resolve([])
  },
  readFile: (filePath: string): Promise<string | null> => {
    if (electronAPI?.readFile) return electronAPI.readFile(filePath)
    if (_isH5Mode) return h5ApiClient.readFile(filePath)
    return Promise.resolve(null)
  },
  readFileAsBase64: (filePath: string): Promise<string | null> => {
    if (electronAPI?.readFileAsBase64) return electronAPI.readFileAsBase64(filePath)
    if (_isH5Mode) return h5ApiClient.readFileAsBase64(filePath)
    return Promise.resolve(null)
  },
  writeFile: (filePath: string, content: string): Promise<{ success: boolean; error?: string }> =>
    electronAPI?.writeFile(filePath, content) || Promise.resolve({ success: false, error: 'writeFile not available' }),
  stat: (filePath: string): Promise<FileStat | null> => {
    if (electronAPI?.stat) return electronAPI.stat(filePath)
    if (_isH5Mode) return h5ApiClient.stat(filePath)
    return Promise.resolve(null)
  },
  searchFiles: (dirPath: string, query: string, options?: { maxResults?: number }): Promise<FileSearchEntry[]> => {
    if (electronAPI?.searchFiles) {
      return electronAPI.searchFiles(dirPath, query, options)
    }
    if (_isH5Mode) {
      return h5ApiClient.searchFiles(dirPath, query, options)
    }
    return Promise.resolve([])
  },

  // File operations for context menu
  copyFile: (srcPath: string, destPath: string): Promise<{ success: boolean; error?: string }> =>
    electronAPI?.copyFile(srcPath, destPath) || Promise.resolve({ success: false, error: 'copyFile not available' }),
  moveFile: (srcPath: string, destPath: string): Promise<{ success: boolean; error?: string }> =>
    electronAPI?.moveFile(srcPath, destPath) || Promise.resolve({ success: false, error: 'moveFile not available' }),
  renameFile: (filePath: string, newName: string): Promise<{ success: boolean; error?: string; newPath?: string }> =>
    electronAPI?.renameFile(filePath, newName) || Promise.resolve({ success: false, error: 'renameFile not available' }),
  deleteFile: (filePath: string, permanent?: boolean): Promise<{ success: boolean; error?: string }> =>
    electronAPI?.deleteFile(filePath, permanent) || Promise.resolve({ success: false, error: 'deleteFile not available' }),

  getEnv: (key: string): Promise<string | undefined> => {
    if (electronAPI?.getEnv) {
      return electronAPI.getEnv(key)
    }
    return Promise.resolve(undefined)
  },
  showDiff: (diff: unknown) => electronAPI?.showDiff(diff),
  onDiffRequested: (callback: (diff: unknown) => void) => electronAPI?.onDiffRequested(callback),
  showInfoPanel: (mode: 'diff' | 'file' | 'markdown' | 'tool-diff' | 'webview') => electronAPI?.showInfoPanel(mode),
  hideInfoPanel: () => electronAPI?.hideInfoPanel(),
  onShowInfoPanel: (callback: (mode: string) => void) => electronAPI?.onShowInfoPanel(callback),
  onHideInfoPanel: (callback: () => void) => electronAPI?.onHideInfoPanel(callback),
  onToolResult: (callback: (result: unknown) => void) => electronAPI?.onToolResult(callback),
  onMenuNewChat: (callback: () => void) => {
    if (electronAPI?.onMenuNewChat) {
      electronAPI.onMenuNewChat(callback)
    }
  },
  onMenuOpenFolder: (callback: (path: string) => void) => {
    if (electronAPI?.onMenuOpenFolder) {
      electronAPI.onMenuOpenFolder(callback)
    }
  },
  onMenuCloseFolder: (callback: () => void) => {
    if (electronAPI?.onMenuCloseFolder) {
      electronAPI.onMenuCloseFolder(callback)
    }
  },
  openExternal: (url: string) => electronAPI?.openExternal(url) || Promise.resolve(),
  openInEditor: (editor: ExternalEditor, targetPath: string): Promise<{ success: boolean; error?: string }> => {
    if (electronAPI?.openInEditor) {
      return electronAPI.openInEditor(editor, targetPath)
    }
    return Promise.resolve({ success: false, error: 'openInEditor not available' })
  },
  httpFetch: (url: string, options?: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }): Promise<{ ok: boolean; status: number; data: string; error?: string } | null> => {
    if (electronAPI?.httpFetch) {
      return electronAPI.httpFetch(url, options)
    }
    if (_isH5Mode) {
      return h5ApiClient.httpFetch(url, options)
    }
    return Promise.resolve(null)
  },
  getClaudeCliPath: (): Promise<string | null> => {
    if (electronAPI?.getClaudeCliPath) {
      return electronAPI.getClaudeCliPath()
    }
    return Promise.resolve(null)
  },
  getPiCliPath: (): Promise<string | null> => {
    if (electronAPI?.getPiCliPath) {
      return electronAPI.getPiCliPath()
    }
    return Promise.resolve(null)
  },
  injectGuiModelsToSettings: (models: { primaryModel: string; haikuModel?: string | undefined; sonnetModel?: string | undefined; opusModel?: string | undefined; effortLevel?: EffortLevel; permissionMode?: 'default' | 'plan' | 'acceptEdits' | 'bypassPermissions' }): Promise<{ success: boolean; error?: string }> => {
    if (electronAPI?.injectGuiModelsToSettings) {
      return electronAPI.injectGuiModelsToSettings(models)
    }
    return Promise.resolve({ success: false, error: 'injectGuiModelsToSettings not available' })
  },
  saveGuiSettings: (data: string): Promise<{
    success: boolean
    error?: string
    proxy?: { state: 'not-needed' | 'unchanged' | 'aligned' | 'failed'; error?: string }
  }> => {
    if (electronAPI?.saveGuiSettings) {
      return electronAPI.saveGuiSettings(data)
    }
    // H5 模式：保存到 localStorage
    if (_isH5Mode) {
      localStorage.setItem('claude_desktop_settings', data)
      return Promise.resolve({ success: true })
    }
    return Promise.resolve({ success: false, error: 'saveGuiSettings not available' })
  },
  loadGuiSettings: (): Promise<{ success: boolean; data: string | null; error?: string }> => {
    if (electronAPI?.loadGuiSettings) {
      return electronAPI.loadGuiSettings()
    }
    // H5 模式：从 localStorage 读取（由 h5Bootstrap 注入）
    if (_isH5Mode) {
      const data = localStorage.getItem('claude_desktop_settings')
      return Promise.resolve({ success: true, data })
    }
    return Promise.resolve({ success: false, data: null, error: 'loadGuiSettings not available' })
  },
  /**
   * 生图模型列表。Electron 下由主进程探测（key 留空时用存档那份）；
   * H5 没有主进程，只能拿输入框里这份 key 直连远程 HTTP 代理。
   */
  listImageGenModels: async (baseUrl: string, apiKey?: string): Promise<ImageModelListResult> => {
    if (electronAPI?.listImageGenModels) {
      return electronAPI.listImageGenModels(baseUrl, apiKey)
    }
    const key = apiKey?.trim() ?? ''
    if (!_isH5Mode || !key) return { success: false, reason: 'unavailable' }

    const result = await h5ApiClient.httpFetch(`${baseUrl.replace(/\/+$/, '')}/models`, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
    })
    if (!result) return { success: false, reason: 'network' }
    if (!result.ok) return { success: false, reason: 'http', status: result.status }
    try {
      return { success: true, models: parseImageModelIds(JSON.parse(result.data)) }
    } catch {
      return { success: false, reason: 'network' }
    }
  },
  profilesLoad: (): Promise<{ success: boolean; data: string | null; error?: string }> => {
    if (electronAPI?.profilesLoad) {
      return electronAPI.profilesLoad()
    }
    // H5 模式：从 localStorage 读取
    if (_isH5Mode) {
      const data = localStorage.getItem('spacecode_profiles')
      return Promise.resolve({ success: true, data })
    }
    return Promise.resolve({ success: false, data: null, error: 'profilesLoad not available' })
  },
  profilesSave: (data: string): Promise<{ success: boolean; error?: string }> => {
    if (electronAPI?.profilesSave) {
      return electronAPI.profilesSave(data)
    }
    // H5 模式：保存到 localStorage
    if (_isH5Mode) {
      localStorage.setItem('spacecode_profiles', data)
      return Promise.resolve({ success: true })
    }
    return Promise.resolve({ success: false, error: 'profilesSave not available' })
  },
  profilesBackupCorrupt: (data: string): Promise<{ success: boolean; backupPath?: string; error?: string }> => {
    if (electronAPI?.profilesBackupCorrupt) {
      return electronAPI.profilesBackupCorrupt(data)
    }
    if (_isH5Mode) {
      console.warn('[profiles] Corrupt data backup skipped in H5 mode')
      return Promise.resolve({ success: true })
    }
    return Promise.resolve({ success: false, error: 'profilesBackupCorrupt not available' })
  },

  loadHooksSettings: (scope: string, projectRoot: string): Promise<{ success: boolean; data: string | null; error?: string }> => {
    if (electronAPI?.loadHooksSettings) {
      return electronAPI.loadHooksSettings(scope, projectRoot)
    }
    return Promise.resolve({ success: false, data: null, error: 'loadHooksSettings not available' })
  },
  saveHooksSettings: (hooksJson: string, scope: string, projectRoot: string): Promise<{ success: boolean; error?: string }> => {
    if (electronAPI?.saveHooksSettings) {
      return electronAPI.saveHooksSettings(hooksJson, scope, projectRoot)
    }
    return Promise.resolve({ success: false, error: 'saveHooksSettings not available' })
  },

  getBuiltinHooksRoot: (): Promise<{ success: boolean; path?: string; error?: string }> => {
    if (electronAPI?.getBuiltinHooksRoot) {
      return electronAPI.getBuiltinHooksRoot()
    }
    return Promise.resolve({ success: false, error: 'getBuiltinHooksRoot not available' })
  },
  checkNode: (): Promise<{ success: boolean; version?: string; error?: string }> => {
    if (electronAPI?.checkNode) {
      return electronAPI.checkNode()
    }
    return Promise.resolve({ success: false, error: 'checkNode not available' })
  },

  getTokenUsageStats: (): Promise<{ success: boolean; data?: TokenStatsResult; error?: string }> => {
    if (electronAPI?.getTokenUsageStats) {
      return electronAPI.getTokenUsageStats()
    }
    return Promise.resolve({ success: false, error: 'getTokenUsageStats not available' })
  },

  // Folder selection dialog
  selectFolder: (): Promise<{ canceled: boolean; filePaths: string[] }> => {
    if (electronAPI?.selectFolder) {
      return electronAPI.selectFolder()
    }
    return Promise.resolve({ canceled: true, filePaths: [] })
  },

  // Work workspace helpers
  ensureDefaultWorkspace: (): Promise<string> => {
    if (electronAPI?.ensureDefaultWorkspace) {
      return electronAPI.ensureDefaultWorkspace()
    }
    return Promise.resolve('')
  },
  ensureDir: (dirPath: string): Promise<boolean> => {
    if (electronAPI?.ensureDir) {
      return electronAPI.ensureDir(dirPath)
    }
    return Promise.resolve(false)
  },

  // File selection dialog
  selectFiles: (): Promise<{ canceled: boolean; filePaths: string[] }> => {
    if (electronAPI?.selectFiles) {
      return electronAPI.selectFiles()
    }
    return Promise.resolve({ canceled: true, filePaths: [] })
  },

  // 助手头像：主进程负责弹窗、裁方与缩图，只回一个可直接 <img> 的 data URL
  selectAvatarImage: (): Promise<{ canceled: boolean; dataUrl: string | null }> => {
    if (electronAPI?.selectAvatarImage) {
      return electronAPI.selectAvatarImage()
    }
    return Promise.resolve({ canceled: true, dataUrl: null })
  },

  // Transfer/template file dialogs（#172）：主进程的 save/open 对话框；非桌面返回 null
  transferFile: {
    saveFile: (defaultFileName?: string): Promise<{ path: string } | null> => {
      if (electronAPI?.transfer?.saveFile) {
        return electronAPI.transfer.saveFile(defaultFileName)
      }
      return Promise.resolve(null)
    },
    openFile: (): Promise<{ path: string } | null> => {
      if (electronAPI?.transfer?.openFile) {
        return electronAPI.transfer.openFile()
      }
      return Promise.resolve(null)
    },
    revealFile: (path: string): void => {
      void electronAPI?.transfer?.revealFile(path)
    },
  },

  // Prompt Optimizer API
  optimizePrompt: (
    prompt: string,
    options?: { workingDirectory?: string },
  ): Promise<{ success: boolean; result?: string; error?: string }> => {
    if (electronAPI?.optimizePrompt) {
      return electronAPI.optimizePrompt(prompt, options)
    }
    return Promise.resolve({ success: false, error: 'Prompt optimizer not available' })
  },

  // ClaudeCode bridge methods (flat, delegating to electronAPI.claudeCode)
  // 返回引擎的生效时机（now / next-turn），失败按 reject 上抛 —— 调用方要据此回退开关。
  updateThinkingLevel: (sessionId: string, enabled: boolean): Promise<ThinkingUpdateTiming> => {
    if (electronAPI?.claudeCode?.updateThinkingLevel) {
      return electronAPI.claudeCode.updateThinkingLevel(sessionId, enabled)
    }
    // 无桥接（纯浏览器预览）时没有引擎可失配：按"已生效"答，别给没有会话的用户报错。
    return Promise.resolve('now')
  },

  // 与 updateThinkingLevel 同一条口径：--effort 也只在 spawn 读一次，生效时机由引擎答。
  updateEffortLevel: (sessionId: string, level: EffortLevel): Promise<ThinkingUpdateTiming> => {
    if (electronAPI?.claudeCode?.updateEffortLevel) {
      return electronAPI.claudeCode.updateEffortLevel(sessionId, level)
    }
    return Promise.resolve('now')
  },

  getContextUsage: (sessionId: string): Promise<Record<string, unknown> | undefined> => {
    if (electronAPI?.claudeCode?.getContextUsage) {
      return electronAPI.claudeCode.getContextUsage(sessionId)
    }
    return Promise.resolve(undefined)
  },

  detectInstalledCli: (): Promise<CliDetectionResult | null> => {
    if (electronAPI?.claudeCode?.detectInstalledCli) {
      return electronAPI.claudeCode.detectInstalledCli()
    }
    return Promise.resolve(null)
  },

  checkEnvironment: (): Promise<EnvironmentCheckResult | null> => {
    if (electronAPI?.claudeCode?.checkEnvironment) {
      return electronAPI.claudeCode.checkEnvironment()
    }
    return Promise.resolve(null)
  },

  installCli: (): Promise<{ success: boolean; error?: string } | null> => {
    if (electronAPI?.claudeCode?.installCli) {
      return electronAPI.claudeCode.installCli()
    }
    return Promise.resolve(null)
  },

  getCliUpdateState: (): Promise<CliUpdateState | null> => {
    if (electronAPI?.claudeCode?.getCliUpdateState) {
      return electronAPI.claudeCode.getCliUpdateState()
    }
    return Promise.resolve(null)
  },

  checkCliUpdate: (options?: { force?: boolean }): Promise<CliUpdateCheck | null> => {
    if (electronAPI?.claudeCode?.checkCliUpdate) {
      return electronAPI.claudeCode.checkCliUpdate(options)
    }
    return Promise.resolve(null)
  },

  onCliUpdateState: (callback: (state: CliUpdateState | null) => void): (() => void) => {
    if (electronAPI?.claudeCode?.onCliUpdateState) {
      return electronAPI.claudeCode.onCliUpdateState(callback)
    }
    return () => {}
  },

  updateCli: (): Promise<{ success: boolean; error?: string } | null> => {
    if (electronAPI?.claudeCode?.updateCli) {
      return electronAPI.claudeCode.updateCli()
    }
    return Promise.resolve(null)
  },

  onInstallProgress: (callback: (progress: InstallProgress) => void): (() => void) => {
    if (electronAPI?.claudeCode?.onInstallProgress) {
      return electronAPI.claudeCode.onInstallProgress(callback)
    }
    return () => {}
  },

  getProxyStatus: (): Promise<ProxyStatus | null> => {
    if (electronAPI?.claudeCode?.getProxyStatus) {
      return electronAPI.claudeCode.getProxyStatus()
    }
    return Promise.resolve(null)
  },

  isProxyRunning: (): Promise<boolean> => {
    if (electronAPI?.claudeCode?.isProxyRunning) {
      return electronAPI.claudeCode.isProxyRunning()
    }
    return Promise.resolve(false)
  },

  notifyEngineSourceChanged: (source: string): Promise<void> => {
    if (electronAPI?.claudeCode?.notifyEngineSourceChanged) {
      return electronAPI.claudeCode.notifyEngineSourceChanged(source)
    }
    return Promise.resolve()
  },

  // App version
  getAppVersion: (): Promise<string> => {
    if (electronAPI?.getAppVersion) {
      return electronAPI.getAppVersion()
    }
    return Promise.resolve('0.0.0')
  },

  // getCwd — get current working directory from main process
  getCwd: (): Promise<string> => {
    if (electronAPI?.getCwd) {
      return electronAPI.getCwd()
    }
    return Promise.resolve('/')
  },

  // Notification API
  showNotification: (options: { title: string; message: string; sessionId?: string }): void => {
    if (electronAPI?.showNotification) {
      electronAPI.showNotification(options)
    }
  },
  onNotificationClicked: (callback: (detail: { sessionId: string }) => void): (() => void) => {
    if (electronAPI?.onNotificationClicked) {
      return electronAPI.onNotificationClicked(callback)
    }
    return () => {}
  },

  // Preview API — HTTP 预览 URL 给 webview；frame URL 给设计预览 iframe 的专用源
  preview: {
    getUrl: (filePath: string): Promise<string | null> => {
      if (electronAPI?.preview?.getUrl) {
        return electronAPI.preview.getUrl(filePath)
      }
      return Promise.resolve(null)
    },
    getFrameUrl: (filePath: string): Promise<string | null> => {
      if (electronAPI?.preview?.getFrameUrl) {
        return electronAPI.preview.getFrameUrl(filePath)
      }
      if (_isH5Mode) return h5ApiClient.getPreviewFrameUrl(filePath)
      return Promise.resolve(null)
    },
  },

  // ── 命名空间对象（从 ./api/*.ts 导入） ──
  agents,
  artifacts,
  browserUse,
  changelog,
  computerUse,
  cron,
  debug,
  design,
  factory,
  git,
  h5Access,
  mcp,
  memory,
  mobile,
  officecli,
  paste,
  pet: petApi,
  plugins,
  queue,
  rtk,
  session,
  shell,
  skills,
  superAgent,
  team,
  terminal,
  todo,
  trace,
  update,
  voice,
  app: appApi,

  // ── 直接访问器（getter） ──
  // ClaudeCode API — direct access to the claudeCode IPC bridge
  // Used by chat.ts for session lifecycle, streaming, and permission management.
  // Returns null when running outside Electron (SSR / unit tests).
  // In H5 mode, returns the H5 adapter instead of the IPC bridge.
  get claudeCode(): ElectronClaudeCodeAPI | null {
    if (h5Adapter) return h5Adapter
    return electronAPI?.claudeCode ?? null
  },

  // Image API — direct access to the image IPC bridge
  get image() {
    return electronAPI?.image ?? null
  },

  // Logger API — direct access to the logger IPC bridge
  get logger() {
    return electronAPI?.logger ?? null
  },

  // Skill Manager V2 API — direct access to the skillManagerV2 IPC bridge
  get skillManagerV2() {
    return electronAPI?.skillManagerV2 ?? null
  },
}
