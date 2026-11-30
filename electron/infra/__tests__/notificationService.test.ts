// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  handlers: {} as Record<string, (event: unknown, options: unknown) => void>,
  latest: null as {
    on: (event: string, callback: () => void) => void
    emit: (event: string) => void
  } | null,
  latestOptions: null as Record<string, unknown> | null,
}))

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => '/repo-root',
    setAsDefaultProtocolClient: vi.fn(),
  },
  BrowserWindow: class {},
  ipcMain: {
    on: vi.fn((channel: string, handler: (event: unknown, options: unknown) => void) => {
      state.handlers[channel] = handler
    }),
  },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  nativeTheme: { shouldUseDarkColors: false },
  Notification: class {
    private listeners = new Map<string, () => void>()

    static isSupported(): boolean {
      return true
    }

    constructor(options: unknown) {
      state.latest = this
      state.latestOptions = options as Record<string, unknown>
    }

    on(event: string, callback: () => void): void {
      this.listeners.set(event, callback)
    }

    emit(event: string): void {
      this.listeners.get(event)?.()
    }

    show(): void {}
  },
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1000, height: 800 } }) },
}))

vi.mock('child_process', () => ({ spawn: vi.fn() }))
vi.mock('../logger', () => ({ info: vi.fn(), warn: vi.fn() }))

import { resolve } from 'path'
import { app } from 'electron'
import {
  buildNotificationToastXml,
  parseNotificationLaunchArgv,
  registerNotificationIPCHandlers,
  registerNotificationProtocol,
} from '../notificationService'

describe('notification click routing', () => {
  // Linux 上 showSystemNotification 会改走 notify-send / gdbus 分支，不会构造
  // Electron Notification，click 监听也就不会注册；用例在 ubuntu CI 上会恒失败。
  // 这里固定平台为 darwin，让用例只覆盖 Electron 原生通知这条路径。
  const originalPlatform = process.platform

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true })
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
  })

  it('returns the waiting session id to the renderer when the toast is clicked', () => {
    const send = vi.fn()
    const target = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isFocused: () => true,
      isVisible: () => true,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      flashFrame: vi.fn(),
      webContents: { send },
    }
    registerNotificationIPCHandlers(() => target as never)

    state.handlers['app:showNotification']?.({}, {
      title: 'Waiting',
      message: 'Approve the tool call',
      sessionId: 'sess-1',
    })
    state.latest?.emit('click')

    expect(target.focus).toHaveBeenCalled()
    expect(send).toHaveBeenCalledWith('app:notificationClicked', { sessionId: 'sess-1' })
  })
})

describe('notification toast protocol activation (Windows)', () => {
  const originalPlatform = process.platform

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    state.latestOptions = null
    ;(app.setAsDefaultProtocolClient as ReturnType<typeof vi.fn>).mockClear()
  })

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    ;(app as unknown as { isPackaged: boolean }).isPackaged = false
  })

  it('builds a toast XML with protocol launch carrying the session id', () => {
    const xml = buildNotificationToastXml({ title: 'Task done', message: 'All good', sessionId: 'sess-1' })
    expect(xml).toContain('activationType="protocol"')
    expect(xml).toContain('launch="spacecode://notify?sessionId=sess-1"')
    expect(xml).toContain('<text>Task done</text>')
    expect(xml).toContain('<text>All good</text>')
    expect(xml).toContain('template="ToastGeneric"')
  })

  it('escapes XML specials in title, message and launch URL', () => {
    const xml = buildNotificationToastXml({
      title: 'a<b>&"c"',
      message: 'd & e <f>',
      sessionId: 's&1',
    })
    expect(xml).not.toContain('a<b>')
    expect(xml).toContain('<text>a&lt;b&gt;&amp;&quot;c&quot;</text>')
    expect(xml).toContain('<text>d &amp; e &lt;f&gt;</text>')
    // sessionId 经 encodeURIComponent 后再经 XML 转义进入 launch 属性
    expect(xml).toContain('sessionId=s%261')
  })

  it('omits the app logo image when no icon path is given', () => {
    const xml = buildNotificationToastXml({ title: 'T', message: 'M' })
    expect(xml).not.toContain('<image')
    expect(xml).toContain('launch="spacecode://notify"')
  })

  it('embeds the icon as a file:// image when provided', () => {
    const xml = buildNotificationToastXml({ title: 'T', message: 'M', iconPath: 'C:\\Icons\\icon.ico' })
    expect(xml).toContain('<image placement="appLogoOverride" src="file:///C:/Icons/icon.ico"/>')
  })

  it('parses the session id from second-instance argv', () => {
    expect(parseNotificationLaunchArgv([
      'C:\\Program Files\\SpaceCode\\SpaceCode.exe',
      'spacecode://notify?sessionId=sess-42',
    ])).toBe('sess-42')
  })

  it('returns null when argv has no protocol URL or an empty session id', () => {
    expect(parseNotificationLaunchArgv(['C:\\app\\SpaceCode.exe', '--flag'])).toBeNull()
    expect(parseNotificationLaunchArgv(['spacecode://notify?sessionId='])).toBeNull()
    expect(parseNotificationLaunchArgv(['spacecode://notify'])).toBeNull()
  })

  it('registers the protocol against the app executable when packaged', () => {
    ;(app as unknown as { isPackaged: boolean }).isPackaged = true
    registerNotificationProtocol()
    expect(app.setAsDefaultProtocolClient).toHaveBeenCalledWith('spacecode')
  })

  it('registers the protocol with the app path in dev so activation relaunches the dev app', () => {
    ;(app as unknown as { isPackaged: boolean }).isPackaged = false
    registerNotificationProtocol()
    expect(app.setAsDefaultProtocolClient).toHaveBeenCalledWith(
      'spacecode',
      process.execPath,
      [resolve('/repo-root')],
    )
  })

  it('builds the Windows toast from protocol-activation XML', () => {
    const target = {
      isDestroyed: () => false,
      isMinimized: () => false,
      isFocused: () => false,
      isVisible: () => true,
      restore: vi.fn(),
      show: vi.fn(),
      focus: vi.fn(),
      flashFrame: vi.fn(),
      webContents: { send: vi.fn() },
    }
    registerNotificationIPCHandlers(() => target as never)

    state.handlers['app:showNotification']?.({}, {
      title: 'Task complete',
      message: 'Session A finished',
      sessionId: 'sess-9',
    })

    const options = state.latestOptions ?? {}
    expect(options.toastXml).toBeDefined()
    expect(options.toastXml).toContain('activationType="protocol"')
    expect(options.toastXml).toContain('sessionId=sess-9')
    // toastXml 替代默认模板后 title/body/icon 不再单独传
    expect(options.title).toBeUndefined()
    expect(options.body).toBeUndefined()
  })
})
