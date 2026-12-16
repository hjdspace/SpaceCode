import { execFile, spawnSync, type ExecFileException } from 'child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { info, warn } from '../infra/logger'
import {
  addWatchdogPid,
  disposeEngineWatchdog,
  removeWatchdogPid,
  resetEngineWatchdogForTesting,
} from './engineProcessWatchdog'

/**
 * 引擎子进程台账 —— 上一次实例被强杀后遗留 CLI 进程的清扫依据。
 *
 * 为什么需要它：退出清理只挂在 `before-quit`（main.ts 的 claudeCodePool.killAll），
 * 而崩溃 / 任务管理器「结束任务」根本走不到那里；Windows 上父进程死亡也不会带走
 * 子进程，于是每个会话的 CLI（100–300MB，还各自带着 MCP 子进程）就地变成孤儿。
 * 实测一次异常退出漏 11 个、约 1.2GB，第二天重开应用后仍然常驻。
 *
 * 台账做两件事：
 *   1. spawn 成功就记下 pid + 时刻，进程退出/挂起即注销；写盘合并成一次。
 *   2. 下次启动（窗口出来之后异步）清场：只杀「pid 还活着、创建时间与记录吻合、
 *      命令行确实是引擎」的进程。pid 会被复用，三条同时对上才动手 —— 这是本模块
 *      唯一可能误伤用户的地方。
 */

export interface EngineProcessRecord {
  pid: number
  sessionId: string
  /** spawn 成功时刻（epoch ms）；用于在清扫时识别「这个 pid 已经换了主人」。 */
  startedAtMs: number
  /** 哪个引擎拉起的；决定清扫时的命令行指纹（老记录缺省按 claude-code 处理）。 */
  engine?: EngineKind
}

export type EngineKind = 'claude-code' | 'pi'

export interface EngineProcessLedgerOptions {
  dir: string
  /** 是否同时维护硬杀看门狗；默认仅 Windows 开启（孤儿问题的主场）。 */
  enableWatchdog?: boolean
}

export interface SweepDeps {
  /** 批量取「pid → 存活信息」；查不到 = 进程已退出。 */
  readProcessInfo?: (pids: number[]) => Promise<Map<number, LiveProcessInfo>>
  /** 杀整棵进程树；显式返回 false 表示失败（记录保留给下次启动再试）。 */
  killTree?: (pid: number) => boolean | void
  /** 默认 process.platform；非 Windows 没有可用的创建时刻来源，清扫直接跳过。 */
  platform?: NodeJS.Platform
}

/** 清扫时用来确认「这个 pid 还是我们拉起的那个引擎进程」的现场信息。 */
export interface LiveProcessInfo {
  startedAtMs: number
  commandLine: string
}

export interface SweepResult {
  swept: number
  skipped: number
}

const LEDGER_FILE = 'engine-processes.json'
const LEDGER_VERSION = 1
const WRITE_DEBOUNCE_MS = 200
/**
 * 记录时刻与进程真实创建时刻的允许偏差，超出即认定 pid 已被别的进程复用。
 * 记录发生在 spawn 成功之后（创建时刻只可能略早），所以 10s 足够宽松，
 * 又能在崩溃后立即重启时挡住「pid 刚被系统分给别的进程」这一小段窗口。
 */
const START_TIME_TOLERANCE_MS = 10_000

interface LedgerFile {
  version: number
  processes: EngineProcessRecord[]
}

let ledgerDir: string | null = null
let watchdogEnabled = false
const records = new Map<number, EngineProcessRecord>()
let writeTimer: ReturnType<typeof setTimeout> | null = null
let wroteOnce = false
let exitGuard: (() => void) | null = null
let exitGuardInstalled = false

/** 启用台账（main 启动时调用一次）。未启用时所有函数都是空操作。 */
export function configureEngineProcessLedger(options: EngineProcessLedgerOptions): void {
  ledgerDir = options.dir
  watchdogEnabled = options.enableWatchdog ?? process.platform === 'win32'
}

/**
 * spawn 成功后登记。同一 pid 重复登记按最后一次为准。
 *
 * 第一次登记同步落盘：应用刚起来就崩的话，防抖窗口里的记录会丢，
 * 而这时恰恰最可能整批漏孤儿（预热进程刚拉起还没跑满一轮）。
 */
export function recordEngineProcess(record: EngineProcessRecord): void {
  if (!ledgerDir || !Number.isInteger(record.pid) || record.pid <= 0) return
  records.set(record.pid, record)
  if (watchdogEnabled) addWatchdogPid(record.pid)
  if (!wroteOnce) {
    wroteOnce = true
    writeLedger()
    return
  }
  scheduleFlush()
}

/** 进程退出 / 被挂起后注销；pid 缺失（spawn 失败）时忽略。 */
export function forgetEngineProcess(pid: number | null | undefined): void {
  if (!ledgerDir || !pid) return
  if (!records.delete(pid)) return
  if (watchdogEnabled) removeWatchdogPid(pid)
  scheduleFlush()
}

export function listEngineProcesses(): EngineProcessRecord[] {
  return Array.from(records.values())
}

/** 同步落盘（退出链 / 测试用）：异步队列在进程随时可能结束时不可靠。 */
export function flushEngineProcessLedgerSync(): void {
  if (!ledgerDir) return
  clearWriteTimer()
  writeLedger()
}

/**
 * 启动清场：杀掉上一实例遗留的引擎进程。
 *
 * 调用点在窗口创建之后、且不 await（见 main.ts）：查询进程创建时刻要起一次
 * PowerShell，压在开窗路径上就是可见的启动延迟。候选名单在调用时同步定下，
 * 真正 kill 之前还会再确认该 pid 没有被本实例登记过 —— 两者合起来保证
 * 「预热刚拉起的进程」不会被当成熟人清掉。
 */
export async function sweepStaleEngineProcesses(deps: SweepDeps = {}): Promise<SweepResult> {
  if (!ledgerDir) return { swept: 0, skipped: 0 }

  const stale = readLedgerFile()
  if (stale.length === 0) {
    // 正常退出留下的空台账：零成本，连进程枚举都不做
    records.clear()
    return { swept: 0, skipped: 0 }
  }

  // 既没有 Win32 的 CIM、也没有 POSIX 的 ps：保留台账（宁可不清），别把记录白白抹掉
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') {
    warn('EngineLedger', `Skipping stale engine sweep: unsupported platform=${platform} | pending=${stale.length}`)
    return { swept: 0, skipped: 0 }
  }

  const candidates = stale.filter(record => record.pid !== process.pid && !records.has(record.pid))
  if (candidates.length === 0) {
    writeLedger()
    return { swept: 0, skipped: 0 }
  }

  const readProcessInfo = deps.readProcessInfo ?? defaultReadProcessInfo
  const killTree = deps.killTree ?? killProcessTreeSync

  let live: Map<number, LiveProcessInfo>
  try {
    live = await readProcessInfo(candidates.map(record => record.pid))
  } catch (err) {
    warn('EngineLedger', `Failed to read process info — skipping sweep | ${String(err)}`)
    return { swept: 0, skipped: 0 }
  }

  let swept = 0
  let skipped = 0
  const survivors: EngineProcessRecord[] = []
  for (const record of candidates) {
    const info = live.get(record.pid)
    if (!info) continue // 已经自己退出
    // 查询期间本实例可能刚好 spawn 出同一个 pid（极端巧合）：绝不动自己人
    if (records.has(record.pid)) {
      survivors.push(record)
      continue
    }
    if (!looksLikeOurEngineProcess(record, info)) {
      // pid 被系统复用给了别的进程：绝不能动
      skipped++
      warn('EngineLedger', `Skipping pid ${record.pid}: not the engine process we spawned (recorded=${record.startedAtMs} live=${info.startedAtMs})`)
      continue
    }
    if (killTree(record.pid) === false) {
      survivors.push(record)
      continue
    }
    swept++
  }

  if (swept > 0 || skipped > 0) {
    info('EngineLedger', `Swept stale engine processes | swept=${swept} | skipped=${skipped} | kept=${survivors.length}`)
  }
  // 只清掉磁盘遗留，本实例自己的 pid 必须留在台账里
  const kept = [...records.values(), ...survivors]
  records.clear()
  for (const record of kept) records.set(record.pid, record)
  writeLedger()
  return { swept, skipped }
}

/**
 * 同步退出兜底：`process.on('exit')` 是 before-quit 没跑成时最后能执行的钩子
 * （uncaughtException、app.exit()、显式 process.exit 都会到这里）。
 * 硬杀时本函数也不会执行 —— 那一层交给看门狗与下次启动清扫。
 *
 * 返回已注册的处理器本身，重复安装返回同一个实例。
 */
export function installEngineProcessExitGuard(): () => void {
  if (exitGuard) return exitGuard
  exitGuard = () => {
    // 退出钩子里只能同步：异步 taskkill 排不上队
    if (records.size > 0) {
      info('EngineLedger', `Killing engine processes on exit | count=${records.size}`)
      const survivors: EngineProcessRecord[] = []
      for (const record of records.values()) {
        if (killProcessTreeSync(record.pid) === false) survivors.push(record)
      }
      records.clear()
      // 杀失败的记录必须留在磁盘上，否则下次启动再也找不到它
      for (const record of survivors) records.set(record.pid, record)
      writeLedger()
    }
    if (watchdogEnabled) disposeEngineWatchdog()
  }
  if (!exitGuardInstalled) {
    exitGuardInstalled = true
    process.on('exit', exitGuard)
  }
  return exitGuard
}

/** 测试用：清空全部状态，不影响真实子进程。 */
export function resetEngineProcessLedgerForTesting(): void {
  clearWriteTimer()
  records.clear()
  ledgerDir = null
  watchdogEnabled = false
  wroteOnce = false
  if (exitGuard) {
    process.removeListener('exit', exitGuard)
    exitGuard = null
  }
  exitGuardInstalled = false
  resetEngineWatchdogForTesting()
}

/** 批量读取进程存活信息（Windows / CIM）。非 Windows 或查询失败返回空表 = 不清扫。 */
export function listWindowsProcessInfo(pids: readonly number[]): Promise<Map<number, LiveProcessInfo>> {
  const out = new Map<number, LiveProcessInfo>()
  if (process.platform !== 'win32' || pids.length === 0) return Promise.resolve(out)

  const filter = pids.map(pid => `ProcessId=${pid}`).join(' or ')
  // 用 \t 分隔：命令行里含空格，前两段之后剩余整体即命令行
  const script = `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { "$($_.ProcessId)\`t$(([datetimeoffset]$_.CreationDate).ToUnixTimeMilliseconds())\`t$($_.CommandLine)" }`

  // 异步起 powershell：启动清扫在开窗路径上，同步版会把主进程事件循环钉住 1~2s
  return new Promise(resolve => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout: 15_000 },
      (err: ExecFileException | null, stdout: string) => {
        if (err) {
          warn('EngineLedger', `Failed to list process info | ${String(err)}`)
          resolve(out)
          return
        }
        for (const line of String(stdout ?? '').split(/\r?\n/)) {
          const [pidText, msText, ...rest] = line.split('\t')
          const pid = Number(pidText)
          const ms = Number(msText)
          if (!Number.isInteger(pid) || !Number.isFinite(ms)) continue
          out.set(pid, { startedAtMs: ms, commandLine: rest.join('\t').trim() })
        }
        resolve(out)
      },
    )
  })
}

/**
 * 各引擎会话进程的命令行指纹：只靠 pid + 创建时间不够 —— 崩溃后很快重启时，
 * 系统可能已把同一个 pid 分给别的进程，必须再确认它确实是引擎。
 */
const ENGINE_COMMAND_MARKERS: Record<EngineKind, readonly string[]> = {
  // sessionProcess.buildArgs 对 Claude 引擎恒定带这两个参数
  'claude-code': ['--input-format stream-json', '--output-format stream-json'],
  // PiSessionProcess 恒定以 `--mode rpc` 起 pi CLI
  pi: ['--mode rpc'],
}

function looksLikeOurEngineProcess(record: EngineProcessRecord, info: LiveProcessInfo): boolean {
  if (Math.abs(info.startedAtMs - record.startedAtMs) > START_TIME_TOLERANCE_MS) return false
  // 读不到命令行（权限不足）时保守跳过，宁可留一个孤儿也不误杀
  if (!info.commandLine) return false
  const markers = ENGINE_COMMAND_MARKERS[record.engine ?? 'claude-code']
  return markers.every(marker => info.commandLine.includes(marker))
}

const defaultReadProcessInfo = (pids: number[]): Promise<Map<number, LiveProcessInfo>> =>
  process.platform === 'win32' ? listWindowsProcessInfo(pids) : listPosixProcessInfo(pids)

/**
 * 批量读取进程存活信息（POSIX / ps）。`etime` 是已运行时长，反向算出创建时刻；
 * 输出语言无关（不像 lstart 那样随 LC_TIME 变），macOS 与 Linux 都支持。
 */
export function listPosixProcessInfo(pids: readonly number[]): Promise<Map<number, LiveProcessInfo>> {
  const out = new Map<number, LiveProcessInfo>()
  if (pids.length === 0) return Promise.resolve(out)

  return new Promise(resolve => {
    execFile(
      'ps',
      ['-p', pids.join(','), '-o', 'pid=,etime=,args='],
      { encoding: 'utf8', timeout: 10_000 },
      (err: ExecFileException | null, stdout: string) => {
        if (err) {
          // ps 对已退出的 pid 会返回非零；stdout 里仍可能有其它行的结果
          if (!stdout) {
            warn('EngineLedger', `Failed to list process info | ${String(err)}`)
            resolve(out)
            return
          }
        }
        for (const line of String(stdout ?? '').split(/\r?\n/)) {
          const match = /^\s*(\d+)\s+(\S+)\s+(.*)$/.exec(line)
          if (!match) continue
          const pid = Number(match[1])
          const elapsedMs = parsePosixElapsedMs(match[2])
          if (!Number.isInteger(pid) || elapsedMs === null) continue
          out.set(pid, { startedAtMs: Date.now() - elapsedMs, commandLine: match[3].trim() })
        }
        resolve(out)
      },
    )
  })
}

/** `ps -o etime=` 的三种形状：MM:SS / HH:MM:SS / DD-HH:MM:SS → 毫秒。 */
export function parsePosixElapsedMs(text: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(text.trim())
  if (!match) return null
  const days = Number(match[1] ?? 0)
  const hours = Number(match[2] ?? 0)
  const minutes = Number(match[3])
  const seconds = Number(match[4])
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000
}

/** 同步杀整棵进程树；返回 false 表示明显失败（保留记录等下轮）。 */
function killProcessTreeSync(pid: number): boolean {
  try {
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5_000,
      })
      // 128 = 进程已经不在了，视为成功
      return result.status === 0 || result.status === 128
    }
    process.kill(pid, 'SIGKILL')
    return true
  } catch (err) {
    warn('EngineLedger', `Failed to kill engine process | pid=${pid} | ${String(err)}`)
    return false
  }
}

function readLedgerFile(): EngineProcessRecord[] {
  if (!ledgerDir) return []
  const file = join(ledgerDir, LEDGER_FILE)
  if (!existsSync(file)) return []
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as LedgerFile
    if (!Array.isArray(parsed?.processes)) return []
    return parsed.processes.filter(
      record => Number.isInteger(record?.pid) && record.pid > 0 && Number.isFinite(record?.startedAtMs),
    )
  } catch (err) {
    warn('EngineLedger', `Ledger file is unreadable — ignoring | ${String(err)}`)
    return []
  }
}

function writeLedger(extra: readonly EngineProcessRecord[] = []): void {
  if (!ledgerDir) return
  const file = join(ledgerDir, LEDGER_FILE)
  const tmp = `${file}.tmp`
  try {
    mkdirSync(ledgerDir, { recursive: true })
    const processes = [...records.values(), ...extra]
    const payload: LedgerFile = { version: LEDGER_VERSION, processes }
    // 先写临时文件再改名：硬杀恰好落在写窗口时，旧台账仍然完整可读
    writeFileSync(tmp, JSON.stringify(payload), 'utf8')
    renameSync(tmp, file)
  } catch (err) {
    warn('EngineLedger', `Failed to write ledger | ${String(err)}`)
  }
}

function scheduleFlush(): void {
  if (writeTimer) return
  writeTimer = setTimeout(() => {
    writeTimer = null
    writeLedger()
  }, WRITE_DEBOUNCE_MS)
  ;(writeTimer as unknown as { unref?: () => void })?.unref?.()
}

function clearWriteTimer(): void {
  if (!writeTimer) return
  clearTimeout(writeTimer)
  writeTimer = null
}
