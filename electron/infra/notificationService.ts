// electron/infra/notificationService.ts
// 系统通知服务 — Windows / Linux 桌面系统级通知。
// Windows: 经 AppUserModelId 归属应用后由系统在右下角弹出 toast，
//          左侧显示应用图标（icons/icon.ico 多分辨率），右侧标题+正文。
// Linux:   优先通过 notify-send/gdbus 调用桌面通知服务（GNOME/KDE 等），
//          避免 Electron 对系统 libnotify 动态库的依赖，强制走 PNG 图标。
// 点击通知会聚焦（并还原）主窗口。
// 回退：系统通知不可用时（如 Linux SSH 远程会话无通知守护进程），由主进程
// 直接弹出一个置顶的无边框提醒窗口（showNotificationPopup），应用在后台
// 也能在桌面右下角看到提醒，点击弹窗聚焦（并还原）主窗口。

// Windows 点击链路：Electron 通知的进程内 click 事件在本机从未送达过（实测
// ~/.claude/debug 日志：84 次弹出、0 次 click 回调），Windows 点击 toast 的
// 实际行为是按 AUMID 快捷方式拉起新实例。因此 Windows 的 toast 改用协议激活
// （activationType="protocol" launch="spacecode://notify?sessionId=..."）：
// 点击时系统经 spacecode:// 协议拉起新实例，url 出现在新实例 argv 里，由
// main.ts 的 second-instance 处理器解析出 sessionId 转发回渲染层切会话，
// 不再依赖 click 事件。macOS/Linux 的 click 事件路径保持原样。

import { app, BrowserWindow, ipcMain, nativeImage, nativeTheme, Notification, screen } from 'electron'
import { spawn } from 'child_process'
import { existsSync } from 'fs'
import { join, resolve } from 'path'
import { pathToFileURL } from 'url'
import { info, warn } from './logger'

export interface SystemNotificationOptions {
  title: string
  message: string
  sessionId?: string
  /** 点击通知时聚焦的目标窗口（通常为主窗口） */
  window?: BrowserWindow | null
  /** 系统通知不可用时回调（如 SSH 远程会话无通知守护进程），用于回退到应用内弹窗 */
  onFailed?: () => void
}

/**
 * 解析通知图标基路径（与 main.ts getIconPath() 的解析规则一致）：
 * - 打包后: process.resourcesPath/icons/icon.ico
 * - 开发态: 项目根 icons/icon.ico
 */
export function getNotificationIconPath(): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, 'icons', 'icon.ico')
  }
  return join(__dirname, '../icons/icon.ico')
}

/**
 * 依据平台解析通知图标。Linux 强制优先 PNG；其余平台 .ico → .png 回退。
 * 找不到可用图标时返回 undefined，由系统使用默认图标兜底。
 */
export function resolveNotificationIconPath(): string | undefined {
  try {
    const iconBasePath = getNotificationIconPath()
    const iconDir = join(iconBasePath, '..')
    const pngPath = join(iconDir, 'icon.png')
    // Linux 通知守护进程 (libnotify) 通常不识别 .ico，PNG 排在前位。
    const candidates = process.platform === 'linux' ? [pngPath, iconBasePath] : [iconBasePath, pngPath]
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue
      const image = nativeImage.createFromPath(candidate)
      if (!image.isEmpty()) return candidate
    }
    warn('Notification', `No valid notification icon found | tried=${candidates.join(', ')}`)
  } catch (err) {
    warn('Notification', 'Failed to resolve notification icon, falling back to default', { error: String(err) })
  }
  return undefined
}

/**
 * Electron's Linux notification backend can be unavailable in minimal
 * desktop environments (or when an AppImage is launched without the usual
 * desktop integration).  libnotify's CLI uses the same D-Bus session and is
 * a useful fallback when it is installed.
 */
function showLinuxNotification(options: SystemNotificationOptions, iconPath?: string): boolean {
  if (process.platform !== 'linux') return false

  const iconUri = iconPath ? `file://${iconPath}` : ''
  const commands: Array<{ command: string; args: string[] }> = [
    {
      command: 'notify-send',
      args: [
        '--app-name=SpaceCode',
        ...(iconPath ? [`--icon=${iconPath}`] : []),
        options.title,
        options.message,
      ],
    },
    {
      command: 'gdbus',
      // gdbus is part of GLib and is available on standard Rocky/GNOME
      // installations even when libnotify/notify-send is not installed.
      args: [
        'call',
        '--session',
        '--dest',
        'org.freedesktop.Notifications',
        '--object-path',
        '/org/freedesktop/Notifications',
        '--method',
        'org.freedesktop.Notifications.Notify',
        'SpaceCode',
        '0',
        iconUri,
        options.title,
        options.message,
        '[]',
        '{}',
        '5000',
      ],
    },
  ]

  let commandIndex = 0
  let started = false
  let commandNotFound = true

  const tryNext = (): void => {
    const entry = commands[commandIndex++]
    if (!entry) {
      if (commandNotFound) {
        warn('Notification', 'No Linux notification command found (tried notify-send and gdbus)')
      } else {
        warn('Notification', 'Linux notification commands failed; no desktop notification daemon may be running')
      }
      options.onFailed?.()
      return
    }

    try {
      const child = spawn(entry.command, entry.args, { stdio: 'ignore', env: process.env })
      started = true
      let settled = false
      const timeout = setTimeout(() => {
        if (settled) return
        settled = true
        child.kill()
        warn('Notification', `${entry.command} notification timed out`)
        tryNext()
      }, 3000)
      child.once('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') commandNotFound = false
        warn('Notification', `${entry.command} notification failed`, { error: String(err) })
        tryNext()
      })
      child.once('exit', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timeout)
        if (code === 0) {
          info('Notification', `Linux ${entry.command} notification shown | title=${options.title}`)
          return
        }
        commandNotFound = false
        warn('Notification', `${entry.command} notification exited unsuccessfully`, { code: String(code) })
        tryNext()
      })
    } catch (err) {
      warn('Notification', `${entry.command} notification threw`, { error: String(err) })
      tryNext()
    }
  }

  tryNext()
  // The child process reports D-Bus/command errors asynchronously. Returning
  // true here means the request was dispatched without blocking Electron's UI.
  return started
}

/**
 * 把主窗口带到前台。
 * Windows 有前台锁：非前台进程调用 SetForegroundWindow 会被系统拒绝，只留任务栏闪烁
 * ——本进程在后台待得越久越容易被拒（toast 协议激活经 second-instance 聚焦窗口时
 * 同样受限，故导出给 main.ts 复用同一套绕行）。先临时置顶再撤销（HWND_NOTOPMOST
 * 会落在非置顶窗口的最顶端），是绕过该限制的通行做法。
 */
export function bringToFront(win: BrowserWindow): void {
  if (win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  const isWindows = process.platform === 'win32'
  if (isWindows) win.setAlwaysOnTop(true)
  win.show()
  win.focus()
  if (isWindows) win.setAlwaysOnTop(false)
}

// ── Windows toast 协议激活 ──────────────────────────────────────────

const NOTIFICATION_PROTOCOL = 'spacecode'
const NOTIFICATION_URL_PREFIX = `${NOTIFICATION_PROTOCOL}://`

/** toast 点击时经协议拉起的回传 URL：spacecode://notify?sessionId=<encoded> */
function buildNotificationLaunchUrl(sessionId?: string): string {
  return sessionId
    ? `${NOTIFICATION_URL_PREFIX}notify?sessionId=${encodeURIComponent(sessionId)}`
    : `${NOTIFICATION_URL_PREFIX}notify`
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/**
 * 本地路径 → file:// URI。
 * Windows 盘符路径必须自己拼：pathToFileURL 按宿主平台解释路径，在 Linux 上跑
 * Windows 分支（CI 覆盖 toast XML 构造）会把 `C:\Icons\icon.ico` 当成相对路径，
 * 拼出 `.../work/SpaceCode/C:%5CIcons%5Cicon.ico` 这种系统解析不到的 URI。
 */
function toFileUrl(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/')
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return new URL(`file:///${normalized}`).href
  }
  return pathToFileURL(filePath).href
}

/**
 * 构造 Windows toast 的 XML（activationType="protocol"）。
 * 点击 toast 不再走 Electron 通知的进程内 click 事件，而是让系统按协议拉起新实例，
 * launch URL 会出现在新实例的 argv 里（从通知中心点历史通知同样有效）。
 */
export function buildNotificationToastXml(options: {
  title: string
  message: string
  sessionId?: string
  /** toast 左侧应用图标的本地路径（file:// URI 内嵌），缺省则用系统默认图标 */
  iconPath?: string
}): string {
  const icon = options.iconPath
    ? `<image placement="appLogoOverride" src="${escapeXmlText(toFileUrl(options.iconPath))}"/>`
    : ''
  return (
    `<toast activationType="protocol" launch="${escapeXmlText(buildNotificationLaunchUrl(options.sessionId))}">` +
    `<visual><binding template="ToastGeneric">` +
    `<text>${escapeXmlText(options.title)}</text>` +
    `<text>${escapeXmlText(options.message)}</text>` +
    icon +
    `</binding></visual></toast>`
  )
}

/**
 * 从 second-instance 的 argv 里解析协议激活带回的 sessionId。
 * 无 spacecode:// 参数或 sessionId 为空时返回 null。
 */
export function parseNotificationLaunchArgv(argv: readonly string[]): string | null {
  const url = argv.find(arg => typeof arg === 'string' && arg.startsWith(NOTIFICATION_URL_PREFIX))
  if (!url) return null
  try {
    const sessionId = new URL(url).searchParams.get('sessionId')
    return sessionId ? sessionId : null
  } catch {
    return null
  }
}

/**
 * 注册 spacecode:// 协议（仅 Windows 调用）。
 * 打包版注册到自身可执行文件；dev 版显式带上应用根目录 —— 否则注册表里
 * 只落一个裸 electron.exe，协议激活拉起的是空白 Electron 而非 dev 实例。
 */
export function registerNotificationProtocol(): void {
  try {
    if (app.isPackaged) {
      app.setAsDefaultProtocolClient(NOTIFICATION_PROTOCOL)
    } else {
      app.setAsDefaultProtocolClient(NOTIFICATION_PROTOCOL, process.execPath, [resolve(app.getAppPath())])
    }
    info('Notification', `Protocol registered | scheme=${NOTIFICATION_PROTOCOL} | packaged=${app.isPackaged}`)
  } catch (err) {
    warn('Notification', 'Failed to register notification protocol', { error: String(err) })
  }
}

/**
 * 弹出系统通知。支持 Windows（右下角 toast）与 Linux（libnotify）。
 * @returns 是否成功弹出
 */
export function showSystemNotification(options: SystemNotificationOptions): boolean {
  if (process.platform === 'linux') {
    return showLinuxNotification(options, resolveNotificationIconPath())
  }

  if (!Notification.isSupported()) {
    warn('Notification', 'System notifications are not supported on this platform')
    options.onFailed?.()
    return false
  }

  const iconPath = resolveNotificationIconPath()
  try {
    // 副作用：Windows 的 toast 后端会为当前 AUMID 写出一个 IconLocation 为空的开始菜单快捷方式，
    // 任务栏组图标随即回退到进程 exe 图标（不是只影响下次启动，同一存活窗口当场就翻）。dev 态靠
    // scripts/patch-dev-electron-icon.cjs 把应用图标做进 exe 来兜住这条回退链，完整机制见
    // electron/main.ts 的 setAppUserModelId 注释。
    // Windows 用协议激活的 toastXml 点击链路（见文件头注释与 buildNotificationToastXml）；
    // 其余平台走 Electron 默认通知模板 + 进程内 click 事件。
    const notification = process.platform === 'win32'
      ? new Notification({
          toastXml: buildNotificationToastXml({
            title: options.title,
            message: options.message,
            ...(options.sessionId ? { sessionId: options.sessionId } : {}),
            ...(iconPath ? { iconPath } : {}),
          }),
        })
      : new Notification({
          title: options.title,
          body: options.message,
          ...(iconPath ? { icon: nativeImage.createFromPath(iconPath) } : {}),
        })

    const target = options.window && !options.window.isDestroyed() ? options.window : null

    notification.on('click', () => {
      if (!target) {
        warn('Notification', `Toast clicked but main window is gone | sessionId=${options.sessionId ?? 'none'}`)
        return
      }
      // click 是否真的送达没有别的地方可查，这行是唯一证据。
      info('Notification', `Toast clicked | sessionId=${options.sessionId ?? 'none'}`)
      bringToFront(target)
      if (options.sessionId) {
        target.webContents.send('app:notificationClicked', { sessionId: options.sessionId })
      }
    })

    notification.show()
    // 横幅会被 Windows 系统策略吞掉（本机实测：主进程 show() 了，但注册表里该 AUMID 的
    // LastNotificationAddedTime 没有记录这一次）。任务栏闪烁不走通知中心，不受聚焦助手/勿扰
    // 影响，作为"有人在等你"的兜底信号；窗口本就聚焦时 Windows 不会闪。
    if (target && !target.isFocused()) target.flashFrame(true)
    info('Notification', `System notification shown | title=${options.title} | icon=${iconPath ?? 'default'}`)
    return true
  } catch (err) {
    warn('Notification', 'Electron system notification failed', { error: String(err) })
    // showLinuxNotification 在非 Linux 平台恒返回 false（未派发任何命令），此时触发回退；
    // Linux 平台自身在命令链全部失败时回调 onFailed，不会重复触发。
    const dispatched = showLinuxNotification(options, iconPath)
    if (!dispatched) options.onFailed?.()
    return dispatched
  }
}

/**
 * 注册 app:showNotification IPC 通道（渲染进程 → 主进程，单向）。
 * 渲染进程只关心文案；图标由主进程按平台解析（统一使用应用桌面图标）。
 * 系统通知不可用时（如 Linux SSH 远程会话无通知守护进程），回退为
 * showNotificationPopup 弹出的置顶提醒窗口。
 */
export function registerNotificationIPCHandlers(getWindow: () => BrowserWindow | null): void {
  ipcMain.on('app:showNotification', (_event, options: { title: string; message: string; sessionId?: string }) => {
    if (!options || typeof options.title !== 'string' || typeof options.message !== 'string') return
    const sessionId = typeof options.sessionId === 'string' ? options.sessionId : undefined
    const win = getWindow()
    const winState = win && !win.isDestroyed()
      ? `focused=${win.isFocused()} visible=${win.isVisible()} minimized=${win.isMinimized()}`
      : 'no-window'
    // 系统侧"没弹横幅"时靠这一行定案：请求是否到达主进程、正文是哪条通知、当时窗口状态。
    info('Notification', `IPC received | title=${options.title} | body=${options.message.slice(0, 120)} | ${winState}`)
    showSystemNotification({
      title: options.title,
      message: options.message,
      ...(sessionId ? { sessionId } : {}),
      window: win,
      onFailed: () => {
        showNotificationPopup({
          title: options.title,
          message: options.message,
          ...(sessionId ? { sessionId } : {}),
          window: win,
        })
      },
    })
  })
  info('Notification', 'Notification IPC handlers registered')
}

// ── 系统通知失败回退：主进程置顶提醒弹窗 ──

const POPUP_WIDTH = 360
const POPUP_HEIGHT = 120
const POPUP_AUTO_CLOSE_MS = 8000
const POPUP_MARGIN = 24

let notificationPopup: BrowserWindow | null = null

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function buildPopupHtml(title: string, message: string): string {
  const dark = nativeTheme.shouldUseDarkColors
  const bg = dark ? '#1f2023' : '#ffffff'
  const fg = dark ? '#ececec' : '#1f1f1f'
  const sub = dark ? '#9a9a9a' : '#666666'
  const border = dark ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.14)'
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;height:100%}
    body{box-sizing:border-box;display:flex;flex-direction:column;justify-content:center;gap:6px;
      padding:16px 18px;background:${bg};color:${fg};border:1px solid ${border};border-radius:10px;
      font-family:system-ui,-apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;
      -webkit-user-select:none;user-select:none;cursor:default;overflow:hidden}
    .title{font-size:13px;font-weight:600;line-height:1.4;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .message{font-size:12px;color:${sub};line-height:1.5}
  </style></head><body>
    <div class="title">${escapeHtml(title)}</div>
    <div class="message">${escapeHtml(message)}</div>
  </body></html>`
}

/**
 * 弹出主进程自绘的置顶提醒窗口（系统通知不可用时的回退）。
 - 无边框、跳过任务栏、始终置顶，显示在主显示器右下角（类似系统 toast）；
 - 应用在后台/最小化时依然可见；
 - 点击弹窗聚焦（并还原）主窗口，与系统通知的点击行为一致；
 - POPUP_AUTO_CLOSE_MS 后自动关闭；新弹窗会替换旧弹窗，避免堆积。
 */
export function showNotificationPopup(options: SystemNotificationOptions): void {
  try {
    if (notificationPopup && !notificationPopup.isDestroyed()) {
      notificationPopup.close()
    }

    const workArea = screen.getPrimaryDisplay().workArea
    const popup = new BrowserWindow({
      width: POPUP_WIDTH,
      height: POPUP_HEIGHT,
      x: workArea.x + workArea.width - POPUP_WIDTH - POPUP_MARGIN,
      y: workArea.y + workArea.height - POPUP_HEIGHT - POPUP_MARGIN,
      frame: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      show: false,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#1f2023' : '#ffffff',
      webPreferences: { nodeIntegration: false, contextIsolation: true },
    })
    notificationPopup = popup
    popup.setAlwaysOnTop(true, 'screen-saver')

    // 点击弹窗（窗口获得焦点）→ 聚焦主窗口并关闭弹窗。
    popup.on('focus', () => {
      const win = options.window && !options.window.isDestroyed() ? options.window : null
      if (win) {
        bringToFront(win)
        if (options.sessionId) {
          win.webContents.send('app:notificationClicked', { sessionId: options.sessionId })
        }
      }
      if (!popup.isDestroyed()) popup.close()
    })

    const autoCloseTimer = setTimeout(() => {
      if (!popup.isDestroyed()) popup.close()
    }, POPUP_AUTO_CLOSE_MS)

    popup.on('closed', () => {
      clearTimeout(autoCloseTimer)
      if (notificationPopup === popup) notificationPopup = null
    })

    void popup.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(buildPopupHtml(options.title, options.message)))
    popup.once('ready-to-show', () => {
      // showInactive：弹出提醒但不抢焦点，不打断用户当前操作
      if (!popup.isDestroyed()) popup.showInactive()
    })
    info('Notification', `Notification popup shown | title=${options.title}`)
  } catch (err) {
    warn('Notification', 'Failed to show notification popup', { error: String(err) })
  }
}
