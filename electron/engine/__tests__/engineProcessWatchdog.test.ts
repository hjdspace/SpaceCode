// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'events'

/**
 * 引擎看门狗 —— 主进程被硬杀（任务管理器结束任务 / 崩溃）时的现场收尾。
 *
 * Job Object 才是内核级的正解，但 Electron/Node 没有暴露，得引原生模块；
 * 这里用一个常驻的极小子进程达到同样的实际效果：主进程死了，它的 stdin 管道
 * 立刻 EOF，看门狗据此 taskkill /T 掉所有登记过的引擎进程树，然后退出。
 * 所以「登记 / 注销」的次数与顺序必须严格一一对应，否则会漏杀或多杀。
 */

const cpm = vi.hoisted(() => ({ spawn: vi.fn() }))
vi.mock('child_process', () => ({
  spawn: (...a: unknown[]) => cpm.spawn(...(a as [])),
  spawnSync: vi.fn(() => ({ status: 0 })),
}))
vi.mock('../../infra/logger', () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))

const watchdog = await import('../engineProcessWatchdog')

interface FakeChild extends EventEmitter {
  stdin: { write: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> }
  unref: ReturnType<typeof vi.fn>
  kill: ReturnType<typeof vi.fn>
  pid: number
}

function makeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild
  child.stdin = { write: vi.fn(), end: vi.fn(), on: vi.fn() } as unknown as FakeChild['stdin']
  child.unref = vi.fn()
  child.kill = vi.fn()
  child.pid = 9_001
  return child
}

let child: FakeChild

beforeEach(() => {
  vi.clearAllMocks()
  watchdog.resetEngineWatchdogForTesting()
  child = makeChild()
  cpm.spawn.mockReturnValue(child)
})

afterEach(() => {
  watchdog.resetEngineWatchdogForTesting()
})

function lines(): string[] {
  return child.stdin.write.mock.calls.map(c => String(c[0]))
}

describe('引擎看门狗', () => {
  it('第一次登记才起进程：以 ELECTRON_RUN_AS_NODE 跑内联脚本，不弹窗', () => {
    expect(cpm.spawn).not.toHaveBeenCalled()

    watchdog.addWatchdogPid(101)

    expect(cpm.spawn).toHaveBeenCalledTimes(1)
    const [command, args, options] = cpm.spawn.mock.calls[0]
    expect(command).toBe(process.execPath)
    expect(args[0]).toBe('-e')
    expect(String(args[1])).toContain('taskkill')
    expect(options.env.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(options.windowsHide).toBe(true)
    expect(options.detached).toBe(false)
    expect(lines()).toEqual(['+101\n'])
  })

  it('后续登记复用同一个看门狗进程', () => {
    watchdog.addWatchdogPid(101)
    watchdog.addWatchdogPid(202)

    expect(cpm.spawn).toHaveBeenCalledTimes(1)
    expect(lines()).toEqual(['+101\n', '+202\n'])
  })

  it('注销只发 -pid，不重启进程；未登记过的 pid 不发消息', () => {
    watchdog.addWatchdogPid(101)
    watchdog.removeWatchdogPid(101)
    watchdog.removeWatchdogPid(999)

    expect(cpm.spawn).toHaveBeenCalledTimes(1)
    expect(lines()).toEqual(['+101\n', '-101\n'])
  })

  it('先注销再登记同一个 pid 仍然成对', () => {
    watchdog.addWatchdogPid(101)
    watchdog.removeWatchdogPid(101)
    watchdog.addWatchdogPid(101)

    expect(lines()).toEqual(['+101\n', '-101\n', '+101\n'])
  })

  it('关停时结束 stdin 让看门狗自行退出；之后再登记会重新拉起', () => {
    watchdog.addWatchdogPid(101)
    watchdog.disposeEngineWatchdog()

    expect(child.stdin.end).toHaveBeenCalled()

    watchdog.addWatchdogPid(202)
    expect(cpm.spawn).toHaveBeenCalledTimes(2)
  })

  it('spawn 失败不把主进程带崩（看门狗只是兜底，不是前置条件）', () => {
    cpm.spawn.mockImplementation(() => {
      throw new Error('spawn EPERM')
    })

    expect(() => watchdog.addWatchdogPid(101)).not.toThrow()
    expect(lines()).toEqual([])
  })
})
