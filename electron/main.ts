/**
 * SpaceCode — Electron main entry point.
 *
 * After refactoring, this file is pure startup orchestration:
 *   1. Early environment + logging setup
 *   2. App.whenReady → create window, tray, register all IPC handlers,
 *      auto-start servers, init auto-updater
 *   3. App lifecycle hooks (window-all-closed, before-quit)
 *
 * All window creation, tray, menu, and IPC handler logic lives in
 * dedicated modules under electron/windows/ and electron/ipc/.
 */
import { app, globalShortcut, BrowserWindow, ipcMain, session, dialog, safeStorage, shell } from 'electron'
import { dirname, isAbsolute, relative, resolve } from 'path'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'fs'
import { randomUUID } from 'crypto'
import { config } from 'dotenv'
import { TerminalManager } from './infra/terminalManager'
import { claudeCodeNamespace } from '@/shared/channels/claudeCode'
import { normalizeSuperAgentMaxWorkers } from '@/shared/channels/superAgent'
import { GENUI_SANDBOX_DEV_PORT } from '@/shared/genuiSandbox'
import { channelNames, eventChannels } from '@/shared/channelMap'
import type { WorkflowRunSummary, WorkflowSummary } from '@/shared/channels/team'
import { registerGitIPCHandlers } from './git/gitService'
import { registerMemoryIPCHandlers } from './memory/memoryService'
import { registerSkillsIPCHandlers, registerLocalLibraryIPCHandlers } from './skills/skillsService'
import { registerSkillManagerV2IPCHandlers } from './skillManagerV2'
import { registerAgentsIPCHandlers } from './skills/agentsService'
import { registerPluginsIPCHandlers } from './skills/pluginsService'
import { registerArtifactsIPCHandlers, stopArtifactsWatch } from './skills/artifactsService'
import { registerCronIPCHandlers } from './cron/cronService'
import { registerTodoIPCHandlers } from './todo/todoService'
import { startImageGenMcpServer, stopImageGenMcpServer } from './imagegen/imageGenMcpServer'
import { startBrowserMcpServer, stopBrowserMcpServer } from './browser/browserMcpServer'
import { startBrowserHost, registerBrowserIPCHandlers, stopBrowserHost } from './browser/browserIpc'
import { engineGateway, onEngineSessionAbort, onEngineSessionStart } from './engine/engineGateway'
import { EngineFactory } from './engine/engines/EngineFactory'
import { registerOfficeCliIPCHandlers, cleanupOfficeCli, ensureOfficeCliInstalled } from './tools/officeCliService'
import { registerCuaDriverIPCHandlers, cleanupCuaDriverMcp } from './tools/cuaDriverService'
import { registerBrowserUseIPCHandlers, cleanupBrowserUseMcp } from './tools/browserUseService'
import { registerClaudeCodeIPC } from './engine/claudeCodeIPC'
import {
  configureEngineProcessLedger,
  flushEngineProcessLedgerSync,
  installEngineProcessExitGuard,
  sweepStaleEngineProcesses,
} from './engine/engineProcessLedger'
import { disposeEngineWatchdog } from './engine/engineProcessWatchdog'
import { registerContextUsageIPC, startContextUsageService } from './engine/contextUsageService'
import { checkCliUpdate, getCliUpdateState, invalidateCliUpdateState } from './engine/cliDetector'
import { initAutoUpdater, registerAutoUpdaterIPC, destroyAutoUpdater, installUpdateOnQuit } from './infra/autoUpdaterService'
import { registerPromptOptimizerIPC } from './skills/promptOptimizerIPC'
import { registerDesignIPCHandlers } from './design/designService'
import { bringToFront, parseNotificationLaunchArgv, registerNotificationIPCHandlers, registerNotificationProtocol } from './infra/notificationService'
import {
  initLogger, info, warn, error, debug, isDebugMode, flushLogsSync,
} from './infra/logger'
import { flushTraceSidecars } from './infra/traceSidecar'
import { proxyManager, buildProxyConfigFromSettings } from './infra/proxyManager'
import { sweepStaleTempArtifacts } from './session/tempArtifacts'
import { getSpawnEnvironment } from './session/spawnEnvironment'
import { rtkManager } from './tools/rtkManager'
import { PetFileService } from './pet/petFileService'
import { PetWindowController } from './pet/petWindowManager'
import { registerPetIpcHandlers } from './pet/petIpcHandlers'
import { setupLinuxPlatform } from './infra/platformSetup'
import { registerPreviewServerIPCHandlers, cleanupPreviewServer } from './infra/previewServer'
import { registerPreviewProtocol, registerPreviewScheme } from './infra/previewProtocol'
import { previewGrants } from './infra/previewGrants'
import { installProcessErrorGuards, markQuitting, hideDockIcon } from './infra/appLifecycle'
import { registerGenuiSandboxProtocol, registerGenuiSandboxScheme } from './genui/sandboxProtocol'
import { resolveSandboxResourceRoot } from './genui/sandboxRoot'
import {
  shouldStartDesktopSandboxHost,
  startSandboxStaticServer,
  type SandboxStaticServer,
} from './genui/sandboxStaticServer'

// ── Split modules ───────────────────────────────────────────────
import { createWindow, createSplashScreen, closeSplashScreen, getMainWindow, MAIN_WINDOW_PARTITION } from './windows/mainWindow'
import { createTray, destroyTray } from './windows/tray'
import { registerCoreIPCHandlers } from './ipc/coreIpcHandlers'
import { registerH5AccessIPCHandlers, getH5Server, setH5Server, getH5AuthService } from './ipc/h5IpcHandlers'
import { registerImIPCHandlers } from './ipc/imIpcHandlers'
import { registerRtkIPCHandlers } from './ipc/rtkIpcHandlers'
import { registerMobileIPCHandlers, getMobileServer, setMobileServer, getMobileUnsubscribe, setMobileUnsubscribe } from './ipc/mobileIpcHandlers'
import { registerSettingsIPCHandlers, loadGuiSettings, readGuiSettingsSync } from './ipc/settingsIpc'
import { registerTraceIPCHandlers } from './ipc/traceIpc'
import { registerVoiceIPCHandlers } from './voice/voiceIpcHandlers'
import { registerFactoryIPCHandlers } from './factory/factoryService'
import {
  createBroadcastingSuperAgentService,
  registerSuperAgentIPCHandlers,
} from './superAgent/superAgentIpc'
import type { SuperAgentService } from './superAgent/service'
import { defaultSuperAgentEngineBridge } from './superAgent/engineBridge'
import { truncateTeammateInstructions, type SuperAgentTeammateRosterEntry } from './superAgent/prompts'
import { initializeTeamStorage, type TeamStorageHandle } from './team/initialize'
import { TeamDatabaseError, formatTeamDatabaseErrorDetail } from './team/database'
import { createTeamService } from './team/service'
import { createTeammateTransferService } from './team/teammateTransfer'
import { registerTransferDialogHandlers } from './team/transferDialogIpc'
import { createGlobalSkillContentSource, createGlobalSkillContentWriter, createMcpServersFileSource } from './team/transferSources'
import { registerTeamIPCHandlers, broadcastChannelTask, broadcastChannelApproval, broadcastMemoryReview } from './team/teamIpc'
import { bindAgentMemoryDatabase } from './team/agentMemories'
import { agentMemoryReviewCursorPath, createAgentMemoryReviewService } from './team/agentMemoryReview'
import { createAgentMemoryReviewCompleter } from './team/agentMemoryReviewModel'
import { registerQueueIPCHandlers } from './team/queueIpc'
import { createQueueService } from './team/queueService'
import { judgeUnresolvedDeliveries } from './team/queueRecovery'
import { createWorkflowScheduler } from './team/workflowScheduler'
import { createWorkflowTriggerDispatcher } from './team/workflowTriggerDispatcher'
import { listEnabledTriggerRowsBySource } from './team/workflowTriggers'
import { createWorkflowGraphNodeRunner, createWorkflowStepRunner } from './team/workflowStepRunner'
import { WorkflowGithubConnector } from './team/workflowGithub'
import { showNotificationPopup } from './infra/notificationService'
import { createAutomationRunner, type AutomationTeammate } from './automation/runner'
import { createAutomationService, type AutomationService } from './automation/service'
import { recoverAutomationDeliveries } from './automation/store'
import { createWebhookServer, type WebhookServer } from './team/webhookServer'
import { createWebhookEventService, type WebhookEventInput } from './team/webhookEvents'
import { createSafeStorageWebhookCipher } from './team/webhookSecretCipher'
import { cleanupWebhookEventFiles } from './team/webhookPayload'
import { pruneWebhookReceipts, WEBHOOK_RECEIPT_RETENTION_MS } from './team/webhookStore'
import { createChannelTaskRunner } from './team/channelTaskRunner'
import { getChannelSummary } from './team/channels'
import { recoverRunningWorkflowRuns } from './team/workflowRecovery'
import { listTeammateRows } from './team/teammates'
import { loadEngineSessionConfig, resolveEngineModelAlias } from './engine/engineSessionConfig'
import { rememberSessionCwd, discoverSessionCwd } from './session/sessionCwdRegistry'
import { createTeammateStatusTracker } from './team/teammateStatusTracker'
import { startTeamAgentMcpServer, stopTeamAgentMcpServer, broadcastTeamDelivery, deliveryEventFor } from './team/teamAgentMcpServer'
import { teammateDmEngineSessionId } from './team/dmSessionId'
import { registerAgentWindowIPC } from './windows/agentWindow'
import { registerVoiceShortcut, unregisterVoiceShortcut } from './voice/voiceShortcut'

// claudeCode handler channel 名从表派生 — main.ts 侧仅 engineSourceChanged 一个 handler
const CLAUDE_CODE_CHANNELS = channelNames(claudeCodeNamespace.channels, 'claude-code:')
const CLAUDE_CODE_EVENTS = eventChannels(claudeCodeNamespace.events, 'claude-code:')

const CLI_UPDATE_CHECK_DELAY_MS = 30_000
let cliUpdateCheckTimer: NodeJS.Timeout | null = null

async function runCliUpdateCheck(): Promise<void> {
  const cached = getCliUpdateState()
  if (cached && !cached.stale) return
  await checkCliUpdate()
  const win = getMainWindow()
  if (win && !win.isDestroyed()) {
    win.webContents.send(CLAUDE_CODE_EVENTS.onCliUpdateState, getCliUpdateState())
  }
}

/**
 * 启动后延迟查一次 CLI 更新。装在安装版才查 —— 内置引擎不碰 PATH 上的 claude。
 * 后台检查失败静默：没有网络不是用户需要处理的事情，设置页手动检查时才提示。
 */
function scheduleCliUpdateCheck(delayMs = CLI_UPDATE_CHECK_DELAY_MS, onlyIfInstalled = true): void {
  if (cliUpdateCheckTimer) {
    clearTimeout(cliUpdateCheckTimer)
    cliUpdateCheckTimer = null
  }
  cliUpdateCheckTimer = setTimeout(() => {
    cliUpdateCheckTimer = null
    void (async () => {
      try {
        if (onlyIfInstalled) {
          const settings = await loadGuiSettings()
          if (settings?.engineSource !== 'installed') {
            debug('CliUpdate', 'Startup check skipped: engine source is not installed')
            return
          }
        }
        await runCliUpdateCheck()
        info('CliUpdate', 'Background CLI update check finished')
      } catch (err) {
        warn('CliUpdate', 'Background CLI update check failed', { error: String(err) })
      }
    })()
  }, delayMs)
  cliUpdateCheckTimer.unref?.()
}

// ============================================================
// App Startup
// ============================================================
const startTime = Date.now()

// 必须在任何日志调用之前注册：earlyLog 走 console.log，stdio 已坏时它会抛 write EIO
installProcessErrorGuards()

const earlyLogs: string[] = []
function earlyLog(msg: string) {
  const elapsed = Date.now() - startTime
  const line = `[EARLY] ${elapsed}ms | ${msg}`
  earlyLogs.push(line)
  console.log(line)
}

earlyLog('Process started')

const isDev = process.env.NODE_ENV !== 'production' && !app.isPackaged

// Dev 使用独立 profile：与安装版共用 userData 时，下面的单实例锁会让后启动的 dev
// 直接退出（锁按 userData 区分）；强行绕过又会回到两进程同写一份 localStorage
// LevelDB 的问题。必须在 requestSingleInstanceLock() 与 app ready 之前切换。
if (isDev) {
  const devUserData = resolve(`${app.getPath('userData')}-dev`)
  mkdirSync(devUserData, { recursive: true })
  app.setPath('userData', devUserData)
  // cookies / cache / localStorage 挂在 sessionData 下，默认值在 ready 时固化
  app.setPath('sessionData', devUserData)
  earlyLog(`Dev userData | ${devUserData}`)
}

// ============================================================
// Single Instance Guard
// ============================================================

/**
 * 会话索引与项目根存在渲染层 localStorage 里，而它落在 userData 分区的同一份
 * LevelDB 上 —— 同一 userData 只允许一个进程写。第二个实例里的持久化会整批写不
 * 出去（也不报错），用户看到的症状就是「上次打开的项目和会话，重启后不见了」。
 * 第二次启动的意图几乎总是「回到那个窗口」，所以聚焦已有实例并退出。
 *
 * 只认主进程：`ELECTRON_RUN_AS_NODE` 拉起的子进程（代理、内部引擎、pi CLI）不加载
 * 本模块，不会来抢这把锁。
 */
const acquiredSingleInstance = app.requestSingleInstanceLock()
if (!acquiredSingleInstance) {
  earlyLog('Another instance owns this userData | exiting in favour of it')
  app.quit()
} else {
  app.on('second-instance', (_event, argv) => {
    const existing = getMainWindow()
    if (existing) {
      // 裸 restore/show/focus 会被 Windows 前台锁间歇性拒绝（本进程在后台待久后只剩
      // 任务栏闪烁，用户看到的是「弹不出前台」）。bringToFront 的临时置顶绕行与
      // toast 点击路径同一套语义，见 notificationService.ts。
      bringToFront(existing)
      info('App', `Second launch focused existing window | pid=${process.pid}`)
      // Windows toast 的协议激活：点击 toast 时系统按 spacecode:// 协议拉起新实例，
      // URL 落在新实例 argv 里。这里解析出 sessionId 转发给渲染层切换到对应会话 ——
      // 不依赖 Electron 通知的进程内 click 事件（该事件在本机从未送达，见
      // notificationService.ts 文件头注释）。
      const sessionId = parseNotificationLaunchArgv(argv)
      if (sessionId) {
        existing.webContents.send('app:notificationClicked', { sessionId })
        info('Notification', `Toast activation routed | sessionId=${sessionId.slice(0, 8)}`)
      }
      return
    }
    // 首个实例还在启动中 —— 它自己马上会建窗口，这里再建就是两个窗口。
    if (!app.isReady()) return
    // 首个实例还活着但窗口已经关了。这时第二次启动必须把窗口拉回来，否则用户看到的
    // 是「点了没反应」，只能去任务管理器杀进程。
    info('App', 'Second launch with no main window | recreating')
    import('./windows/menu').then(({ createMenu }) => {
      createWindow(terminalManager, createMenu)
    })
  })
}

// ============================================================
// Environment
// ============================================================
let envPath: string
if (isDev) {
  envPath = resolve(__dirname, '../.env')
} else {
  envPath = resolve(process.resourcesPath, '.env')
}

if (existsSync(envPath)) {
  config({ path: envPath })
  earlyLog(`Loaded .env from: ${envPath}`)
} else {
  earlyLog(`No .env found at: ${envPath}`)
}

setupLinuxPlatform().forEach(note => earlyLog(`Platform | ${note}`))

// Windows: set AppUserModelId (see original comment in git history for details)
if (process.platform === 'win32') {
  app.setAppUserModelId(app.isPackaged ? 'com.spacecode.desktop' : 'com.spacecode.desktop.dev')
  // 注册 spacecode:// 协议：Windows toast 点击走协议激活（见 notificationService.ts
  // 的 buildNotificationToastXml），系统据此带 URL 拉起新实例，sessionId 经
  // second-instance 转发回渲染层切会话。
  registerNotificationProtocol()
}

app.commandLine.appendSwitch('no-sandbox')

// GenUI 卡片沙箱：scheme 必须在 app ready 之前注册，处理器在 ready 之后挂
registerGenuiSandboxScheme()

// 设计预览专用源：注册时机同上；处理器要挂到主窗口实际使用的 session
registerPreviewScheme()

/** 沙箱静态产物目录：相对 app path 的独立资源目录，口径见 `genui/sandboxRoot.ts`。 */
const genuiSandboxRoot = resolveSandboxResourceRoot(app.getAppPath())

// ============================================================
// Shared state (lifecycle-scoped)
// ============================================================
let petWindowManager: PetWindowController | null = null
let genuiSandboxDevServer: SandboxStaticServer | null = null
const terminalManager = new TerminalManager()
// T11 #81：Super Agent 服务实例 —— before-quit 显式 shutdown 有界收尾用
let superAgentService: SuperAgentService | null = null
// PA-01/PA-02：团队域 SQLite 连接与旧数据导入结果（主进程单写者）
let teamStorage: TeamStorageHandle | null = null
// #163：工作流定时触发采样器（cron tick），退出时必须清掉
let workflowSchedulerTimer: NodeJS.Timeout | null = null
// #168 本地脚本 API：只在至少一个队友开启时监听 loopback；退出时停服并删凭据
let automationService: AutomationService | null = null
/** #169：webhook 入口常驻（只为团队库存在时启动），地址供 UI 展示。 */
let webhookServerInstance: WebhookServer | null = null
let webhookBaseUrl: string | null = null

// ============================================================
// App Lifecycle
// ============================================================
app.whenReady().then(async () => {
  // 没拿到锁的进程此刻已经在退出路上。这里再建窗口和服务，等于把同一份 userData 的
  // 第二条 localStorage 写入通路重新打开 —— 那正是本次要堵掉的丢数据源头。
  if (!acquiredSingleInstance) return
  initLogger()
  info('Startup', `App ready | elapsed=${Date.now() - startTime}ms | isDev=${isDev} | isPackaged=${app.isPackaged} | debugMode=${isDebugMode()}`)

  // 启动画面先于团队库初始化与启动恢复出现：这几步在开窗之前同步执行，期间用户
  // 否则只能看到空白。
  createSplashScreen()

  const sweptTempArtifacts = sweepStaleTempArtifacts()
  if (sweptTempArtifacts.removed > 0 || sweptTempArtifacts.failed > 0) {
    info('Startup', `Stale temp artifacts swept | removed=${sweptTempArtifacts.removed} | failed=${sweptTempArtifacts.failed}`)
  }

  // 引擎进程台账：上一次实例被强杀时 before-quit 一步都执行不到，而 Windows 上
  // 父进程死亡不会带走子进程 —— 进程池里每个会话的 CLI 就此变成孤儿（实测一次
  // 异常退出漏 11 个、约 1.2GB，重开应用后仍常驻）。清场本身在建窗之后异步跑，
  // 具体原因见下面的 sweep 调用点。
  configureEngineProcessLedger({ dir: app.getPath('userData') })
  installEngineProcessExitGuard()

  // 回放早期日志
  for (const earlyMsg of earlyLogs) {
    debug('Startup', earlyMsg)
  }

  // PA-01/PA-02：团队库是全量数据迁移的落点。打开或导入失败时拒绝进入新版本：
  // 旧 super-agent 目录保持原样，不让应用带着半迁移状态继续跑。
  try {
    teamStorage = initializeTeamStorage({ userDataDir: app.getPath('userData') })
    const { totals, projects } = teamStorage.legacyImport
    info(
      'Startup',
      `Team storage ready | schema=${teamStorage.db.schemaVersion} | importedProjects=${projects.length} | tickets=${totals.tickets}`,
    )
    if (teamStorage.db.lastBackupPath) {
      info('Startup', `Team schema backup | ${teamStorage.db.lastBackupPath}`)
    }
  } catch (err) {
    const code = err instanceof TeamDatabaseError ? err.code : 'unknown'
    const reason = err instanceof Error ? err.message : String(err)
    // message 只带稳定描述，真正原因（例如 dlopen 的 `version 'GLIBC_2.34' not found`）
    // 在 detail 里；不透出来线上就只剩一句无从下手的错误。
    const detail = formatTeamDatabaseErrorDetail(err)
    error('Startup', `Team storage initialization failed | code=${code} | ${reason}${detail ? ` | detail=${detail}` : ''}`, err)
    closeSplashScreen()
    dialog.showErrorBox(
      'SpaceCode 启动失败',
      `团队数据库初始化失败（${code}）。\n旧数据目录已保留，可升级或回退后再试。\n\n${reason}${detail ? `\n${detail}` : ''}`,
    )
    app.quit()
    return
  }

  // #163 工作流启动恢复：上次进程遗留的 running Run 收口为 failed，避免僵尸 Run
  // 永久占住「同一工作流只允许一个 running」的重叠守卫。awaiting_approval 保留 ——
  // 审批答案是纯数据库操作，重启后仍可原地回答。
  try {
    const workflowRecovery = recoverRunningWorkflowRuns(
      teamStorage.db.connection,
      new Date().toISOString(),
    )
    if (workflowRecovery.interrupted.length > 0) {
      info('Startup', `Workflow run recovery | interrupted=${workflowRecovery.interrupted.length}`)
    }
  } catch (err) {
    warn('Startup', `Workflow run recovery failed | ${err instanceof Error ? err.message : String(err)}`)
  }

  // #162 队列启动恢复：上一次进程崩溃时 starting/running 的 delivery，读引擎
  // 转录对账（跑完 → completed；没跑完 → 普通消息 requeue、插话 interrupted）。
  // cwd 定位两层：本进程见过的（内存表，刚启动为空）→ 引擎转录首行反查；
  // 都 miss 按 interrupted 收敛，绝不静默重放。
  try {
    const queueRecovery = judgeUnresolvedDeliveries(teamStorage.db, {
      resolveWorkingDirectory: (sessionId) => discoverSessionCwd(sessionId),
    })
    if (queueRecovery.verdicts.length > 0) {
      const queueService = createQueueService(teamStorage.db)
      const reconciled = queueService.execute({ type: 'queue.reconcile', verdicts: queueRecovery.verdicts }) as { reconciled: number }
      info('Startup', `Queue boot recovery | unresolved=${queueRecovery.verdicts.length} | reconciled=${reconciled.reconciled} | unreconcilable=${queueRecovery.unreconcilable}`)
    }
  } catch (err) {
    // 恢复失败不阻断启动：条目按原状态留在库里，下次启动再对账。
    warn('Startup', `Queue boot recovery failed | ${err instanceof Error ? err.message : String(err)}`)
  }

  info('Startup', `Boot recovery done | elapsed=${Date.now() - startTime}ms`)

  // Main window（启动画面已在 whenReady 开头创建）
  const { createMenu } = await import('./windows/menu')
  createWindow(terminalManager, createMenu)
  info('Startup', `Window created | elapsed=${Date.now() - startTime}ms`)

  // 引擎孤儿清场：放在建窗之后、不 await —— 查询进程创建时刻要起一次 PowerShell
  // （1~2s），压在开窗路径上就是可见的启动延迟。安全性由两点保证：候选名单取自
  // 加载时读到的旧台账，且真正 kill 之前会再确认该 pid 没有被本实例登记过。
  void sweepStaleEngineProcesses()
    .then(swept => {
      if (swept.swept > 0 || swept.skipped > 0) {
        info('Startup', `Stale engine processes handled | killed=${swept.swept} | skipped=${swept.skipped}`)
      }
    })
    .catch(err => warn('Startup', `Stale engine process sweep failed | ${String(err)}`))

  registerAgentWindowIPC()
  info('Startup', 'Agent window IPC registered')

  // ── Register domain IPC handlers ──────────────────────────────
  registerGitIPCHandlers()
  info('Startup', 'Git IPC handlers registered')

  registerMemoryIPCHandlers()
  info('Startup', 'Memory IPC handlers registered')

  registerSkillsIPCHandlers()
  info('Startup', 'Skills IPC handlers registered')

  registerLocalLibraryIPCHandlers()
  info('Startup', 'Local Library IPC handlers registered')

  registerSkillManagerV2IPCHandlers()
  info('Startup', 'Skill Manager V2 IPC handlers registered')

  registerAgentsIPCHandlers()
  info('Startup', 'Agents IPC handlers registered')

  registerPluginsIPCHandlers()
  info('Startup', 'Plugins IPC handlers registered')

  registerArtifactsIPCHandlers()
  info('Startup', 'Artifacts IPC handlers registered')

  registerCronIPCHandlers()
  info('Startup', 'Cron IPC handlers registered')

  registerTodoIPCHandlers()
  info('Startup', 'Todo IPC handlers registered')

  // 内嵌浏览器（#171）：WebContentsView 宿主 + browser:* IPC。MCP 工具面在
  // startBrowserMcpServer 里，spawn 时经 getBrowserMcpEntry 注入两个引擎。
  startBrowserHost(app.getPath('userData'))
  registerBrowserIPCHandlers()
  info('Startup', 'Browser host and IPC registered')

  // 生图工具面：起不来只是这一轮没有生图工具，对话照常。授权模式取用户自己选的那个，
  // 由这里注入而不是让生图模块去 import 网关 —— 那会和引擎的注入点连成环。
  void startImageGenMcpServer({
    permissionMode: sessionId => (sessionId ? engineGateway.getSessionStatus(sessionId)?.permissionMode : undefined),
  }).catch(() => {})

  // 内嵌浏览器 MCP（#171）：host 未起时 spawn 侧拿不到条目，本轮会话不带浏览器工具。
  // stateDir 与 browserIpc 的宿主共用 userData。
  void startBrowserMcpServer({
    stateDir: () => app.getPath('userData'),
    hostAvailable: () => true,
    createHost: () => {
      const { createDefaultHostRuntime } = require('./browser/browserIpc') as typeof import('./browser/browserIpc')
      return createDefaultHostRuntime()
    },
  }).catch(() => {})

  registerOfficeCliIPCHandlers()
  info('Startup', 'OfficeCLI IPC handlers registered')

  // 预热引擎 spawn 前的机器探测（注册表 PATH / Python 位置 / Git Bash）。这些探测
  // 原本每次 spawn 都同步跑在主进程事件循环上；启动时跑一次填好缓存，首条消息就
  // 不必为它们付延迟。fire-and-forget：探测失败会话照常起，只是退回原来越过缓存的成本。
  void getSpawnEnvironment().catch(() => {})

  registerCuaDriverIPCHandlers()
  info('Startup', 'CuaDriver IPC handlers registered')

  registerBrowserUseIPCHandlers()
  info('Startup', 'BrowserUse IPC handlers registered')

  registerClaudeCodeIPC()
  info('Startup', 'Claude Code IPC handlers registered')

  // #166 上下文用量唯一测量者：订阅所有引擎路由事件，按会话广播用量与压缩状态。
  registerContextUsageIPC()
  startContextUsageService({ getWindow: () => getMainWindow() })
  info('Startup', 'Context usage service started')

  scheduleCliUpdateCheck()

  registerH5AccessIPCHandlers()
  info('Startup', 'H5 Access IPC handlers registered')

  registerImIPCHandlers()
  info('Startup', 'IM Integration IPC handlers registered')

  registerRtkIPCHandlers()
  info('Startup', 'RTK IPC handlers registered')

  registerVoiceIPCHandlers()
  info('Startup', 'Voice Input IPC handlers registered')

  registerFactoryIPCHandlers()
  info('Startup', 'Factory IPC handlers registered')

  // T11 #81：userDataDir 启用 Super Agent 每项目持久化（迁移→锁→seq 重放→启动恢复）
  // T21：引擎接缝在这里注入 —— Worker 由 Executor 真拉起、Router 会话归主进程。
  superAgentService = createBroadcastingSuperAgentService({
    userDataDir: app.getPath('userData'),
    bridge: defaultSuperAgentEngineBridge,
    // 并行上限可配置：每次求值都读最新 gui-settings.json，设置改动即时生效
    parallelMaxWorkersCap: () =>
      normalizeSuperAgentMaxWorkers(readGuiSettingsSync()?.superAgentMaxWorkers),
    // 队友名册提供者：从团队 SQLite 读取活跃队友列表，注入到 Router 每轮人消息尾部。
    // Router 据此知道"有哪些助手可用"，避免"Router 不清楚已有助手"的问题。
    teammateProvider: teamStorage
      ? () => {
          try {
            const { listTeammateRows } = require('./team/teammates') as typeof import('./team/teammates')
            const teammates = listTeammateRows(teamStorage!.db.connection, undefined)
            return teammates.map((tm): SuperAgentTeammateRosterEntry => ({
              id: tm.id,
              name: tm.name,
              title: tm.title,
              instructionsPreview: truncateTeammateInstructions(tm.instructions),
            }))
          } catch {
            return []
          }
        }
      : undefined,
  })
  registerSuperAgentIPCHandlers(superAgentService)
  info('Startup', 'Super Agent IPC handlers registered')

  // PA-03：团队域命令的唯一入口。库已由 PA-01/02 打开并完成导入，
  // 这里只装配门面与 IPC；后续队友/频道/工作流命令都挂到同一门面。
  if (teamStorage) {
    const teamDb = teamStorage.db
    // #163 事件触发分发器：service 的运行收口回调与频道消息回调都指向它。
    // 先声明后赋值：回调只可能在命令执行时触发，那时 dispatcher 已经就位。
    let workflowTriggerDispatcher: ReturnType<typeof createWorkflowTriggerDispatcher> | null = null
    const dispatchWorkflowEvent = (event: {
      source: 'channel_mention' | 'run_completion'
      idempotencyKey: string
      workflowId: string
      channel?: string
      sourceRunId?: string
      actor: string
      text: string
      at: string
    }): void => {
      if (!workflowTriggerDispatcher) return
      void workflowTriggerDispatcher.dispatch(event).catch((err) => {
        warn('Workflow', `Trigger dispatch failed | ${err instanceof Error ? err.message : String(err)}`)
      })
    }
    // #167 助手记忆：会话启动注入与后台 review 都挂在团队库上。
    bindAgentMemoryDatabase(teamDb.connection)
    const memoryReviewCompleter = createAgentMemoryReviewCompleter()
    const memoryReview = memoryReviewCompleter
      ? createAgentMemoryReviewService({
          db: teamDb,
          cursorPath: agentMemoryReviewCursorPath(resolve(app.getPath('userData'), 'team')),
          complete: memoryReviewCompleter,
          onReviewReady: broadcastMemoryReview,
          logger: {
            info: (...args: unknown[]) => info('MemoryReview', args.map(String).join(' ')),
            warn: (...args: unknown[]) => warn('MemoryReview', args.map(String).join(' ')),
            debug: (...args: unknown[]) => debug('MemoryReview', args.map(String).join(' ')),
          },
        })
      : null
    // #169 webhook secret：safeStorage 加密后落库，明文只在创建/轮换时回一次。
    const webhookCipher = createSafeStorageWebhookCipher()
    const workflowGithubTokenPath = resolve(app.getPath('userData'), 'workflow-github-token')
    const workflowGithub = new WorkflowGithubConnector({
      readToken: () => {
        if (!existsSync(workflowGithubTokenPath) || !safeStorage.isEncryptionAvailable()) return null
        try {
          return safeStorage.decryptString(readFileSync(workflowGithubTokenPath))
        } catch {
          return null
        }
      },
      writeToken: (token) => {
        if (!safeStorage.isEncryptionAvailable()) throw new Error('Secure storage is unavailable')
        writeFileSync(workflowGithubTokenPath, safeStorage.encryptString(token))
      },
      clearToken: () => {
        if (existsSync(workflowGithubTokenPath)) unlinkSync(workflowGithubTokenPath)
      },
      openExternal: (url) => { void shell.openExternal(url) },
    })
    const teamService = createTeamService({
      db: teamDb,
      workflowGithub,
      // #172 迁移/模板：技能正文从项目与全局技能目录读，MCP 定义读写 userData 文件。
      transfer: (() => {
        const mcp = createMcpServersFileSource(app.getPath('userData'))
        return createTeammateTransferService({
          db: teamDb,
          loadMcpServers: mcp.load,
          saveMcpServer: mcp.save,
          readSkillContent: createGlobalSkillContentSource(app.getPath('home')),
          writeSkillContent: createGlobalSkillContentWriter(app.getPath('home')),
          appVersion: app.getVersion(),
        })
      })(),
      // #169 webhook 路由地址：监听端口起来后才有值，命令读取时再取。
      webhookBaseUrl: () => webhookBaseUrl,
      webhookSecretCipher: webhookCipher,
      // #160 自动回流：门面写入成功后的投递事件经同一条广播通道推给收件人 DM。
      onMailboxDelivered: (result, teamId) => {
        broadcastTeamDelivery(deliveryEventFor(teamDb, result, teamId))
      },
      // #164 频道编排：任务投递到各成员独立的执行会话；审批原地挂住。
      channelExecutor: createChannelTaskRunner({
        loadConfig: loadEngineSessionConfig,
        resolveModelAlias: resolveEngineModelAlias,
        startSession: (sessionId, engineConfig) => engineGateway.startSession(sessionId, engineConfig),
        sendMessage: (sessionId, content) => engineGateway.sendMessage(sessionId, content),
        stop: (sessionId) => engineGateway.stop(sessionId),
        respondPermission: (sessionId, requestId, decision, input) =>
          engineGateway.respondPermission(
            sessionId,
            requestId,
            decision === 'allow'
              ? { behavior: 'allow', updatedInput: input }
              : { behavior: 'deny', message: 'denied in channel' },
          ),
        onRouteEvent: (listener) => EngineFactory.onRouteEvent(listener),
        loadTeammate: (teammateId) => {
          const teammate = listTeammateRows(teamDb.connection).find((row) => row.id === teammateId)
          if (!teammate) return null
          return {
            id: teammate.id,
            name: teammate.name,
            instructions: teammate.instructions,
            model: teammate.model,
            reasoningEffort: teammate.reasoningEffort,
            permissionProfile: teammate.permissionProfile,
            directoryBindings: teammate.directoryBindings,
          }
        },
        loadChannel: (channelId) => {
          const channel = getChannelSummary(teamDb.connection, channelId)
          if (!channel) return null
          return {
            id: channel.id,
            name: channel.name,
            purpose: channel.purpose ?? '',
            instructions: channel.instructions ?? '',
            directories: channel.directories,
            coordinatorId: channel.coordinatorId ?? null,
          }
        },
        fallbackCwd: () => app.getPath('home'),
      }),
      onChannelTaskChanged: (task) => {
        broadcastChannelTask({ channelId: task.channelId, task })
      },
      onChannelApprovalChanged: (approval) => {
        broadcastChannelApproval({ channelId: approval.channelId, approval })
      },
      // #167 后台 review：只观察规范 DM 的 assistant 回合，卡片确认前不写库。
      onDmMessagesAppended: infoPayload => memoryReview?.noteMessagesAppended(infoPayload),
      memoryReview,
      // #168 本地脚本开关：门面只写开关行，服务器起来 / 停下在这里收口。
      onAutomationSettingsChanged: () => {
        void automationService?.reload().catch((err) => {
          warn('Automation', `Reload failed | ${err instanceof Error ? err.message : String(err)}`)
        })
      },
      // #163 队友步骤真的跑一次引擎回合：人格/模型/目录来自队友档案。
      stepRunner: createWorkflowStepRunner({
        loadConfig: loadEngineSessionConfig,
        resolveModelAlias: resolveEngineModelAlias,
        startSession: (sessionId, engineConfig) => engineGateway.startSession(sessionId, engineConfig),
        sendMessage: (sessionId, content) => engineGateway.sendMessage(sessionId, content),
        stop: (sessionId) => engineGateway.stop(sessionId),
        onRouteEvent: (listener) => EngineFactory.onRouteEvent(listener),
        loadTeammate: (teammateId) => {
          const teammate = listTeammateRows(teamDb.connection).find((row) => row.id === teammateId)
          if (!teammate) return null
          return {
            id: teammate.id,
            name: teammate.name,
            instructions: teammate.instructions,
            model: teammate.model,
            reasoningEffort: teammate.reasoningEffort,
            permissionProfile: teammate.permissionProfile,
            directoryBindings: teammate.directoryBindings,
          }
        },
        fallbackCwd: () => app.getPath('home'),
        // 完整产出落盘，摘要之外给后续步骤一个可按需读取的只读引用。
        writeArtifact: ({ runId, stepPosition, content }) => {
          const dir = resolve(app.getPath('userData'), 'workflow-runs')
          mkdirSync(dir, { recursive: true })
          const file = resolve(dir, `${runId}-${stepPosition}.md`)
          writeFileSync(file, content, 'utf8')
          return file
        },
      }),
      graphNodeRunner: createWorkflowGraphNodeRunner({
        loadConfig: loadEngineSessionConfig,
        resolveModelAlias: resolveEngineModelAlias,
        startSession: (sessionId, engineConfig) => engineGateway.startSession(sessionId, engineConfig),
        sendMessage: (sessionId, content) => engineGateway.sendMessage(sessionId, content),
        stop: (sessionId) => engineGateway.stop(sessionId),
        onRouteEvent: (listener) => EngineFactory.onRouteEvent(listener),
        loadTeammate: (teammateId) => {
          const teammate = listTeammateRows(teamDb.connection).find((row) => row.id === teammateId)
          if (!teammate) return null
          return {
            id: teammate.id,
            name: teammate.name,
            instructions: teammate.instructions,
            model: teammate.model,
            reasoningEffort: teammate.reasoningEffort,
            permissionProfile: teammate.permissionProfile,
            directoryBindings: teammate.directoryBindings,
          }
        },
        fallbackCwd: () => app.getPath('home'),
        writeArtifact: ({ runId, stepPosition, content }) => {
          const dir = resolve(app.getPath('userData'), 'workflow-runs')
          mkdirSync(dir, { recursive: true })
          const file = resolve(dir, `${runId}-${stepPosition}.md`)
          writeFileSync(file, content, 'utf8')
          return file
        },
      }),
      outputRunner: async ({ runId, node, graph, workflowInput, previousSummary, previousRef }) => {
        if (node.fields.target === 'file') {
          const content = String(node.fields.message ?? '').trim() || previousSummary || previousRef || ''
          if (!content) return { status: 'failed', failReason: 'Output file is empty' }
          const configuredPath = String(node.fields.path ?? '').trim()
          const outputRoot = resolve(app.getPath('userData'), 'workflow-runs')
          const outputPath = resolve(outputRoot, configuredPath || `${runId}-${node.id}.md`)
          const pathFromRoot = relative(outputRoot, outputPath)
          if (isAbsolute(pathFromRoot) || pathFromRoot === '..' || pathFromRoot.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) {
            return { status: 'failed', failReason: 'Output file path must stay inside the workflow output folder' }
          }
          mkdirSync(dirname(outputPath), { recursive: true })
          writeFileSync(outputPath, content, 'utf8')
          return { status: 'completed', outputSummary: outputPath, outputRef: outputPath }
        }
        if (node.fields.target === 'github') {
          const trigger = graph.nodes.find((item) => item.kind === 'trigger' && item.fields.trigger === 'github')
          const repository = node.fields.repository === 'trigger' ? trigger?.fields.repository : node.fields.repository
          if (typeof repository !== 'string' || !repository) {
            return { status: 'failed', failReason: 'Choose a GitHub repository on the trigger node' }
          }
          let issueNumber: number | null = null
          if (workflowInput) {
            try {
              const event = JSON.parse(workflowInput) as { payload?: Record<string, unknown>; item?: Record<string, unknown> }
              const payload = event.payload ?? event as unknown as Record<string, unknown>
              const issue = payload.issue as { number?: unknown } | undefined
              const pullRequest = payload.pull_request as { number?: unknown } | undefined
              const number = issue?.number ?? pullRequest?.number ?? event.item?.number
              if (typeof number === 'number') issueNumber = number
            } catch {
              // Manually supplied input may not be a serialized GitHub event.
            }
          }
          const template = String(node.fields.message ?? '').trim()
          const output = previousSummary ?? previousRef ?? ''
          const body = template
            ? template.replace(/\{\{output\}\}/g, output).replace(/\{\{summary\}\}/g, output)
              + (output && !/\{\{(?:output|summary)\}\}/.test(template) ? `\n\n${output}` : '')
            : output
          try {
            const summary = await workflowGithub.sendOutput({
              repository,
              action: String(node.fields.action ?? 'comment'),
              issueNumber,
              title: String(node.fields.title ?? ''),
              labels: String(node.fields.labels ?? '').split(/\r?\n/).map((label) => label.trim()).filter(Boolean),
              body,
            })
            return { status: 'completed', outputSummary: summary }
          } catch (error) {
            return { status: 'failed', failReason: error instanceof Error ? error.message : String(error) }
          }
        }
        if (node.fields.target !== 'notify') {
          return { status: 'failed', failReason: `Output target is not supported: ${String(node.fields.target ?? '')}` }
        }
        const template = String(node.fields.message ?? '').trim()
        const output = previousSummary ?? previousRef ?? ''
        const hasOutputToken = /\{\{(?:output|summary)\}\}/.test(template)
        const message = template
          ? template.replace(/\{\{output\}\}/g, output).replace(/\{\{summary\}\}/g, output)
            + (output && !hasOutputToken ? `\n\n${output}` : '')
          : output
        if (!message) return { status: 'failed', failReason: 'Output message is empty' }
        showNotificationPopup({
          title: String(node.fields.title ?? 'Workflow'),
          message,
        })
        return { status: 'completed', outputSummary: message.slice(0, 500) }
      },
      // #163 run_completion：某条 Run 完成时触发订阅了该事件的其他工作流。
      // 自身完成不触发自身（自激防护）；跨工作流链路由 dispatcher 的深度上限截断。
      onWorkflowRunSettled: (run) => {
        if (run.state !== 'completed') return
        const rows = listEnabledTriggerRowsBySource(teamDb.connection, 'run_completion')
        for (const row of rows) {
          if (row.workflow_id === run.workflowId) continue
          dispatchWorkflowEvent({
            source: 'run_completion',
            idempotencyKey: `run_completion:${run.id}:${row.workflow_id}`,
            workflowId: row.workflow_id,
            sourceRunId: run.id,
            actor: 'system',
            text: `workflow run completed: ${run.id}`,
            at: new Date().toISOString(),
          })
        }
      },
      // #163 channel_mention：频道消息里出现 @ 提及即视为提及事件，
      // 由 dispatcher 按 trigger 的频道名精确匹配决定是否触发。
      onChannelMessageSent: (message) => {
        if (!/(?:^|\s)@(?!\s)/.test(message.body)) return
        const rows = listEnabledTriggerRowsBySource(teamDb.connection, 'channel_mention')
        for (const row of rows) {
          dispatchWorkflowEvent({
            source: 'channel_mention',
            idempotencyKey: `channel_mention:${message.messageId}:${row.workflow_id}`,
            workflowId: row.workflow_id,
            channel: message.channelName,
            actor: message.authorId,
            text: message.body,
            at: new Date().toISOString(),
          })
        }
      },
    })
    workflowTriggerDispatcher = createWorkflowTriggerDispatcher({
      db: teamDb.connection,
      service: teamService,
      now: () => new Date(),
      newRunId: () => randomUUID(),
    })
    // #163 定时触发：cron 最小精度是分钟，20s 采样足够准且不空转。
    const workflowScheduler = createWorkflowScheduler({
      db: teamDb.connection,
      service: teamService,
      now: () => new Date(),
      newRunId: () => randomUUID(),
    })
    workflowSchedulerTimer = setInterval(() => {
      void workflowScheduler.tick(new Date()).catch((err) => {
        warn('Workflow', `Scheduler tick failed | ${err instanceof Error ? err.message : String(err)}`)
      })
    }, 20_000)
    workflowSchedulerTimer.unref?.()
    info('Startup', 'Workflow scheduler started')
    registerTeamIPCHandlers(teamService)
    // #172 迁移/模板：导出目标与导入来源都在主进程选（渲染层不落盘不读盘）。
    registerTransferDialogHandlers()
    // #169 webhook 入口：常驻 loopback 服务器，端口优先复用上次的（URL 稳定），
    // 被占用时退回随机端口。路由存在性 / 签名 / 去重都在事件服务里判。
    const webhookEventsDir = resolve(app.getPath('userData'), 'webhook-events')
    const webhookEndpointPath = resolve(app.getPath('userData'), 'team', 'webhook-endpoint.json')
    const webhookEvents = createWebhookEventService({
      db: teamDb.connection,
      service: teamService,
      eventsDir: webhookEventsDir,
      unseal: (blob) => webhookCipher.unseal(blob),
      now: () => new Date(),
      newRunId: () => randomUUID(),
    })
    void (async () => {
      let persistedPort = 0
      try {
        const raw = JSON.parse(readFileSync(webhookEndpointPath, 'utf8')) as { port?: unknown }
        if (typeof raw.port === 'number' && Number.isInteger(raw.port) && raw.port > 0) {
          persistedPort = raw.port
        }
      } catch {
        // 没有端口记录：首次启动用随机端口。
      }
      const handleEvent = (input: WebhookEventInput) => webhookEvents.handleEvent(input)
      let server = createWebhookServer({ handleEvent, port: persistedPort })
      let started: { url: string; port: number }
      try {
        started = await server.start()
      } catch {
        server = createWebhookServer({ handleEvent, port: 0 })
        started = await server.start()
      }
      webhookServerInstance = server
      webhookBaseUrl = started.url
      try {
        writeFileSync(webhookEndpointPath, JSON.stringify({ port: started.port }, null, 2), 'utf8')
      } catch {
        // 端口记录写不进去只影响下次重启的 URL 稳定性，不阻断监听。
      }
      const removedFiles = cleanupWebhookEventFiles(webhookEventsDir, Date.now())
      const prunedReceipts = pruneWebhookReceipts(
        teamDb.connection,
        new Date(Date.now() - WEBHOOK_RECEIPT_RETENTION_MS).toISOString(),
      )
      if (removedFiles > 0) info('Webhook', `Cleaned up ${removedFiles} expired event files`)
      if (prunedReceipts > 0) info('Webhook', `Pruned ${prunedReceipts} expired delivery receipts`)
      info('Webhook', `Listening at ${started.url}`)
    })().catch((err) => {
      warn('Webhook', `Startup failed | ${err instanceof Error ? err.message : String(err)}`)
    })
    // #168 本地脚本 API：loopback HTTP 只是团队域的一个入口，写路径仍走
    // 同一条引擎派发与 SQLite 队列（脚本不是 owner，审批边界由 runner 守）。
    const automationRunner = createAutomationRunner({
      db: teamDb.connection,
      loadConfig: loadEngineSessionConfig,
      resolveModelAlias: resolveEngineModelAlias,
      startSession: (sessionId, engineConfig) => engineGateway.startSession(sessionId, engineConfig),
      sendMessage: (sessionId, content) => engineGateway.sendMessage(sessionId, content),
      stop: (sessionId) => engineGateway.stop(sessionId),
      respondPermission: (sessionId, requestId, decision) =>
        engineGateway.respondPermission(sessionId, requestId, decision),
      submitToolAnswer: (sessionId, toolCallId, answers) =>
        engineGateway.submitToolAnswer(sessionId, toolCallId, answers),
      onRouteEvent: (listener) => EngineFactory.onRouteEvent(listener),
      loadTeammate: (teammateId): AutomationTeammate | null => {
        const teammate = listTeammateRows(teamDb.connection).find((row) => row.id === teammateId)
        if (!teammate) return null
        return {
          id: teammate.id,
          teamId: teammate.teamId,
          name: teammate.name,
          instructions: teammate.instructions,
          provider: teammate.provider,
          model: teammate.model,
          reasoningEffort: teammate.reasoningEffort,
          permissionProfile: teammate.permissionProfile,
          directoryBindings: teammate.directoryBindings,
        }
      },
      fallbackCwd: () => app.getPath('home'),
      logger: {
        warn: (message) => warn('Automation', message),
      },
      // routine 等价物是「工作流 Run」：payload 随快照落库，崩溃恢复后重发同一段输入。
      startWorkflowRun: async (workflowId, payload) => {
        const run = (await teamService.executeAsync({
          type: 'team.workflow.run',
          workflowId,
          ...(payload === null ? {} : { payload }),
        })) as WorkflowRunSummary
        return { runId: run.id }
      },
      readRunState: (runId) => {
        try {
          const detail = teamService.execute({
            type: 'team.workflow.run.detail',
            runId,
          }) as WorkflowRunSummary
          return detail.state
        } catch {
          return null
        }
      },
    })
    automationService = createAutomationService({
      db: teamDb.connection,
      userDataDir: app.getPath('userData'),
      runner: automationRunner,
      loadTeammates: () => teamService.state().teammates,
      updateTeammate: ({ teammateId, teamId, patch }) => {
        teamService.execute({ type: 'team.teammate.update', teamId, teammateId, patch })
      },
      // routine 是「该队友的工作流」：至少要有一个步骤属于它，避免脚本乱点火。
      canRunRoutine: (workflowId, teammateId) => {
        try {
          const workflow = teamService.execute({
            type: 'team.workflow.detail',
            workflowId,
          }) as WorkflowSummary
          return workflow.steps.some((step) => step.teammateId === teammateId)
        } catch {
          return false
        }
      },
    })
    // 崩溃恢复：上一进程留下的 queued/running/waiting 投递没有活着的引擎会话，
    // 启动时收口为 failed('interrupted') 并清掉挂起项，避免永远停在 running。
    const recovered = recoverAutomationDeliveries(
      teamDb.connection,
      new Date().toISOString(),
    )
    if (recovered > 0) {
      warn('Automation', `Recovered ${recovered} interrupted deliveries`)
    }
    void automationService.reload().then(() => {
      const credentials = automationService?.credentials()
      if (credentials) info('Automation', `Local script API listening at ${credentials.url}`)
    }).catch((err) => {
      warn('Automation', `Startup failed | ${err instanceof Error ? err.message : String(err)}`)
    })
    // #164 启动恢复：崩溃时卡在 running/waiting 的频道任务折回队列并重新调度。
    void teamService.recoverChannelTasks().catch((err) => {
      warn('Team', `Channel task recovery failed | ${err instanceof Error ? err.message : String(err)}`)
    })
    // #161 队友状态唯一写者：主进程消费所有引擎路由此刻的 turn 事件（含 H5/IM 适配器），
    // 聚合后写 teammates.status 并广播；renderer 不再自行 patch 状态。
    const teammateStatusTracker = createTeammateStatusTracker({
      subscribe: (listener) => EngineFactory.onRouteEvent(listener),
      resolveTeammateId: (sessionId) => teamService.resolveDmTeammate(sessionId),
      applyStatus: (signal) => {
        teamService.observeTeammateStatus(signal)
      },
    })
    onEngineSessionStart((sessionId, config) => {
      // #162 恢复定位：cwd 是引擎转录目录的钥匙（启动恢复读转录对账）。
      rememberSessionCwd(sessionId, config.cwd)
      if (config.teamAgentTeammateId) {
        teammateStatusTracker.registerSession(sessionId, config.teamAgentTeammateId)
      }
    })
    onEngineSessionAbort((sessionId) => {
      teammateStatusTracker.noteAbort(sessionId)
    })
    // #160 队友工具面：loopback MCP 服务器与门面共用同一个库连接（主进程单写者）。
    // 起不来只影响队友 DM 的工具面，普通会话照常。
    void startTeamAgentMcpServer({
      db: teamDb,
      runtimeStatus: (teammateId) => {
        const sessionId = teammateDmEngineSessionId(teammateId)
        const status = engineGateway.getSessionStatus(sessionId)
        // starting（已 spawn、尚未跑完首个回合）也算 working：队友还没空闲。
        const working = status?.isRunning === true
          && (status.status === 'starting' || status.status === 'active')
        const waitingFor = working && engineGateway.getPendingPermissionRequestIds(sessionId).length > 0
          ? ['approval']
          : undefined
        return working ? { working, ...(waitingFor ? { waitingFor } : {}) } : { working: false }
      },
    }).catch(() => {})
    info('Startup', 'Team IPC handlers registered')

    // #162 消息队列持久化：deliveries 表在同一个 team.sqlite3 里（ADR 0022），
    // 单写者仍是主进程。启动恢复先于窗口创建已经跑过（上方 Queue boot recovery 段）。
    registerQueueIPCHandlers(teamDb)
    info('Startup', 'Queue IPC handlers registered')
  }

  if (registerVoiceShortcut(() => getMainWindow())) {
    info('Startup', 'Voice Input shortcut registered (Alt+V)')
  } else {
    warn('Startup', 'Voice Input shortcut unavailable (Alt+V already taken)')
  }

  // ── Core IPC (window, fs, shell, terminal, settings, trace, etc.) ──
  registerCoreIPCHandlers(terminalManager)
  info('Startup', 'Core IPC handlers registered')

  registerTraceIPCHandlers()
  info('Startup', 'Trace IPC handlers registered')

  // ── Pet system ────────────────────────────────────────────────
  ;(async () => {
    try {
      const petFileService = new PetFileService()
      await petFileService.init()
      petWindowManager = new PetWindowController({
        preloadPath: resolve(__dirname, 'petPreload.js'),
        isDev,
      })

      registerPetIpcHandlers({
        petFileService,
        petWindowManager,
        getMainWindow: () => getMainWindow(),
        getLocale: (): 'zh-CN' | 'en-US' => {
          try {
            const settingsPath = resolve(app.getPath('home'), '.claude', 'gui-settings.json')
            if (!existsSync(settingsPath)) return 'zh-CN'
            const raw = readFileSync(settingsPath, 'utf-8')
            if (!raw.trim()) return 'zh-CN'
            const settings = JSON.parse(raw)
            return settings?.language === 'en-US' ? 'en-US' : 'zh-CN'
          } catch {
            return 'zh-CN'
          }
        }
      })
      info('Startup', 'Pet IPC handlers registered')
    } catch (err) {
      error('Startup', 'Failed to initialize pet module', err)
    }
  })()

  // ── Auto-start H5 server ──────────────────────────────────────
  ;(async () => {
    try {
      const h5Settings = getH5AuthService().getSettings()
      if (h5Settings.enabled && h5Settings.token) {
        if (!getH5Server()) {
          const { H5Server } = await import('./h5/h5Server')
          setH5Server(new H5Server(getH5AuthService()))
        }
        await getH5Server()!.start(h5Settings.fixedPort ?? undefined)
        const st = getH5Server()!.getStatus()
        info('H5Access', `H5 server auto-started on app launch | port=${st.port} | ip=${st.ip} | url=${st.publicUrl}`)
      }
    } catch (err) {
      error('H5Access', 'Failed to auto-start H5 server on app launch:', err)
    }
  })()

  // ── Design IPC ────────────────────────────────────────────────
  const designResourcesPath = app.isPackaged
    ? process.resourcesPath
    : resolve(__dirname, '..', 'resources')
  registerDesignIPCHandlers(getMainWindow()!, designResourcesPath, app.getPath('userData'))
  info('Startup', 'Design IPC handlers registered')

  // ── Notifications ─────────────────────────────────────────────
  registerNotificationIPCHandlers(() => getMainWindow())

  // ── Mobile server ─────────────────────────────────────────────
  registerMobileIPCHandlers()

  // ── Engine source change handler ──────────────────────────────
  ipcMain.handle(CLAUDE_CODE_CHANNELS.notifyEngineSourceChanged, async (_, source: string) => {
    info('EngineSource', `Engine source changed to: ${source}`)
    if (source === 'installed') {
      // 切回安装版时重新核对一次：CLI 可能在用内置引擎期间被外部升级。
      invalidateCliUpdateState()
      scheduleCliUpdateCheck(0, false)
    }
    const guiSettings = await loadGuiSettings()
    const authMethod = guiSettings?.authMethod
    if (authMethod && !['anthropic_compatible', 'claudeai', 'console'].includes(authMethod)) {
      const proxyConfig = buildProxyConfigFromSettings(guiSettings)
      if (proxyConfig) {
        try {
          await proxyManager.ensureRunning(proxyConfig)
          info('EngineSource', 'Proxy ensured running after engine source change')
        } catch (err) {
          warn('EngineSource', 'Failed to ensure proxy running after engine source change:', err)
        }
      }
    } else {
      if (proxyManager.isRunning()) {
        try {
          await proxyManager.stop()
          info('EngineSource', 'Proxy stopped (Anthropic provider does not need proxy)')
        } catch (err) {
          warn('EngineSource', 'Failed to stop proxy after engine source change:', err)
        }
      }
    }
  })

  // ── Prompt Optimizer ──────────────────────────────────────────
  registerPromptOptimizerIPC()
  info('Startup', 'Prompt Optimizer IPC handlers registered')

  // ── Preview Server ────────────────────────────────────────────
  registerPreviewServerIPCHandlers()
  info('Startup', 'Preview Server IPC handlers registered')

  // 设计预览 iframe 走专用源；主窗口不是默认 session，必须按 partition 注册
  registerPreviewProtocol({
    grants: previewGrants,
    hosts: [session.fromPartition(MAIN_WINDOW_PARTITION).protocol],
  })

  // ── GenUI 卡片沙箱承载 ────────────────────────────────────────
  // 与预览协议同口径：卡片 iframe 在主窗口的持久化 session 里，不能只挂默认 session
  registerGenuiSandboxProtocol({
    resourceRoot: genuiSandboxRoot,
    hosts: [session.fromPartition(MAIN_WINDOW_PARTITION).protocol],
  })
  info('Startup', 'GenUI sandbox protocol registered')

  if (shouldStartDesktopSandboxHost({ isPackaged: app.isPackaged, nodeEnv: process.env.NODE_ENV })) {
    // 开发环境换主机名与端口服务同一份产物，确保跨 site 拿到 OOPIF 进程隔离。
    // 端口被占（第二个实例等）只让卡片退化成错误占位，不拖垮应用启动。
    // 打包态永远进不来这条分支：那份沙箱由 spacecode-genui:// 协议提供，不多开本机端口。
    try {
      genuiSandboxDevServer = await startSandboxStaticServer({
        resourceRoot: genuiSandboxRoot,
        // URL 里用 localhost 这个主机名（换主机名才换 site），绑回环即可
        bindHost: '127.0.0.1',
        port: GENUI_SANDBOX_DEV_PORT,
        label: 'dev',
      })
      info('Startup', `GenUI sandbox dev host ready on localhost:${genuiSandboxDevServer.port}`)
    } catch (err) {
      warn('Startup', 'GenUI sandbox dev host unavailable; cards will show an error placeholder:', err)
    }
  }

  // ── Auto Updater ──────────────────────────────────────────────
  registerAutoUpdaterIPC()
  if (!isDev) {
    const ghToken = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || null
    initAutoUpdater(getMainWindow()!, ghToken)
    info('Startup', 'Auto updater initialized')
  } else {
    info('Startup', 'Auto updater skipped (dev mode)')
  }

  // ── Tray ──────────────────────────────────────────────────────
  createTray()
  info('Startup', `System tray created | total elapsed=${Date.now() - startTime}ms`)

  // officecli 的首次同步是 33MB 拷贝（打包态从 AppImage 的 squashfs 读、写进家目录），
  // 绝不能落在 createWindow → createTray 这段没有 await 的同步区间里 —— 那段时间
  // 主进程不投递事件，ready-to-show 会跟着一起被拖住，窗口只剩背景色。
  // 等首帧之后再做；会话 spawn 路径自己还会兜一次（sessionProcess.buildEnv）。
  getMainWindow()?.once('ready-to-show', () => { void ensureOfficeCliInstalled() })

  // ── Global DevTools shortcut (production) ─────────────────────
  if (!isDev) {
    try {
      globalShortcut.register('CommandOrControl+Shift+I', () => {
        const win = getMainWindow()
        if (!win || win.isDestroyed()) return
        if (win.webContents.isDevToolsOpened()) {
          win.webContents.closeDevTools()
          info('Debug', 'DevTools closed via shortcut')
        } else {
          win.webContents.openDevTools()
          info('Debug', 'DevTools opened via Ctrl+Shift+I shortcut')
        }
      })
      debug('Debug', 'Global shortcut Ctrl+Shift+I registered for DevTools toggle')
    } catch (err) {
      warn('Debug', 'Failed to register DevTools shortcut', err)
    }
  }

  // ── macOS activate ────────────────────────────────────────────
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      import('./windows/menu').then(({ createMenu }) => {
        createWindow(terminalManager, createMenu)
      })
    } else {
      getMainWindow()?.show()
    }
  })

  // ── Auto-start proxy for non-Anthropic providers ──────────────
  ;(async () => {
    const guiSettings = await loadGuiSettings()
    if (guiSettings && !['anthropic_compatible', 'claudeai', 'console'].includes(guiSettings.authMethod)) {
      const proxyConfig = buildProxyConfigFromSettings(guiSettings)
      if (proxyConfig) {
        try {
          await proxyManager.start(proxyConfig)
          info('Startup', 'Auto-started proxy for non-Anthropic provider')
        } catch (err) {
          warn('Startup', 'Auto-start proxy failed:', err)
        }
      }
    }
  })()

  // ── Auto-restore RTK hook ─────────────────────────────────────
  ;(async () => {
    const guiSettings = await loadGuiSettings()
    if (guiSettings?.rtkEnabled) {
      try {
        await rtkManager.ensureBinary()
        await rtkManager.install()
        info('Startup', 'RTK hook auto-restored')
      } catch (err) {
        error('Startup', 'Failed to restore RTK on startup', { error: String(err) })
      }
    }
  })()
})

// Settings/profiles IPC handlers — registered at top-level so they
// are available even before app.whenReady() resolves (matches the
// original main.ts layout where these were top-level calls).
registerSettingsIPCHandlers()

// ============================================================
// App Quit Handlers
// ============================================================
app.on('window-all-closed', () => {
  info('App', 'All windows closed')
  closeSplashScreen()
  if (petWindowManager) {
    petWindowManager.destroy()
  }
  destroyTray()
  app.quit()
})

/**
 * 单步清理：任何一步抛错都只记日志并继续。
 * 旧写法是一条直线，第一个异常（一次 write EIO 就够了）就把后面的清理全跳过，
 * 子进程与服务器留在后台 —— 用户看到的正是「点了退出，图标还在转」。
 */
async function runQuitStep(name: string, step: () => unknown): Promise<void> {
  debug('App', `Quit step: ${name}`)
  try {
    await step()
  } catch (err) {
    warn('App', `Quit step failed | ${name}`, err)
  }
}

app.on('before-quit', async () => {
  markQuitting()
  info('App', 'App quitting')
  // 托盘销毁必须同步排在任何 await 之前：Electron 不会等待 async before-quit
  // 处理器，排在下面的长清理链里时，前面的异步步骤（trace sidecar flush、
  // Super Agent shutdown 等）一旦让进程先退出，destroyTray 就永远轮不到执行，
  // Windows 通知区域会留下僵尸图标（Shell_NotifyIcon 的删除消息没发出去）。
  try {
    destroyTray()
  } catch (err) {
    warn('App', 'Quit step failed | destroyTray', err)
  }
  await runQuitStep('flushTraceSidecars', flushTraceSidecars)
  // T11 #81：Super Agent 显式 shutdown —— 停止接受命令 → 有界等待在途
  // Effect（服务内部默认 10s）→ 关 Store 释放项目锁；超时部分下次启动经恢复顺序收尾
  await runQuitStep('superAgentShutdown', async () => {
    if (!superAgentService) return
    await superAgentService.shutdownAll()
    superAgentService = null
  })
  await runQuitStep('teamStorageClose', async () => {
    // #168 先停 loopback 服务并删凭据，再关库：服务器回调不应打到已关闭的连接。
    if (automationService) {
      await automationService.shutdown()
      automationService = null
    }
    // #169 webhook 入口同样先停，避免请求落到已关闭的 SQLite 连接。
    if (webhookServerInstance) {
      await webhookServerInstance.stop()
      webhookServerInstance = null
      webhookBaseUrl = null
    }
    if (workflowSchedulerTimer) {
      clearInterval(workflowSchedulerTimer)
      workflowSchedulerTimer = null
    }
    if (!teamStorage) return
    teamStorage.close()
    teamStorage = null
  })
  await runQuitStep('hideDockIcon', hideDockIcon)
  await runQuitStep('installUpdateOnQuit', installUpdateOnQuit)
  await runQuitStep('cleanupPreviewServer', cleanupPreviewServer)
  await runQuitStep('stopGenuiSandboxDevServer', async () => {
    if (!genuiSandboxDevServer) return
    await genuiSandboxDevServer.stop()
    genuiSandboxDevServer = null
  })
  await runQuitStep('cleanupOfficeCli', cleanupOfficeCli)
  await runQuitStep('cleanupCuaDriverMcp', cleanupCuaDriverMcp)
  await runQuitStep('cleanupBrowserUseMcp', cleanupBrowserUseMcp)
  await runQuitStep('stopImageGenMcp', stopImageGenMcpServer)
  await runQuitStep('stopBrowserMcp', stopBrowserMcpServer)
  await runQuitStep('stopBrowserHost', stopBrowserHost)
  await runQuitStep('stopTeamAgentMcp', stopTeamAgentMcpServer)
  await runQuitStep('stopArtifactsWatch', stopArtifactsWatch)
  await runQuitStep('destroyAutoUpdater', destroyAutoUpdater)
  await runQuitStep('unregisterVoiceShortcut', () => unregisterVoiceShortcut())
  await runQuitStep('globalShortcut.unregisterAll', () => globalShortcut.unregisterAll())
  await runQuitStep('proxyManager.stop', () => proxyManager.stop())
  await runQuitStep('terminalManager.killAll', () => {
    info('App', 'Killing all terminal processes')
    terminalManager.killAll()
  })
  await runQuitStep('claudeCodePool.killAll', async () => {
    info('App', 'Killing all Claude Code sessions')
    const { getPool } = await import('./engine/claudeCodeIPC')
    getPool()?.killAll()
  })
  // 引擎进程台账：正常退出时这里已经是空的（kill/exit 都注销过），落一份空台账，
  // 下次启动就零成本跳过清场；同时结束看门狗的 stdin 让它自行退出。
  await runQuitStep('engineProcessLedger.flush', async () => {
    flushEngineProcessLedgerSync()
    disposeEngineWatchdog()
  })
  // 日志队列是异步落盘的：退出链走到这里时事件循环随时可能停，必须同步写空。
  await runQuitStep('flushLogs', async () => flushLogsSync())
  await runQuitStep('mobileServer.stop', async () => {
    const ms = getMobileServer()
    if (ms) { await ms.stop(); setMobileServer(null) }
    getMobileUnsubscribe()?.()
    setMobileUnsubscribe(null)
  })
  await runQuitStep('h5Server.stop', () => {
    const h5 = getH5Server()
    if (h5) { h5.stop(); setH5Server(null) }
  })
})
