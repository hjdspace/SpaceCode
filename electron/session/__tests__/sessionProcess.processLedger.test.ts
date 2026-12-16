// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'events'
import { SessionProcess, type SessionConfig } from '../sessionProcess'

/**
 * 引擎进程台账接线 —— 每个 spawn 出来的 CLI 都必须登记，每条退出路径都必须注销。
 *
 * 漏登记 = 崩溃后没人知道这个 pid 该清；漏注销 = 下次启动会去杀一个早已退出
 * （甚至被系统复用了）的 pid。两条都由这里的用例钉住。
 */

const ledger = vi.hoisted(() => ({ record: vi.fn(), forget: vi.fn() }))
vi.mock('../../engine/engineProcessLedger', () => ({
  recordEngineProcess: (...a: unknown[]) => ledger.record(...(a as [])),
  forgetEngineProcess: (...a: unknown[]) => ledger.forget(...(a as [])),
}))

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: vi.fn(() => '/home/u') } }))
vi.mock('../../infra/logger', () => ({
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
  processRaw: vi.fn(), sdkMessage: vi.fn(), setSessionLogPath: vi.fn(), traceEvent: vi.fn(),
}))
vi.mock('../../infra/proxyManager', () => ({
  proxyManager: { getProxyUrl: vi.fn(() => null), start: vi.fn() },
  buildProxyConfigFromSettings: vi.fn(() => null),
}))
vi.mock('../../tools/mcpConfigStore', () => ({ buildEnabledMcpConfig: vi.fn(() => null) }))
vi.mock('../../tools/officeCliService', () => ({
  getOfficeCliInstallDir: vi.fn(() => '/office/bin'),
  syncInstalledOfficeCli: vi.fn(() => ({ copied: false, reason: 'up-to-date', bundledVersion: null, installedVersion: null })),
}))
vi.mock('../../tools/rtkManager', () => ({
  rtkManager: { isBinaryInstalled: vi.fn(() => false), getBinaryDir: vi.fn(() => '/rtk/bin') },
}))
const eng = vi.hoisted(() => ({ killTreeAsync: vi.fn() }))
vi.mock('../engineChildProcess', () => ({
  killTree: vi.fn(),
  killTreeAsync: (...a: unknown[]) => eng.killTreeAsync(...(a as [])),
  resolveBunPath: vi.fn(() => 'bun'),
  resolveBunPathForPackagedDesktop: vi.fn(() => null),
  isProbableBunExecutable: vi.fn(() => false),
  resolveCliRoot: vi.fn(() => '/engine-root'),
}))

const SID = 'sess-ledger-0001'

function baseConfig(overrides: Partial<SessionConfig> = {}): SessionConfig {
  return { cwd: '/tmp/ws', provider: 'anthropic', permissionMode: 'default', ...overrides }
}

interface Wired {
  proc: SessionProcess
  child: EventEmitter & { pid: number; stdin: { writable: boolean } }
}

/** 复刻 start() 里 spawn 成功后的那一步：接线 + 登记。 */
function wired(pid = 4321, sessionId = SID): Wired {
  const proc = new SessionProcess(sessionId, baseConfig()) as unknown as SessionProcess & {
    process: unknown
    attachProcessListeners: (p: unknown, a: readonly string[]) => void
  }
  const child = new EventEmitter() as Wired['child']
  child.pid = pid
  child.stdin = { writable: true }
  ;(child as unknown as { stdout: EventEmitter }).stdout = new EventEmitter()
  ;(child as unknown as { stderr: EventEmitter }).stderr = new EventEmitter()
  ;(proc as unknown as { process: unknown }).process = child
  ;(proc as unknown as { attachProcessListeners: (p: unknown, a: readonly string[]) => void })
    .attachProcessListeners(child, [])
  return { proc, child }
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('SessionProcess ↔ 引擎进程台账', () => {
  it('挂上子进程即登记 pid / sessionId / spawn 时刻', () => {
    wired(4321)

    expect(ledger.record).toHaveBeenCalledTimes(1)
    expect(ledger.record).toHaveBeenCalledWith({
      pid: 4321,
      sessionId: SID,
      startedAtMs: expect.any(Number),
    })
  })

  it('进程自己退出时注销', () => {
    const { child } = wired(4322)

    child.emit('exit', 0, null)

    expect(ledger.forget).toHaveBeenCalledWith(4322)
  })

  it('挂起时立刻注销（不能被看门狗 / 下次启动重复杀）', () => {
    const { proc } = wired(4323)

    proc.suspend()

    expect(eng.killTreeAsync).toHaveBeenCalled()
    expect(ledger.forget).toHaveBeenCalledWith(4323)
  })

  it('kill 时立刻注销', () => {
    const { proc } = wired(4324)

    proc.kill()

    expect(ledger.forget).toHaveBeenCalledWith(4324)
  })

  it('spawn 失败（没有 pid）不登记', () => {
    const proc = new SessionProcess(SID, baseConfig()) as unknown as SessionProcess & {
      process: unknown
      attachProcessListeners: (p: unknown, a: readonly string[]) => void
    }
    const child = new EventEmitter() as Wired['child']
    child.pid = 0
    child.stdin = { writable: true }
    ;(child as unknown as { stdout: EventEmitter }).stdout = new EventEmitter()
    ;(child as unknown as { stderr: EventEmitter }).stderr = new EventEmitter()
    ;(proc as unknown as { process: unknown }).process = child
    ;(proc as unknown as { attachProcessListeners: (p: unknown, a: readonly string[]) => void })
      .attachProcessListeners(child, [])

    expect(ledger.record).not.toHaveBeenCalled()
  })
})
