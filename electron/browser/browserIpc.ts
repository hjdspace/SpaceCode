/**
 * 内嵌浏览器 IPC 装配层 —— 真实的 WebContentsView 创建、主窗口挂载与 IPC handler 注册。
 *
 * browserHostService 的决策逻辑（归属/闸门/冻结/持久化）在注入假件的测试里验满
 * （browserHostService.test.ts）；这里只做 electron 侧的黏合：
 *  - createTab: WebContentsView + persist:spacecode-browser 独立 session partition，
 *    不暴露 window.* 桥给页面（issue 步骤 1）；
 *  - 主窗口 contentView 挂载/卸载（tab 激活时显示，面板关掉时隐藏）；
 *  - browser:* handler 注册 + 投影广播。
 */
import { app, BrowserWindow, ipcMain, session, WebContentsView } from 'electron'
import { browserNamespace } from '@/shared/channels/browser'
import { eventChannels } from '@/shared/channelMap'
import { registerHandlers } from '@/shared/handlerRegistry'
import { createBrowserHostService, type BrowserHostService } from './browserHostService'
import { createBrowserTakeover, type BrowserTakeover } from './browserTakeover'
import { defaultBrowserStatePath } from './browserMcpServer'
import { info, warn } from '../infra/logger'

const BROWSER_PARTITION = 'persist:spacecode-browser'
const PROJECTION_CHANNEL = eventChannels(browserNamespace.events, 'browser:').onProjection

let hostService: BrowserHostService | null = null
let takeoverService: BrowserTakeover | null = null
let registered = false
/** 面板是否处于可见状态；隐藏时不允许任何 WebContentsView 挂在主窗口上。 */
let panelVisible = false
let mountedView: Electron.WebContentsView | null = null

function broadcast(channel: string, data: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, data)
  }
}

function broadcastProjection(): void {
  if (!hostService) return
  broadcast(PROJECTION_CHANNEL, hostService.projection())
}

/** 主窗口里 tab 内容的挂载区域（地址栏与 tab 条下方）。 */
function tabBounds(win: BrowserWindow): Electron.Rectangle {
  const bounds = win.getContentBounds()
  const top = 92 // tab 条 + 地址栏高度（与 BrowserPanel.vue 的头部尺寸一致）
  return { x: 0, y: top, width: bounds.width, height: Math.max(0, bounds.height - top) }
}

/** 把当前挂载的视图从主窗口摘除并隐藏；可重复调用。 */
function detachMountedView(): void {
  const view = mountedView
  mountedView = null
  if (!view) return
  try {
    view.setVisible(false)
  } catch {}
  const win = BrowserWindow.getAllWindows()[0]
  if (win && !win.isDestroyed()) {
    try {
      win.contentView.removeChildView(view)
    } catch (err) {
      warn('BrowserIpc', 'Unable to detach browser view', { error: String(err) })
    }
  }
}

function mountActiveView(win: BrowserWindow): void {
  if (!hostService || !panelVisible) {
    detachMountedView()
    return
  }
  const activeId = hostService.projection().activeTabId
  const view = activeId ? hostService.getView(activeId) : null
  if (!view) {
    detachMountedView()
    return
  }
  if (mountedView && mountedView !== view) detachMountedView()
  try {
    if (mountedView !== view) win.contentView.addChildView(view)
    view.setBounds(tabBounds(win))
    view.setVisible(true)
    mountedView = view
  } catch (err) {
    warn('BrowserIpc', 'Unable to mount browser view', { error: String(err) })
  }
}

/** 投影变化时同步挂载状态：切换/关闭/空闲卸载 tab 后，旧视图必须立刻从窗口摘除。 */
function syncMountedView(): void {
  const win = BrowserWindow.getAllWindows()[0]
  if (!win || win.isDestroyed()) {
    mountedView = null
    return
  }
  if (panelVisible) mountActiveView(win)
  else detachMountedView()
}

export function createBrowserTabFactory(): (url: string, sessionInfo: unknown) => { view: Electron.WebContentsView; contents: Electron.WebContents } {
  let configured = false
  return (url, _sessionInfo) => {
    const partition = session.fromPartition(BROWSER_PARTITION, { cache: true })
    if (!configured) {
      configured = true
      // 页面身份按 Chrome 口径留痕：去掉 Electron/ 标记，避免部分站点拒绝
      // （OpenBot browser.md 的经验：带 Electron token 的 UA 会被部分登录流程拒）。
      try {
        const ua = partition.getUserAgent().replace(/\sElectron\/[\d.]+/iu, '')
        partition.setUserAgent(ua)
      } catch {
        // UA 读取失败不阻塞
      }
      // 敏感权限（位置/通知等）一律拒绝：个人助手场景不开放
      partition.setPermissionRequestHandler((_wc, permission, callback) => {
        callback(false)
        info('BrowserIpc', `Permission refused: ${permission}`)
      })
    }
    const view = new WebContentsView({
      webPreferences: {
        partition: BROWSER_PARTITION,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInSubFrames: false,
        webviewTag: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        backgroundThrottling: false,
      },
    })
    const contents = view.webContents
    contents.setWindowOpenHandler(() => ({ action: 'deny' }))
    void contents.loadURL(url).catch(err => warn('BrowserIpc', 'Initial load failed', { url, error: String(err) }))
    return { view, contents }
  }
}

export function startBrowserHost(stateDir: string): void {
  if (hostService) return
  hostService = createBrowserHostService({
    statePath: defaultBrowserStatePath(stateDir),
    mainWindow: () => BrowserWindow.getAllWindows()[0] ?? null,
    createTab: createBrowserTabFactory(),
    detachView: view => {
      if (mountedView === view) detachMountedView()
    },
  })
  takeoverService = createBrowserTakeover({
    tabFor: tabId => hostService?.projection().tabs.find(tab => tab.id === tabId),
    sendDialog: (sessionId, request) => {
      // ExtensionDialog 通道：与生图授权同款帧（claude-code:extension_dialog_request）
      const { claudeCodeNamespace } = require('@/shared/channels/claudeCode') as typeof import('@/shared/channels/claudeCode')
      const channel = `claude-code:${claudeCodeNamespace.events.onExtensionDialogRequest.channel}`
      broadcast(channel, { sessionId, data: request })
    },
    sendClosed: (sessionId, event) => {
      const { claudeCodeNamespace } = require('@/shared/channels/claudeCode') as typeof import('@/shared/channels/claudeCode')
      const channel = `claude-code:${claudeCodeNamespace.events.onExtensionDialogClosed.channel}`
      broadcast(channel, { sessionId, data: event })
    },
  })
  hostService.onChange(() => {
    broadcastProjection()
    syncMountedView()
  })
  info('BrowserIpc', 'Browser host started')
}

export function getBrowserHostService(): BrowserHostService | null {
  return hostService
}

export function getBrowserTakeover(): BrowserTakeover | null {
  return takeoverService
}

export function registerBrowserIPCHandlers(): void {
  if (registered || !hostService) return
  registered = true
  registerHandlers(ipcMain, browserNamespace.channels, 'browser:', {
    openPanel: (_sessionId: string | null) => {
      // 只读投影 + 广播已有 tab；不自动开 about:blank（normalizeBrowserUrl 会拒非 http(s)）。
      // 面板空态由 BrowserPanel.vue 的 empty-state 呈现，地址栏可开第一个页面。
      return hostService!.projection()
    },
    activateTab: (tabId: string) => {
      if (!hostService) return
      hostService.activateTab(tabId)
      const win = BrowserWindow.getAllWindows()[0]
      if (win && !win.isDestroyed()) mountActiveView(win)
    },
    setPanelVisible: (visible: boolean) => {
      panelVisible = visible
      if (!visible) {
        detachMountedView()
        return
      }
      const win = BrowserWindow.getAllWindows()[0]
      if (win && !win.isDestroyed()) mountActiveView(win)
    },
    closeTab: async (tabId: string) => {
      // 面板关闭是人的操作：不受接管闸门限制（人本来就在操作）
      if (!hostService) return false
      const tab = hostService.projection().tabs.find(entry => entry.id === tabId)
      if (!tab) return false
      try {
        return await hostService.close(tabId, tab.ownerSessionId)
      } catch {
        return false
      }
    },
    navigate: async (tabId: string, url: string) => {
      if (!hostService) return false
      const tab = hostService.projection().tabs.find(entry => entry.id === tabId)
      if (!tab) return false
      try {
        await hostService.navigate(tabId, url, tab.ownerSessionId)
        return true
      } catch (err) {
        warn('BrowserIpc', 'navigate failed', { error: String(err) })
        return false
      }
    },
    history: async (tabId: string, direction: 'back' | 'forward' | 'reload') => {
      if (!hostService) return false
      const tab = hostService.projection().tabs.find(entry => entry.id === tabId)
      if (!tab) return false
      try {
        await hostService.history(tabId, direction, tab.ownerSessionId)
        return true
      } catch {
        return false
      }
    },
    screenshot: async (tabId: string) => {
      if (!hostService) return null
      const tab = hostService.projection().tabs.find(entry => entry.id === tabId)
      if (!tab) return null
      try {
        const internals = hostService as unknown as { tabForSession: (id: string, sid: string | null) => { contents: Electron.WebContents | null } | undefined }
        const internal = internals.tabForSession(tabId, tab.ownerSessionId)
        const image = await internal?.contents?.capturePage()
        return image ? image.toDataURL() : null
      } catch {
        return null
      }
    },
  })
}

export function stopBrowserHost(): void {
  panelVisible = false
  detachMountedView()
  if (hostService) {
    hostService.destroy()
    hostService = null
  }
  takeoverService = null
  void app
}

/**
 * MCP 服务器侧的宿主构造（main.ts 启动时接线）。browserIpc 与 MCP 服务器共享
 * 同一个 hostService —— 两个入口必须看到同一批 tab 与 hold 状态。
 */
export function createDefaultHostRuntime(): { host: BrowserHostService; takeover: BrowserTakeover } {
  if (hostService && takeoverService) return { host: hostService, takeover: takeoverService }
  if (!hostService) startBrowserHost(app.getPath('userData'))
  if (!hostService || !takeoverService) throw new Error('Browser host failed to start')
  return { host: hostService, takeover: takeoverService }
}
