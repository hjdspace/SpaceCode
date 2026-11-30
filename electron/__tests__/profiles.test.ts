import { describe, expect, it, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

// Mock electron 模块（main.ts 依赖 app.getPath / app.isPackaged / app.whenReady 等）
vi.mock('electron', () => ({
  app: {
    // main.ts 的 dev profile 在模块加载时读写 userData，让它落在临时目录内
    getPath: vi.fn((name: string) =>
      name === 'userData' ? path.join(os.tmpdir(), 'spacecode-main-test') : os.tmpdir()
    ),
    isPackaged: false,
    setPath: vi.fn(),
    setAppUserModelId: vi.fn(),
    requestSingleInstanceLock: vi.fn(() => true),
    // Linux 上 main.ts → setupLinuxPlatform 会读 switch 并可能关硬件加速
    commandLine: { appendSwitch: vi.fn(), hasSwitch: vi.fn(() => false) },
    disableHardwareAcceleration: vi.fn(),
    whenReady: vi.fn(() => new Promise(() => {})), // 永不 resolve，避免 whenReady 回调副作用
    on: vi.fn(),
    quit: vi.fn(),
    getAppPath: vi.fn(() => os.tmpdir()),
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  // main.ts 在 ready 之前注册沙箱协议，这条调用是模块级副作用，必须给到 mock 表面
  protocol: { registerSchemesAsPrivileged: vi.fn(), handle: vi.fn() },
  BrowserWindow: {},
  Menu: {},
  Tray: {},
  nativeImage: {},
  shell: {},
  dialog: {},
  net: {},
  globalShortcut: {},
}))

// Mock 其他 main.ts 启动依赖，避免副作用
vi.mock('../infra/terminalManager', () => ({ TerminalManager: class {} }))
vi.mock('../infra/logger', () => ({
  debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(),
  initLogger: vi.fn(), isDebugMode: vi.fn(() => false),
  ipc: {}, traceEvent: vi.fn(), listDebugFiles: vi.fn(() => []),
  readDebugFile: vi.fn(), listTraceSessions: vi.fn(() => []),
  readTraceEvents: vi.fn(() => []), getTraceDir: vi.fn(),
}))
vi.mock('dotenv', () => ({ config: vi.fn() }))
vi.mock('../git/gitService', () => ({ registerGitIPCHandlers: vi.fn() }))
vi.mock('../skills/skillsService', () => ({
  registerSkillsIPCHandlers: vi.fn(),
  registerLocalLibraryIPCHandlers: vi.fn(),
}))
vi.mock('../skills/agentsService', () => ({ registerAgentsIPCHandlers: vi.fn() }))
vi.mock('../skills/artifactsService', () => ({
  registerArtifactsIPCHandlers: vi.fn(),
  stopArtifactsWatch: vi.fn(),
}))
vi.mock('../cron/cronService', () => ({ registerCronIPCHandlers: vi.fn() }))
vi.mock('../tools/officeCliService', () => ({
  registerOfficeCliIPCHandlers: vi.fn(),
  cleanupOfficeCli: vi.fn(),
  ensureOfficeCliInstalled: vi.fn(),
}))
vi.mock('../tools/cuaDriverService', () => ({
  registerCuaDriverIPCHandlers: vi.fn(),
  cleanupCuaDriverMcp: vi.fn(),
}))
vi.mock('../tools/browserUseService', () => ({
  registerBrowserUseIPCHandlers: vi.fn(),
  cleanupBrowserUseMcp: vi.fn(),
}))
vi.mock('../engine/claudeCodeIPC', () => ({
  registerClaudeCodeIPC: vi.fn(),
  setMainWindow: vi.fn(),
  getPool: vi.fn(() => ({ killAll: vi.fn() })),
}))
vi.mock('../infra/autoUpdaterService', () => ({
  initAutoUpdater: vi.fn(),
  registerAutoUpdaterIPC: vi.fn(),
  destroyAutoUpdater: vi.fn(),
  installUpdateOnQuit: vi.fn(),
}))
vi.mock('../h5/mobileServer', () => ({ MobileServer: class {} }))
vi.mock('../h5/h5Server', () => ({ H5Server: class {} }))
vi.mock('../h5/h5AuthService', () => ({ H5AuthService: class {} }))
vi.mock('../h5/themeSyncBuilder', () => ({ buildThemeSyncData: vi.fn() }))
vi.mock('../skills/promptOptimizerIPC', () => ({ registerPromptOptimizerIPC: vi.fn() }))
vi.mock('../design/designService', () => ({ registerDesignIPCHandlers: vi.fn() }))
vi.mock('../session/tokenStatsService', () => ({ aggregateLocalTokenStats: vi.fn() }))
vi.mock('../infra/proxyManager', () => ({ proxyManager: { stop: vi.fn() } }))
vi.mock('../tools/rtkManager', () => ({ rtkManager: {} }))
vi.mock('../imServer/imSidecarManager', () => ({ getImSidecarManager: vi.fn() }))
vi.mock('../pet/petFileService', () => ({ PetFileService: class {} }))
vi.mock('../pet/petWindowManager', () => ({ PetWindowManager: class {} }))
vi.mock('../pet/petIpcHandlers', () => ({ registerPetIpcHandlers: vi.fn() }))

import { app, ipcMain } from 'electron'

// 捕获 ipcMain.handle 注册的回调
const ipcHandlers: Record<string, (...args: any[]) => any> = {}

beforeAll(async () => {
  vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: any) => {
    ipcHandlers[channel] = handler
  })
  // 动态导入 main.ts，触发顶层 ipcMain.handle 注册。冷模块图在并发 fork 下会超过
  // vitest 默认的 10s hook 超时，这里单独放宽。
  await import('../main')
}, 60_000)

// 每个测试用独立的临时 .spacecode 目录
let tmpHome: string
beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'spacecode-test-'))
  vi.mocked(app.getPath).mockReturnValue(tmpHome)
})
afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true })
})

describe('profiles IPC handlers', () => {
  describe('profiles:load', () => {
    it('文件不存在时返回 data: null', async () => {
      const result = await ipcHandlers['profiles:load']()
      expect(result).toEqual({ success: true, data: null })
    })

    it('文件存在时返回内容', async () => {
      const dir = path.join(tmpHome, '.spacecode')
      fs.mkdirSync(dir, { recursive: true })
      const filePath = path.join(dir, 'profiles.json')
      const content = JSON.stringify({ version: 1, activeProfileId: 'x', profiles: [] })
      fs.writeFileSync(filePath, content, 'utf-8')

      const result = await ipcHandlers['profiles:load']()
      expect(result.success).toBe(true)
      expect(result.data).toBe(content)
    })

    it('读取异常时返回 success: false', async () => {
      // 在 profiles.json 路径创建目录，使 readFileSync 抛出 EISDIR
      const dir = path.join(tmpHome, '.spacecode')
      fs.mkdirSync(dir, { recursive: true })
      fs.mkdirSync(path.join(dir, 'profiles.json'), { recursive: true })

      const result = await ipcHandlers['profiles:load']()
      expect(result.success).toBe(false)
      expect(result.data).toBeNull()
      expect(result.error).toBeTruthy()
    })
  })

  describe('profiles:save', () => {
    it('写入文件并设置权限 0600', async () => {
      const data = JSON.stringify({ version: 1, activeProfileId: 'x', profiles: [] })
      const result = await ipcHandlers['profiles:save']({}, data)

      expect(result.success).toBe(true)
      const filePath = path.join(tmpHome, '.spacecode', 'profiles.json')
      expect(fs.existsSync(filePath)).toBe(true)
      expect(fs.readFileSync(filePath, 'utf-8')).toBe(data)

      // 验证权限 0600（Windows 上 chmod 行为有限，仅验证调用不抛错）
      if (process.platform !== 'win32') {
        const stat = fs.statSync(filePath)
        const mode = stat.mode & 0o777
        expect(mode).toBe(0o600)
      }
    })

    it('目录不存在时自动创建', async () => {
      const data = '{}'
      const result = await ipcHandlers['profiles:save']({}, data)
      expect(result.success).toBe(true)
      expect(fs.existsSync(path.join(tmpHome, '.spacecode', 'profiles.json'))).toBe(true)
    })

    it('写入异常时返回 success: false', async () => {
      // 在 profiles.json 路径创建目录，使 writeFileSync 抛出 EISDIR
      const dir = path.join(tmpHome, '.spacecode')
      fs.mkdirSync(dir, { recursive: true })
      fs.mkdirSync(path.join(dir, 'profiles.json'), { recursive: true })

      const result = await ipcHandlers['profiles:save']({}, '{}')
      expect(result.success).toBe(false)
      expect(result.error).toBeTruthy()
    })
  })

  describe('profiles:backupCorrupt', () => {
    it('备份损坏文件到 .corrupt-{timestamp} 路径', async () => {
      const result = await ipcHandlers['profiles:backupCorrupt']({}, 'corrupt-data')

      expect(result.success).toBe(true)
      expect(result.backupPath).toBeTruthy()
      expect(fs.existsSync(result.backupPath)).toBe(true)
      expect(fs.readFileSync(result.backupPath, 'utf-8')).toBe('corrupt-data')
    })
  })
})
