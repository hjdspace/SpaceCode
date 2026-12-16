import { spawn, type ChildProcess } from 'child_process'
import { warn } from '../infra/logger'

/**
 * 引擎看门狗 —— 主进程被硬杀时的现场收尾。
 *
 * Windows 上父进程死亡不会带走子进程：崩溃 / 任务管理器「结束任务」都轮不到
 * before-quit，进程池里每个会话的 CLI 就变成孤儿（实测一次漏 11 个、约 1.2GB）。
 * 内核级正解是 Job Object（KILL_ON_JOB_CLOSE），但 Electron/Node 没有暴露，
 * 要引原生模块；这里用一个常驻的极小子进程拿到同样的实际效果：
 *
 *   - 主进程每次 spawn 引擎子进程就登记一次（stdin 写 `+pid`），退出/挂起时注销（`-pid`）；
 *   - 主进程无论怎么死，它的管道写端都会被系统关闭，看门狗立刻读到 EOF；
 *   - 收到 EOF 就 `taskkill /F /T` 掉所有登记过的 pid（连 MCP / 浏览器子进程一起），
 *     然后自己退出。
 *
 * 看门狗本身被杀（例如有人按树杀）时孤儿仍可能漏掉 —— 那一层由启动清扫
 * （engineProcessLedger.sweepStaleEngineProcesses）兜底，两者是互补而非重复。
 */

/**
 * 内联脚本：不依赖构建产物，也不占一个独立文件（打包后路径会变）。
 * 只用 Node 内置模块，Electron 以 ELECTRON_RUN_AS_NODE 跑它。
 */
const WATCHDOG_SCRIPT = `
const { spawnSync } = require('child_process')
const pids = new Set()
let buf = ''

function killAll() {
  for (const pid of pids) {
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true, timeout: 5000 })
      } else {
        process.kill(pid, 'SIGKILL')
      }
    } catch (e) {}
  }
  pids.clear()
}

process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buf += chunk
  let idx
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim()
    buf = buf.slice(idx + 1)
    if (!line) continue
    const pid = Number(line.slice(1))
    if (!Number.isInteger(pid) || pid <= 0) continue
    if (line[0] === '+') pids.add(pid)
    else if (line[0] === '-') pids.delete(pid)
  }
})

const done = () => { killAll(); process.exit(0) }
process.stdin.on('end', done)
process.stdin.on('close', done)
process.stdin.on('error', done)
process.stdin.resume()
`

/** 当前看门狗进程；null = 还没起（或已关停）。 */
let watchdog: ChildProcess | null = null
/** 已登记给看门狗的 pid（用于幂等：重复登记不重复写）。 */
const tracked = new Set<number>()

function ensureWatchdog(): ChildProcess | null {
  if (watchdog) return watchdog
  try {
    const child = spawn(process.execPath, ['-e', WATCHDOG_SCRIPT], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true,
      // 不做进程组组长：看门狗要能在父进程消失后独立完成收尾再退出
      detached: false,
    })
    child.on('error', (err) => {
      warn('EngineWatchdog', `Watchdog failed | ${String(err)}`)
      if (watchdog === child) watchdog = null
    })
    child.stdin?.on('error', () => {
      // 看门狗提前退出时写管道会 EPIPE：兜底链路不该把主进程带崩
    })
    child.unref()
    // 管道同样不能把主进程的事件循环钉住（否则漏掉 dispose 的退出路径会被拖住）
    ;(child.stdin as unknown as { unref?: () => void } | null)?.unref?.()
    watchdog = child
    return child
  } catch (err) {
    warn('EngineWatchdog', `Failed to spawn watchdog | ${String(err)}`)
    watchdog = null
    return null
  }
}

/** 登记一个引擎子进程；看门狗进程按需懒启动。 */
export function addWatchdogPid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return
  if (tracked.has(pid)) return
  const child = ensureWatchdog()
  if (!child) return
  tracked.add(pid)
  try {
    child.stdin?.write(`+${pid}\n`)
  } catch {
    // 写失败的场景由启动清扫兜底
  }
}

/** 注销：进程已经退出/被挂起，不该再被看门狗重复杀。 */
export function removeWatchdogPid(pid: number | null | undefined): void {
  if (!pid || !tracked.delete(pid)) return
  try {
    watchdog?.stdin?.write(`-${pid}\n`)
  } catch {
    // 同上
  }
}

/** 关停看门狗：结束 stdin 让它自行退出（它会先清一遍剩余 pid）。 */
export function disposeEngineWatchdog(): void {
  const child = watchdog
  watchdog = null
  tracked.clear()
  if (!child) return
  try {
    child.stdin?.end()
  } catch {
    // 已经退出
  }
}

/** 测试用：丢弃状态，不影响真实子进程。 */
export function resetEngineWatchdogForTesting(): void {
  watchdog = null
  tracked.clear()
}
