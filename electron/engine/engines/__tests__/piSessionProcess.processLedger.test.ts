// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { EventEmitter } from 'events'
import * as path from 'path'
import { PiSessionProcess } from '../PiSessionProcess'
import type { EngineSessionConfig } from '../types'
import { recordEngineProcess, forgetEngineProcess } from '../../engineProcessLedger'

/**
 * Pi 会话进程与引擎进程台账的接线。
 *
 * 台账是「上一次实例被强杀后遗留 CLI」的唯一线索（见 engineProcessLedger 的模块注释），
 * 而它只在 spawn 成功 / 进程收掉这两个时刻与 PiSessionProcess 相交。这四条线各自都会
 * 单独漏：漏登记 = 下次启动找不到这个孤儿；漏注销 = 下次启动按 pid 去杀一个已经不存在的
 * 进程（pid 还可能已换了主人）；漏清 pendingTools = 这条会话永远不 canSafelySuspend()，
 * 空闲回收对它彻底失效。
 *
 * 只 mock 台账本身与外部依赖（spawn / fs / electron / os / logger / killTree）；
 * 真实的启动、退出、挂起、kill 状态机全程跑。
 */

interface FakeChild {
  child: EventEmitter & { killed: boolean; pid: number }
  stdout: EventEmitter
  stderr: EventEmitter
  stdinWrite: ReturnType<typeof vi.fn>
  stdinEnd: ReturnType<typeof vi.fn>
  kill: ReturnType<typeof vi.fn>
}

interface SpawnCall {
  command: string
  args: string[]
  opts: { cwd: string; env: Record<string, string | undefined>; stdio: string[] }
}

const SRC_DIR = path.resolve(__dirname, '..')
const DEV_CLI = path.resolve(SRC_DIR, '..', '..', 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'cli.js')

const H = vi.hoisted(() => ({
  spawnCalls: [] as SpawnCall[],
  children: [] as FakeChild[],
  existing: new Set<string>(),
}))

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  const { EventEmitter: Emitter } = await import('events')
  return {
    ...actual,
    spawn: (command: string, args: string[], opts: SpawnCall['opts']) => {
      const child: any = new Emitter()
      child.stdout = new Emitter()
      child.stderr = new Emitter()
      child.stdin = { write: vi.fn(), end: vi.fn() }
      child.pid = 43000 + H.spawnCalls.length
      child.killed = false
      child.kill = vi.fn(() => true)
      H.spawnCalls.push({ command, args, opts })
      H.children.push({
        child,
        stdout: child.stdout,
        stderr: child.stderr,
        stdinWrite: child.stdin.write,
        stdinEnd: child.stdin.end,
        kill: child.kill,
      })
      return child
    },
  }
})

vi.mock('fs', () => ({
  existsSync: (p: unknown) => H.existing.has(String(p)),
  mkdirSync: vi.fn(),
  writeFileSync: vi.fn(),
  // 解析器靠包根 package.json 拿版本；不给版本号就会被判「无从核验」而拒绝起进程
  readFileSync: (p: unknown) => String(p).endsWith('package.json') ? '{"version":"1.3.0"}' : '{}',
}))

vi.mock('electron', () => ({
  app: { isPackaged: false, getAppPath: () => '/app/root', getPath: () => '/home/u' },
}))

vi.mock('os', () => ({ homedir: () => '/home/u' }))

vi.mock('../../../infra/logger', () => ({
  info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(),
}))

vi.mock('../../../session/engineChildProcess', () => ({
  killTree: vi.fn(),
  isProbableBunExecutable: vi.fn(() => false),
}))

vi.mock('../../engineProcessLedger', () => ({
  recordEngineProcess: vi.fn(),
  forgetEngineProcess: vi.fn(),
}))

const SESSION_ID = 'pi-ledger-0001'
const BASE: EngineSessionConfig = { cwd: '/ws', provider: 'anthropic', model: 'claude-sonnet-4' }

let open: PiSessionProcess[] = []

/** Runs start() through its 500 ms grace window on a faked clock. */
async function startUp(sessionId = SESSION_ID) {
  const proc = new PiSessionProcess(sessionId, BASE)
  open.push(proc)
  const starting = proc.start()
  await vi.advanceTimersByTimeAsync(500)
  await starting
  return { proc, child: H.children[H.children.length - 1] }
}

function feed(child: FakeChild, chunk: string): void {
  child.stdout.emit('data', Buffer.from(chunk, 'utf8'))
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers()
  H.spawnCalls = []
  H.children = []
  H.existing = new Set([DEV_CLI])
  open = []
})

afterEach(() => {
  for (const proc of open) {
    void proc.kill()
    proc.removeAllListeners()
  }
  open = []
  vi.useRealTimers()
})

describe('PiSessionProcess 与引擎进程台账', () => {
  it('spawn 成功后按 pi 引擎登记 pid 与 sessionId', async () => {
    const { child } = await startUp()

    expect(recordEngineProcess).toHaveBeenCalledTimes(1)
    expect(recordEngineProcess).toHaveBeenCalledWith({
      pid: child.child.pid,
      sessionId: SESSION_ID,
      startedAtMs: expect.any(Number),
      // 引擎种类决定清扫时的命令行指纹：错了就永远认不出这是自己拉起的进程
      engine: 'pi',
    })
  })

  it('进程 exit 时注销该 pid', async () => {
    const { child } = await startUp()
    vi.mocked(forgetEngineProcess).mockClear()

    child.child.emit('exit', 0, null)

    expect(vi.mocked(forgetEngineProcess).mock.calls[0][0]).toBe(child.child.pid)
  })

  it('挂起是主动收进程，不等异步 exit 就注销', async () => {
    const { proc, child } = await startUp()
    vi.mocked(forgetEngineProcess).mockClear()

    const suspending = proc.suspend()
    feed(child, JSON.stringify({ type: 'response', id: 'req_1', command: 'get_state', success: true, data: { sessionFile: '/home/u/s.jsonl' } }) + '\n')
    await suspending

    expect(vi.mocked(forgetEngineProcess).mock.calls[0][0]).toBe(child.child.pid)
    expect(proc.isRunning()).toBe(false)
  })

  it('kill 在拆进程树之前注销', async () => {
    const { proc, child } = await startUp()
    vi.mocked(forgetEngineProcess).mockClear()

    await proc.kill()

    expect(vi.mocked(forgetEngineProcess).mock.calls[0][0]).toBe(child.child.pid)
  })

  it('exit 清空在飞工具账 —— 否则这条会话永远 canSafelySuspend()=false', async () => {
    const { proc, child } = await startUp()
    feed(child, JSON.stringify({ type: 'tool_execution_start', toolCallId: 'tc-1', toolName: 'Bash', args: {} }) + '\n')
    expect(proc.getPendingToolCount()).toBe(1)
    expect(proc.canSafelySuspend()).toBe(false)

    child.child.emit('exit', 1, null)

    // 进程没了，工具的结果不可能再回来；留着它就等于把空闲回收永久关掉
    expect(proc.getPendingToolCount()).toBe(0)
    expect(proc.canSafelySuspend()).toBe(true)
  })
})
