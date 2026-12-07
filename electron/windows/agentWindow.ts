/**
 * 助手独立对话窗口（openbot「在新窗口中打开」）。
 *
 * 每个助手最多一个窗口；再次打开时还原并聚焦已有窗口。窗口加载同一 renderer，
 * 通过 `?agentWindow=<id>` 锁定到该助手的对话，不渲染侧边栏。
 */
import { app, BrowserWindow, ipcMain } from 'electron'
import { join } from 'path'
import { channelNames } from '@/shared/channelMap'
import { TEAM_PREFIX, teamWindowNamespace } from '@/shared/channels/team'
import { info, warn } from '../infra/logger'
import { MAIN_WINDOW_PARTITION, waitForViteAndLoad } from './mainWindow'

const isDev = process.env.NODE_ENV !== 'production' && !app.isPackaged
const TEAM_WINDOW_CHANNELS = channelNames(teamWindowNamespace.channels, TEAM_PREFIX)

const agentWindows = new Map<string, BrowserWindow>()

function devRendererUrl(teammateId: string): string {
  return `http://127.0.0.1:5173?agentWindow=${encodeURIComponent(teammateId)}`
}

function openAgentWindow(teammateId: string, title: string): void {
  const existing = agentWindows.get(teammateId)
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore()
    existing.show()
    existing.focus()
    return
  }

  const preloadPath = join(__dirname, 'preload.js')
  const window = new BrowserWindow({
    width: 560,
    height: 760,
    minWidth: 380,
    minHeight: 480,
    title: title || 'SpaceCode',
    backgroundColor: '#0c0c1d',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      partition: MAIN_WINDOW_PARTITION,
      devTools: isDev,
      spellcheck: false,
    },
  })

  window.setMenuBarVisibility(false)
  window.once('ready-to-show', () => window.show())
  window.on('closed', () => {
    if (agentWindows.get(teammateId) === window) agentWindows.delete(teammateId)
  })

  agentWindows.set(teammateId, window)

  if (isDev) {
    waitForViteAndLoad(window, devRendererUrl(teammateId), preloadPath)
  } else {
    window
      .loadFile(join(__dirname, '../dist/index.html'), { query: { agentWindow: teammateId } })
      .catch((err: Error) => warn('AgentWindow', `Failed to load: ${err.message}`))
  }
  info('AgentWindow', `Opened for teammate ${teammateId.slice(0, 8)}`)
}

export function registerAgentWindowIPC(): void {
  ipcMain.on(TEAM_WINDOW_CHANNELS.openAgentWindow, (_event, teammateId: unknown, title: unknown) => {
    if (typeof teammateId !== 'string' || teammateId.trim().length === 0) return
    openAgentWindow(teammateId, typeof title === 'string' ? title : '')
  })
}
