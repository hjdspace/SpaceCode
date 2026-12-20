// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

/**
 * 引擎进程台账 —— 崩溃后遗留 CLI 进程的清扫依据。
 *
 * Windows 上父进程被强杀不会带走子进程：上一次 before-quit 没跑成，进程池里
 * 每个会话的 CLI 就变成孤儿（实测一天漏 11 个、约 1.2GB）。台账把「我们拉起过
 * 哪些 pid」落盘，下次启动先清场再开窗。
 *
 * 这条缝最容易写错的地方是「误杀」：pid 会被系统复用，所以清扫必须用 spawn 时刻
 * 与进程真实创建时间比对，对不上就说明这个 pid 已经换了主人，绝不能碰。
 */

const spawned = vi.hoisted(() => ({
  spawn: vi.fn((..._args: unknown[]) => undefined as unknown),
  spawnSync: vi.fn((..._args: unknown[]) => ({ status: 0 })),
}))
vi.mock('child_process', () => ({
  spawn: (...a: unknown[]) => spawned.spawn(...a),
  spawnSync: (...a: unknown[]) => spawned.spawnSync(...a),
  execFile: vi.fn(),
}))
vi.mock('../../infra/logger', () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))

/**
 * killProcessTreeSync 在 win32 上走 spawnSync('taskkill')，在 POSIX 上走
 * process.kill(pid, 'SIGKILL')。测试需要同时兼容两种平台（CI 跑 Linux、
 * 本地常跑 Windows），所以按平台分别断言对应的杀进程调用。
 */
const isWin32 = process.platform === 'win32'
const processKillSpy = vi.spyOn(process, 'kill').mockImplementation(() => undefined)

/** 返回被「杀」过的 pid 列表，不关心底层用的是 taskkill 还是 process.kill。 */
function getKilledPids(): number[] {
  if (isWin32) {
    return spawned.spawnSync.mock.calls
      .map(c => (c[1] as string[]).join(' '))
      .flatMap(s => {
        const m = s.match(/(?:\/PID\s+)(\d+)/)
        return m ? [Number(m[1])] : []
      })
  }
  return processKillSpy.mock.calls.map(c => c[0] as number)
}

const ledger = await import('../engineProcessLedger')

let dir = ''

beforeEach(() => {
  vi.clearAllMocks()
  dir = mkdtempSync(join(tmpdir(), 'engine-ledger-'))
  ledger.resetEngineProcessLedgerForTesting()
})

afterEach(() => {
  ledger.resetEngineProcessLedgerForTesting()
  rmSync(dir, { recursive: true, force: true })
})

describe('台账落盘', () => {
  it('未启用时完全惰性：不写文件、不起看门狗', () => {
    ledger.recordEngineProcess({ pid: 111, sessionId: 's1', startedAtMs: 1 })

    expect(existsSync(join(dir, 'engine-processes.json'))).toBe(false)
    expect(spawned.spawn).not.toHaveBeenCalled()
    expect(ledger.listEngineProcesses()).toEqual([])
  })

  it('记录 / 注销都同步反映在内存里，并能刷到磁盘', () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    ledger.recordEngineProcess({ pid: 111, sessionId: 's1', startedAtMs: 1000 })
    ledger.recordEngineProcess({ pid: 222, sessionId: 's2', startedAtMs: 2000 })

    expect(ledger.listEngineProcesses().map(r => r.pid)).toEqual([111, 222])

    ledger.forgetEngineProcess(111)
    ledger.flushEngineProcessLedgerSync()

    expect(ledger.listEngineProcesses().map(r => r.pid)).toEqual([222])
    const onDisk = JSON.parse(readFileSync(join(dir, 'engine-processes.json'), 'utf8'))
    expect(onDisk.processes).toEqual([{ pid: 222, sessionId: 's2', startedAtMs: 2000 }])
  })

  it('重复记录同一个 pid 只保留一条（重启后的新进程覆盖旧记录）', () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    ledger.recordEngineProcess({ pid: 111, sessionId: 's1', startedAtMs: 1000 })
    ledger.recordEngineProcess({ pid: 111, sessionId: 's1', startedAtMs: 9000 })

    expect(ledger.listEngineProcesses()).toEqual([{ pid: 111, sessionId: 's1', startedAtMs: 9000 }])
  })

  it('undefined / 非法 pid 不进入台账（spawn 失败时 pid 可能缺失）', () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    ledger.recordEngineProcess({ pid: undefined as unknown as number, sessionId: 's1', startedAtMs: 1000 })
    ledger.forgetEngineProcess(undefined)

    expect(ledger.listEngineProcesses()).toEqual([])
  })
})

describe('启动清扫', () => {
  const ENGINE_CMD = 'claude.exe --print --output-format stream-json --input-format stream-json --verbose'

  function live(startedAtMs: number, commandLine = ENGINE_CMD): { startedAtMs: number; commandLine: string } {
    return { startedAtMs, commandLine }
  }

  function seed(records: Array<{ pid: number; sessionId: string; startedAtMs: number; engine?: 'claude-code' | 'pi' }>): void {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'engine-processes.json'), JSON.stringify({ version: 1, processes: records }), 'utf8')
  }

  it('杀掉「还活着且创建时间与记录吻合」的遗留进程，并清掉台账文件', async () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    seed([
      { pid: 501, sessionId: 's1', startedAtMs: 1_000_000 },
      { pid: 502, sessionId: 's2', startedAtMs: 2_000_000 },
    ])
    const killTree = vi.fn()

    const result = await ledger.sweepStaleEngineProcesses({
      platform: 'win32',
      readProcessInfo: async () => new Map([[501, live(1_000_300)], [502, live(2_600_000)]]),
      killTree,
    })

    // 502 的创建时间差了 10 分钟：pid 已被复用，不能碰
    expect(killTree.mock.calls).toEqual([[501]])
    expect(result).toEqual({ swept: 1, skipped: 1 })
    expect(JSON.parse(readFileSync(join(dir, 'engine-processes.json'), 'utf8')).processes).toEqual([])
  })

  it('创建时间吻合但命令行不是引擎（pid 被复用）时也不杀', async () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    seed([{ pid: 511, sessionId: 's1', startedAtMs: 1_000_000 }])
    const killTree = vi.fn()

    const result = await ledger.sweepStaleEngineProcesses({
      platform: 'win32',
      readProcessInfo: async () => new Map([[511, live(1_000_100, 'C:\\Windows\\explorer.exe')]]),
      killTree,
    })

    expect(killTree).not.toHaveBeenCalled()
    expect(result).toEqual({ swept: 0, skipped: 1 })
  })

  it('读不到命令行时保守跳过（宁可留孤儿也不误杀）', async () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    seed([{ pid: 512, sessionId: 's1', startedAtMs: 1_000_000 }])
    const killTree = vi.fn()

    const result = await ledger.sweepStaleEngineProcesses({
      platform: 'win32',
      readProcessInfo: async () => new Map([[512, live(1_000_100, '')]]),
      killTree,
    })

    expect(killTree).not.toHaveBeenCalled()
    expect(result).toEqual({ swept: 0, skipped: 1 })
  })

  it('进程已退出（查不到存活信息）时不杀', async () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    seed([{ pid: 601, sessionId: 's1', startedAtMs: 1_000_000 }])
    const killTree = vi.fn()

    const result = await ledger.sweepStaleEngineProcesses({
      platform: 'win32',
      readProcessInfo: async () => new Map<number, never>(),
      killTree,
    })

    expect(killTree).not.toHaveBeenCalled()
    expect(result).toEqual({ swept: 0, skipped: 0 })
  })

  it('永不杀自己', async () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    seed([{ pid: process.pid, sessionId: 'self', startedAtMs: Date.now() }])
    const killTree = vi.fn()

    await ledger.sweepStaleEngineProcesses({
      platform: 'win32',
      readProcessInfo: async () => new Map([[process.pid, live(Date.now())]]),
      killTree,
    })

    expect(killTree).not.toHaveBeenCalled()
  })

  it('台账损坏 / 不存在时静默放行，不阻塞启动', async () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'engine-processes.json'), '{ not json', 'utf8')
    const killTree = vi.fn()
    const readProcessInfo = vi.fn(async () => new Map<number, never>())

    await expect(ledger.sweepStaleEngineProcesses({ readProcessInfo, killTree })).resolves.toEqual({ swept: 0, skipped: 0 })
    expect(readProcessInfo).not.toHaveBeenCalled()
    expect(killTree).not.toHaveBeenCalled()
  })

  it('没有台账文件时不调用进程枚举（正常退出的启动零成本）', async () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    const readProcessInfo = vi.fn(async () => new Map<number, never>())

    await ledger.sweepStaleEngineProcesses({ platform: 'win32', readProcessInfo, killTree: vi.fn() })

    expect(readProcessInfo).not.toHaveBeenCalled()
  })

  it('没有可用进程枚举的平台（如 freebsd）保留台账、不杀也不清', async () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    seed([{ pid: 521, sessionId: 's1', startedAtMs: 1_000_000 }])
    const killTree = vi.fn()
    const readProcessInfo = vi.fn(async () => new Map<number, never>())

    const result = await ledger.sweepStaleEngineProcesses({
      platform: 'freebsd',
      readProcessInfo,
      killTree,
    })

    expect(result).toEqual({ swept: 0, skipped: 0 })
    expect(readProcessInfo).not.toHaveBeenCalled()
    expect(killTree).not.toHaveBeenCalled()
    // 记录必须还在：否则 macOS/Linux 上的孤儿永远失去线索
    const onDisk = JSON.parse(readFileSync(join(dir, 'engine-processes.json'), 'utf8'))
    expect(onDisk.processes.map((r: { pid: number }) => r.pid)).toEqual([521])
  })

  it('按记录的引擎类型选指纹：pi 会话认 --mode rpc', async () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    seed([
      { pid: 531, sessionId: 's1', startedAtMs: 1_000_000, engine: 'pi' },
      { pid: 532, sessionId: 's2', startedAtMs: 1_000_000 },
    ])
    const killTree = vi.fn()

    const result = await ledger.sweepStaleEngineProcesses({
      platform: 'win32',
      readProcessInfo: async () => new Map([
        [531, live(1_000_100, 'node /app/cli.js --mode rpc --provider openai')],
        // 老记录没有 engine 字段：按 claude-code 处理，pi 的命令行对不上，不能杀
        [532, live(1_000_100, 'node /app/cli.js --mode rpc --provider openai')],
      ]),
      killTree,
    })

    expect(killTree.mock.calls).toEqual([[531]])
    expect(result).toEqual({ swept: 1, skipped: 1 })
  })

  it('一次枚举覆盖所有记录（不按 pid 逐个起 powershell）', async () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    seed([
      { pid: 701, sessionId: 's1', startedAtMs: 1_000_000 },
      { pid: 702, sessionId: 's2', startedAtMs: 1_000_000 },
      { pid: 703, sessionId: 's3', startedAtMs: 1_000_000 },
    ])
    const readProcessInfo = vi.fn(async (_pids: number[]) => new Map<number, never>())

    await ledger.sweepStaleEngineProcesses({ platform: 'win32', readProcessInfo, killTree: vi.fn() })

    expect(readProcessInfo).toHaveBeenCalledTimes(1)
    expect(readProcessInfo.mock.calls[0][0]).toEqual([701, 702, 703])
  })
})

describe('同步退出兜底', () => {
  it('process exit 时同步杀掉台账里剩余进程（before-quit 没跑到的路径）', () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    ledger.recordEngineProcess({ pid: 801, sessionId: 's1', startedAtMs: 1 })
    ledger.recordEngineProcess({ pid: 802, sessionId: 's2', startedAtMs: 2 })

    const handler = ledger.installEngineProcessExitGuard()

    expect(typeof handler).toBe('function')
    expect(spawned.spawnSync).not.toHaveBeenCalled()
    if (!isWin32) expect(processKillSpy).not.toHaveBeenCalled()

    handler()

    const killed = getKilledPids()
    expect(killed).toContain(801)
    expect(killed).toContain(802)
  })

  it('杀失败的进程记录必须留在磁盘上（下次启动再收）', () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    ledger.recordEngineProcess({ pid: 803, sessionId: 's1', startedAtMs: 1 })
    if (isWin32) {
      spawned.spawnSync.mockReturnValueOnce({ status: 1 })
    } else {
      processKillSpy.mockImplementationOnce(() => { throw new Error('EPERM') })
    }
    const handler = ledger.installEngineProcessExitGuard()

    handler()

    expect(ledger.listEngineProcesses().map(r => r.pid)).toEqual([803])
    const onDisk = JSON.parse(readFileSync(join(dir, 'engine-processes.json'), 'utf8'))
    expect(onDisk.processes.map((r: { pid: number }) => r.pid)).toEqual([803])
  })

  it('重复安装只注册一次（main 里多处调用不会重复杀）', () => {
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: false })
    const first = ledger.installEngineProcessExitGuard()
    const second = ledger.installEngineProcessExitGuard()

    expect(second).toBe(first)
  })
})

describe('ps etime 解析', () => {
  it('三种形状都换算成毫秒', () => {
    expect(ledger.parsePosixElapsedMs('05:23')).toBe((5 * 60 + 23) * 1000)
    expect(ledger.parsePosixElapsedMs('01:05:23')).toBe((3600 + 5 * 60 + 23) * 1000)
    expect(ledger.parsePosixElapsedMs('2-01:05:23')).toBe(((2 * 24 + 1) * 3600 + 5 * 60 + 23) * 1000)
  })

  it('非法输入返回 null（整行跳过，不瞎猜）', () => {
    expect(ledger.parsePosixElapsedMs('')).toBeNull()
    expect(ledger.parsePosixElapsedMs('n/a')).toBeNull()
  })
})

describe('看门狗接线', () => {
  it('启用看门狗时，登记 / 注销按同样顺序下发 pid', () => {
    const child = {
      stdin: { write: vi.fn(), end: vi.fn(), on: vi.fn() },
      on: vi.fn(),
      unref: vi.fn(),
    }
    spawned.spawn.mockReturnValue(child)
    ledger.configureEngineProcessLedger({ dir, enableWatchdog: true })

    ledger.recordEngineProcess({ pid: 901, sessionId: 's1', startedAtMs: 1 })
    ledger.forgetEngineProcess(901)

    const messages = child.stdin.write.mock.calls.map(c => String(c[0]))
    expect(messages).toEqual(['+901\n', '-901\n'])
  })
})
