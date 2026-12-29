import { ipcMain, BrowserWindow, app } from 'electron'
import type { WebContents } from 'electron'
import { EngineFactory } from './engines/EngineFactory'
import type { EngineSessionConfig, EngineType, ImageAttachment, PermissionDecision } from './engines/types'
import { info, warn, error, debug } from '../infra/logger'
import { SessionHistoryManager } from '../session/sessionHistoryManager'
import { listSuperAgentSessionTypes } from '../superAgent/ownedSessions'
import {
  detectInstalledCli,
  checkEnvironment,
  installCli,
  checkCliUpdate,
  getCliUpdateState,
  invalidateCliUpdateState,
  updateCli,
  isCommandAvailable,
  installCommand,
} from './cliDetector'
import { proxyManager } from '../infra/proxyManager'
import { probeMcpServer, type McpProbeConfig, type McpProbeResult } from '../tools/mcpProbe'
import { loadMcpConfig, saveMcpConfig, buildEnabledMcpConfig, type PersistedMcpServer } from '../tools/mcpConfigStore'
import { readClaudeMcpState, setClaudeMcpEnabled } from '../tools/claudeMcpState'
import { findCuaDriverBinary, getCuaDriverVersion } from '../tools/cuaDriverService'
import {
  detectBuiltinFromConfig,
  resolveBuiltinMcp,
} from '../tools/mcpConfigResolver'
import { localizeBuiltinMcp, type LocalizeSource } from '../tools/builtinMcpInstaller'
import {
  piMcpJsonPath,
  projectMcpForPi,
  readPiForeignServers,
  setPiForeignServerEnabled,
  syncPiMcpConfigFromStore,
} from '../tools/piMcpProjection'
import { loadGuiSettings } from '../ipc/settingsIpc'
import { installPiSdk } from './piInstaller'
import { engineGateway } from './engineGateway'
import { prepareContextBeforeSend } from './contextUsageService'
import { claudeCodeNamespace, type ExtensionDialogAnswer, type PermissionUpdate } from '@/shared/channels/claudeCode'
import type { EffortLevel } from '@/shared/effort'
import { channelNames, eventChannels } from '@/shared/channelMap'

// channel 名从 claudeCode 表派生 — 与 preload bridge / renderer 类型共享同一真相源，
// 拼写漂移在编译期暴露。
const CLAUDE_CODE_CHANNELS = channelNames(claudeCodeNamespace.channels, 'claude-code:')
const CLAUDE_CODE_EVENTS = eventChannels(claudeCodeNamespace.events, 'claude-code:')

export function setMainWindow(window: BrowserWindow) {
  EngineFactory.setMainWindow(window)
}

/** 把主进程的更新结论推给渲染层；settings 的导航红点靠它保持同步。 */
function sendCliUpdateState(target: WebContents | null | undefined) {
  if (!target || target.isDestroyed()) return
  target.send(CLAUDE_CODE_EVENTS.onCliUpdateState, getCliUpdateState())
}

/**
 * MCP 面板改动之后同步 pi 读的那份 mcp.json (issue #53)。
 *
 * 只在当前选的是 pi 引擎时落盘 —— 那份文件同时属于用户自己跑的 `pi` CLI，
 * 一个只用 Claude 的配置没有理由往别人文件里写东西。Claude 那条路一直是
 * spawn 时 `--mcp-config <tmpfile>`，这里不动它。
 *
 * pi 会话 spawn 前 PiSessionProcess 还会再投影一次（那才是权威落点）；这里只是
 * 让 `pi mcp list`、独立 pi、以及面板上的 pi 实况立刻跟上开关动作。
 */
async function syncPiMcpIfPiSelected(action: string): Promise<void> {
  try {
    const settings = await loadGuiSettings()
    if (settings?.engineType !== 'pi') return
    const result = syncPiMcpConfigFromStore()
    if (result.error) warn('ClaudeCodeIPC', `MCP sync for pi skipped after ${action} | ${result.error}`)
  } catch (err) {
    warn('ClaudeCodeIPC', `MCP sync for pi failed after ${action}: ${err}`)
  }
}

export function registerClaudeCodeIPC() {
  info('ClaudeCodeIPC', 'Initializing with EngineFactory')

  ipcMain.handle(CLAUDE_CODE_CHANNELS.startSession, async (_, sessionId: string, config: EngineSessionConfig) => engineGateway.startSession(sessionId, config))

  ipcMain.handle(CLAUDE_CODE_CHANNELS.sendMessage, async (_, sessionId: string, content: string, images?: ImageAttachment[]) => {
    // 预测式压缩（#166）：预计下一轮超过 80% 时先在主进程受控压缩，再投递用户消息。
    await prepareContextBeforeSend(sessionId, content)
    return engineGateway.sendMessage(sessionId, content, images)
  })

  ipcMain.handle(CLAUDE_CODE_CHANNELS.abort, async (_, sessionId: string) => engineGateway.abort(sessionId))

  ipcMain.handle(CLAUDE_CODE_CHANNELS.stop, async (_, sessionId: string) => engineGateway.stop(sessionId))

  ipcMain.handle(CLAUDE_CODE_CHANNELS.suspendSession, async (_, sessionId: string) => engineGateway.suspendSession(sessionId))

  ipcMain.handle(CLAUDE_CODE_CHANNELS.resumeSession, async (_, sessionId: string) => engineGateway.resumeSession(sessionId))

  ipcMain.handle(CLAUDE_CODE_CHANNELS.getSessionStatus, async (_, sessionId: string) => engineGateway.getSessionStatus(sessionId))

  ipcMain.handle(CLAUDE_CODE_CHANNELS.getActiveSessions, async () => engineGateway.getActiveSessions())

  ipcMain.handle(CLAUDE_CODE_CHANNELS.isSessionActive, async (_, sessionId?: string) => engineGateway.isSessionActive(sessionId))

  ipcMain.handle(CLAUDE_CODE_CHANNELS.listAgents, async (_, cwd?: string, engineType?: string) => engineGateway.listAgents(cwd, engineType as EngineType))

  // 与 setModel / setPermissionMode 同构：失败原样抛出，渲染层据此把开关退回点击前的状态。
  // 曾经这里 try/catch 只记日志并返回 undefined，invoke 永远 resolve 成功，界面就停在
  // 一个从没生效的开关上（issue #49）。
  ipcMain.handle(CLAUDE_CODE_CHANNELS.updateThinkingLevel, async (_, sessionId: string, enabled: boolean) => engineGateway.updateThinkingLevel(sessionId, enabled))
  // --effort 同样只在 spawn 读一次，生效时机与失败都按 thinking 那条链的同一口径回给界面。
  ipcMain.handle(CLAUDE_CODE_CHANNELS.updateEffortLevel, async (_, sessionId: string, level: EffortLevel) => engineGateway.updateEffortLevel(sessionId, level))

  ipcMain.handle(CLAUDE_CODE_CHANNELS.isEngineAvailable, async (_, engineType: string) => {
    debug('ClaudeCodeIPC', `→ isEngineAvailable | engine=${engineType}`)
    return EngineFactory.getEngineAvailability(engineType as EngineType)
  })

  ipcMain.handle(CLAUDE_CODE_CHANNELS.installPiSdk, async () => {
    info('ClaudeCodeIPC', '→ installPiSdk')
    return installPiSdk()
  })

  ipcMain.handle(CLAUDE_CODE_CHANNELS.submitToolAnswer, async (_, sessionId: string, toolCallId: string, answers: Record<string, string>) => engineGateway.submitToolAnswer(sessionId, toolCallId, answers))

  // ==================== 会话历史管理 ====================
  ipcMain.handle(CLAUDE_CODE_CHANNELS.listProjectSessions, async (_, cwd: string) => {
    info('ClaudeCodeIPC', `→ listProjectSessions | cwd=${cwd}`)
    try {
      const sessions = await SessionHistoryManager.listProjectSessions(cwd)
      return sessions.map(s => ({
        ...s,
        title: SessionHistoryManager.getSessionTitle(s),
        displayTime: SessionHistoryManager.formatTimestamp(s.lastMessageTimestamp),
      }))
    } catch (err) {
      error('ClaudeCodeIPC', `✗ listProjectSessions`, { error: String(err) })
      throw err
    }
  })

  ipcMain.handle(CLAUDE_CODE_CHANNELS.skipToolAnswer, async (_, sessionId: string, toolCallId: string) => engineGateway.skipToolAnswer(sessionId, toolCallId))

  // ──────────────────── can_use_tool / control_request ────────────────────

  ipcMain.handle(
    CLAUDE_CODE_CHANNELS.allowPermission,
    async (
      _,
      sessionId: string,
      requestId: string,
      updatedInput?: Record<string, unknown>,
      decisionClassification?: 'user_temporary' | 'user_permanent',
      updatedPermissions?: PermissionUpdate[],
    ) =>
      engineGateway.allowPermission(sessionId, requestId, updatedInput, decisionClassification, updatedPermissions),
  )

  ipcMain.handle(
    CLAUDE_CODE_CHANNELS.denyPermission,
    async (_, sessionId: string, requestId: string, message?: string, options?: { interrupt?: boolean }) =>
      engineGateway.denyPermission(sessionId, requestId, message, options),
  )

  ipcMain.handle(
    CLAUDE_CODE_CHANNELS.respondPermission,
    async (_, sessionId: string, requestId: string, decision: PermissionDecision) =>
      engineGateway.respondPermission(sessionId, requestId, decision),
  )

  // 应答失败必须让 invoke reject：渲染层靠它把对话框退回可重试态，
  // 回一个被吞掉的异常等于把「没答上」显示成「答好了」(#54)。
  ipcMain.handle(
    CLAUDE_CODE_CHANNELS.respondExtensionDialog,
    (_, sessionId: string, dialogId: string, answer: ExtensionDialogAnswer) =>
      engineGateway.respondExtensionDialog(sessionId, dialogId, answer),
  )

  ipcMain.handle(
    CLAUDE_CODE_CHANNELS.setPermissionMode,
    async (_, sessionId: string, mode: 'default' | 'plan' | 'acceptEdits' | 'bypassPermissions') =>
      engineGateway.setPermissionMode(sessionId, mode),
  )

  ipcMain.handle(CLAUDE_CODE_CHANNELS.setModel, async (_, sessionId: string, model: string | undefined) => engineGateway.setModel(sessionId, model))

  ipcMain.handle(CLAUDE_CODE_CHANNELS.getMcpStatus, async (_, sessionId: string) => engineGateway.getMcpStatus(sessionId))

  ipcMain.handle(CLAUDE_CODE_CHANNELS.getContextUsage, async (_, sessionId: string) => engineGateway.getContextUsage(sessionId))

  ipcMain.handle(CLAUDE_CODE_CHANNELS.getSettings, async (_, sessionId: string) => engineGateway.getSettings(sessionId))

  ipcMain.handle(CLAUDE_CODE_CHANNELS.stopEngineTask, async (_, sessionId: string, taskId: string) => engineGateway.stopEngineTask(sessionId, taskId))

  ipcMain.handle(CLAUDE_CODE_CHANNELS.getPendingPermissionRequestIds, async (_, sessionId: string) => engineGateway.getPendingPermissionRequestIds(sessionId))

  ipcMain.handle(CLAUDE_CODE_CHANNELS.listAllSessions, async () => {
    info('ClaudeCodeIPC', '→ listAllSessions')
    try {
      const sessions = await SessionHistoryManager.listAllSessions()
      // Super Agent 的 Router/Worker 转录与普通聊天住在同一个 JSONL 目录里，
      // 侧边栏恢复扫的是这份历史 —— 不在源头认出它们，它们就会被当成普通会话建行。
      const owned = listSuperAgentSessionTypes(app.getPath('userData'))
      return sessions.map(s => {
        const ownedType = owned.get(s.sessionId)
        return {
          ...s,
          title: SessionHistoryManager.getSessionTitle(s),
          displayTime: SessionHistoryManager.formatTimestamp(s.lastMessageTimestamp),
          ...(ownedType ? { sessionType: ownedType } : {}),
        }
      })
    } catch (err) {
      error('ClaudeCodeIPC', `✗ listAllSessions`, { error: String(err) })
      throw err
    }
  })

  ipcMain.handle(CLAUDE_CODE_CHANNELS.getFullSession, async (_, projectPath: string, sessionId: string, engineType?: 'claude-code' | 'pi') => {
    info('ClaudeCodeIPC', `→ getFullSession | projectPath=${projectPath} | sessionId=${sessionId.slice(0, 8)} | engine=${engineType ?? '(auto)'}`)
    try {
      const fullSession = await SessionHistoryManager.getFullSession(projectPath, sessionId, engineType)
      return fullSession
    } catch (err) {
      error('ClaudeCodeIPC', `✗ getFullSession`, { error: String(err) })
      throw err
    }
  })

  ipcMain.handle(CLAUDE_CODE_CHANNELS.resolveAgentTranscriptPath, async (_, projectPath: string, sessionId: string, agentId: string) => {
    try {
      return SessionHistoryManager.getAgentTranscriptPath(projectPath, sessionId, agentId)
    } catch (err) {
      error('ClaudeCodeIPC', `✗ resolveAgentTranscriptPath`, { error: String(err) })
      return null
    }
  })

  ipcMain.handle(CLAUDE_CODE_CHANNELS.findAgentTranscriptByToolUse, async (_, projectPath: string, sessionId: string, toolUseId: string) => {
    try {
      return SessionHistoryManager.findAgentTranscriptByToolUse(projectPath, sessionId, toolUseId)
    } catch (err) {
      error('ClaudeCodeIPC', `✗ findAgentTranscriptByToolUse`, { error: String(err) })
      return null
    }
  })

  ipcMain.handle(CLAUDE_CODE_CHANNELS.restoreSession, async (_, sessionId: string, projectPath: string, engineType?: 'claude-code' | 'pi') => {
    info('ClaudeCodeIPC', `→ restoreSession | sessionId=${sessionId.slice(0, 8)} | projectPath=${projectPath} | engine=${engineType ?? '(auto)'}`)
    try {
      const fullSession = await SessionHistoryManager.getFullSession(projectPath, sessionId, engineType)
      return fullSession
    } catch (err) {
      error('ClaudeCodeIPC', `✗ restoreSession`, { error: String(err) })
      throw err
    }
  })

  ipcMain.handle(CLAUDE_CODE_CHANNELS.detectInstalledCli, async () => {
    return detectInstalledCli()
  })

  ipcMain.handle(CLAUDE_CODE_CHANNELS.checkEnvironment, async () => {
    return checkEnvironment()
  })

  ipcMain.handle(CLAUDE_CODE_CHANNELS.installCli, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    try {
      return await installCli(win, (progress) => {
        win?.webContents.send(CLAUDE_CODE_EVENTS.onInstallProgress, progress)
      })
    } finally {
      invalidateCliUpdateState()
      sendCliUpdateState(win?.webContents)
    }
  })

  ipcMain.handle(CLAUDE_CODE_CHANNELS.getCliUpdateState, async () => {
    return getCliUpdateState()
  })

  // force 只给「用户点了检查更新」和安装/更新后的复核；后台检查走缓存与退避。
  ipcMain.handle(CLAUDE_CODE_CHANNELS.checkCliUpdate, async (event, options?: { force?: boolean }) => {
    const result = await checkCliUpdate({ force: options?.force === true })
    sendCliUpdateState(event.sender)
    return result
  })

  // 更新复用 installProgress 事件通道 —— 渲染端只有这一条安装/更新进度面。
  ipcMain.handle(CLAUDE_CODE_CHANNELS.updateCli, async (event) => {
    try {
      return await updateCli((progress) => {
        event.sender.send(CLAUDE_CODE_EVENTS.onInstallProgress, progress)
      })
    } finally {
      invalidateCliUpdateState()
      sendCliUpdateState(event.sender)
    }
  })

  ipcMain.handle(CLAUDE_CODE_CHANNELS.getProxyStatus, async () => {
    return proxyManager.getStatus()
  })

  ipcMain.handle(CLAUDE_CODE_CHANNELS.isProxyRunning, async () => {
    return proxyManager.isRunning()
  })

  // ── MCP Probe ── 直接探测 MCP 服务器（不依赖 engine session）
  ipcMain.handle('mcp:probeServer', async (_, config: McpProbeConfig): Promise<McpProbeResult> => {
    // 内置 MCP 服务器路径解析委托给 mcpConfigResolver，
    // 与 buildEnabledMcpConfig 共享同一份解析逻辑。
    // - cua-driver / browser-use：依赖缺失 → 探测失败
    // - cdp-bridge / chrome-devtools：本地安装可选，缺失回退钉版本 uvx/npx；
    //   用户改写过 command 时（fallback-original）按原配置探测
    const builtin = detectBuiltinFromConfig(config)
    if (builtin) {
      const resolution = resolveBuiltinMcp(builtin, {
        command: config.command,
        args: config.args,
      })
      if (resolution.status === 'missing') {
        return { status: 'failed', error: resolution.error }
      }
      if (resolution.status === 'resolved') {
        config = {
          ...config,
          command: resolution.config.command,
          args: resolution.config.args ?? config.args,
          env: { ...config.env, ...resolution.config.env },
        }
      }
    }

    debug('McpProbe', `Probing server | type=${config.type} | command=${config.command || config.url}`)
    const result = await probeMcpServer(config)
    // 内置服务器经过解析后，真正 spawn 的命令和存储的不一致（钉版本、
    // Windows 的 cmd /c 包装）。把它回给 UI，否则「测试连接失败」时用户
    // 只能看到预设里那条永远跑不通的 npx 命令。
    const effectiveCommand = config.command
      ? [config.command, ...(config.args || [])].join(' ')
      : undefined
    debug('McpProbe', `Probe result | status=${result.status} | tools=${result.tools?.length ?? 0} | effective=${effectiveCommand} | error=${result.error || '(none)'}`)
    return effectiveCommand ? { ...result, effectiveCommand } : result
  })

  // ── MCP Dependency Check ── 检测内置 MCP 服务器依赖的命令（uvx/npx 等）是否可用
ipcMain.handle('mcp:checkDependency', async (_, command: string) => {
  debug('McpDependency', `Checking dependency | command=${command}`)
  // cua-driver 特殊处理：它的安装路径不在系统 PATH 里（安装脚本创建的
  // junction/symlink 可能尚未被 Electron 进程的 PATH 缓存感知），
  // 使用 cuaDriverService 的 findCuaDriverBinary() 统一检测逻辑。
  if (command === 'cua-driver') {
    const binaryPath = findCuaDriverBinary()
    if (!binaryPath) {
      debug('McpDependency', 'cua-driver not found in PATH or well-known locations')
      return { available: false, version: null, path: null }
    }
    const version = await getCuaDriverVersion(binaryPath)
    debug('McpDependency', `cua-driver found | path=${binaryPath} | version=${version || '(none)'}`)
    return { available: true, version, path: binaryPath }
  }
  const status = await isCommandAvailable(command)
  debug('McpDependency', `Result | available=${status.available} | version=${status.version || '(none)'}`)
  return status
})

  // ── MCP Dependency Install ── 一键安装缺失的依赖（当前仅支持 uv → 提供 uvx）
  ipcMain.handle('mcp:installDependency', async (event, command: 'uv') => {
    const win = BrowserWindow.fromWebContents(event.sender)
    info('McpDependency', `Installing dependency | command=${command}`)
    return installCommand(command, (progress) => {
      win?.webContents.send('mcp:installProgress', progress)
    })
  })

  // ── MCP 预设本地化 ── 把 uvx/npx 形态的内置预设一次性装到持久位置
  //
  // 由渲染层在用户启用某个内置预设时后台触发（见 store.toggleServerEnabled）。
  // 进度复用 mcp:installProgress —— 渲染端只有这一条安装/进度面。
  // 返回值是状态而不是布尔：调用方要区分「本来就本地直连」「这
  // 个 key 没有本地化形态」「装失败」，三者的 UI 含义不同。
  ipcMain.handle('mcp:localizeBuiltin', async (event, key: string, source: LocalizeSource) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    info('McpDependency', `Localizing builtin MCP preset | key=${key} | command=${source?.command || '(none)'}`)
    return localizeBuiltinMcp(key, source, (progress) => {
      win?.webContents.send('mcp:installProgress', progress)
    })
  })

  // ── MCP Config CRUD ── 持久化到 <userData>/mcp-servers.json
  // 文件路径与加载/保存逻辑共享自 mcpConfigStore，供 sessionProcess 的
  // --mcp-config 注入路径复用，避免两边各自实现导致行为分歧。

  ipcMain.handle('mcp:getServers', async () => ({ mcpServers: loadMcpConfig() }))

  // Claude 原生 MCP（~/.claude.json user/local scope）的状态与开关。
  // 这些条目由 Claude CLI 自己发现，不落进 mcp-servers.json，所以走单独一条账。
  ipcMain.handle('mcp:getClaudeState', async (_event, projectRoot?: string) =>
    readClaudeMcpState(projectRoot ?? '', { managed: loadMcpConfig() }),
  )

  ipcMain.handle('mcp:setClaudeServerEnabled', async (_event, name: string, enabled: boolean, projectRoot?: string) =>
    setClaudeMcpEnabled(name, enabled, projectRoot ?? ''),
  )

  ipcMain.handle('mcp:addServer', async (_event, name: string, server: PersistedMcpServer) => {
    const servers = loadMcpConfig()
    servers[name] = { ...server, _source: 'settings.json' }
    saveMcpConfig(servers)
    await syncPiMcpIfPiSelected('addServer')
    return { success: true }
  })

  ipcMain.handle('mcp:updateServers', async (_event, servers: Record<string, PersistedMcpServer>) => {
    // 用户级 ~/.claude.json 的只读条目不能落进 mcp-servers.json，否则会被重复注入。
    const managed = Object.fromEntries(
      Object.entries(servers).filter(([, server]) => server?._source !== 'claude.json'),
    )
    saveMcpConfig(managed)
    await syncPiMcpIfPiSelected('updateServers')
    return { success: true }
  })

  ipcMain.handle('mcp:deleteServer', async (_event, name: string) => {
    const servers = loadMcpConfig()
    delete servers[name]
    saveMcpConfig(servers)
    // 磁盘上不再有这一条，下次投影会把它从 pi 的 mcp.json 里摘掉
    await syncPiMcpIfPiSelected('deleteServer')
    return { success: true }
  })

  ipcMain.handle('mcp:toggleEnabled', async (_event, name: string, enabled: boolean) => {
    const servers = loadMcpConfig()
    if (servers[name]) {
      servers[name].enabled = enabled
      saveMcpConfig(servers)
      await syncPiMcpIfPiSelected('toggleEnabled')
    }
    return { success: true }
  })

  /**
   * 返回当前会被注入到 claude-code CLI 的 MCP 服务器名称列表。
   *
   * 用于 UI 给已注册到 CLI 的服务器加一个「Claude Code 已加载」标记，
   * 让用户能直观看到哪些 MCP 真正在对话里可用。
   */
  ipcMain.handle('mcp:getActiveMcpNames', async () => {
    const cfg = buildEnabledMcpConfig()
    return cfg ? Object.keys(cfg.mcpServers) : []
  })

  /**
   * pi 引擎下 MCP 的实况 (issue #53)。三件事一起返回，因为它们回答的是同一个问题
   * ——「面板上的开关在 pi 里算不算数」：
   * - configured: 投影进 mcp.json 的条目，含最终落盘的 server 名（可能被清洗过）
   * - skipped:    面板里启用了、却被 pi 的 schema 挡在外面的（SSE、缺 command/url、撞名）
   * - foreign:    文件里不由本项目管理的条目。它们在我们的 pi 会话里会真的起子进程，
   *               不列出来就等于「一个没被任何界面认领的外部进程」。
   */
  ipcMain.handle('mcp:getPiState', async () => {
    const projection = projectMcpForPi(loadMcpConfig())
    return {
      path: piMcpJsonPath(),
      configured: projection.entries.map(item => ({
        name: item.name,
        sourceKey: item.sourceKey,
        enabled: item.entry.enabled !== false,
      })),
      skipped: projection.skipped,
      foreign: readPiForeignServers(),
    }
  })

  /**
   * 开关一条用户自有的 pi server：就地只改 enabled，不去接管它的 command/env。
   * 口径跟着 pi 自己的 `/mcp` —— 改动保存回定义这个 server 的那份文件。
   */
  ipcMain.handle('mcp:setPiServerEnabled', async (_event, name: string, enabled: boolean) =>
    setPiForeignServerEnabled(name, enabled),
  )
}

export function getPool(): { killAll: () => void } | null {
  // Delegate to EngineFactory which manages all engine instances (Claude Code + Pi).
  // This was previously a null-returning stub — main.ts called getPool().killAll()
  // on window close / app quit, but the call was dead code because pool was always null.
  return {
    killAll: () => EngineFactory.killAll(),
  }
}
