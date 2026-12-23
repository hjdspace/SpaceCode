import { randomUUID } from 'crypto'
import { readCronTasks, updateLastFired, disableCronTask } from './cronFileStore'
import { appendRun, updateRun, cleanupStaleRuns } from './taskRunLogger'
import { cronMatches } from './cronParser'
import { buildExecutionPrompt } from '@/lib/cronPrompt'
import { CRON_INACTIVITY_TIMEOUT_MS } from '@/shared/cronErrors'
import type { CronTask } from './cronFileStore'
import type { TaskRun } from './taskRunLogger'

export interface CronExecOptions {
  model?: string
  effort?: string
  agent?: string
  permissionMode?: string
}

/**
 * 执行身份与控制通道。
 * sessionId 由调度器生成而非执行器内部生成：超时那一侧也要能把执行记录
 * 关联到已经出现在会话列表里的那次运行。
 */
export interface CronRunContext {
  runId: string
  taskId: string
  taskName: string
  sessionId: string
  /** 手动「立即执行」把新会话切到前台；定时触发只入列，不打断当前会话 */
  activate: boolean
  signal: AbortSignal
  /**
   * 执行器收到该会话的引擎事件时调用：刷新空闲超时。
   * 任务按「连续无活动」判超时，长任务只要引擎还在产出事件就不会被误杀。
   */
  reportActivity?: () => void
}

/**
 * 执行器从引擎拿到的 agent 回执。applied 为 null 表示引擎不上报（如 claude-code），
 * 界面只在明确为 false 时才提示「未生效」。
 */
export interface CronAgentVerdict {
  agent: string
  applied: boolean | null
  extensionLoaded?: boolean
}

export interface CronRunResult {
  exitCode: number | null
  stdout: string
  stderr: string
  agent?: CronAgentVerdict
}

export interface CronSchedulerOptions {
  getProjectRoot: () => string | null
  runPrompt: (
    prompt: string,
    cwd: string,
    context: CronRunContext,
    options?: CronExecOptions,
  ) => Promise<CronRunResult>
  onTaskFired?: (run: TaskRun) => void
  onRunCompleted?: (run: TaskRun) => void
  /** 用户开关：开着才允许为定时任务阻止系统休眠（默认关，笔记本不接电源会更耗电） */
  keepAwakeEnabled?: () => boolean
  /** 持有 / 释放阻止系统休眠，主进程侧接 powerSaveBlocker */
  setKeepAwake?: (active: boolean) => void
}

/** 一个分钟的宽度：采样周期与单次任务的到点余量都用它 */
const MINUTE_MS = 60_000
/** 整分之后留一点余量再采样，避免和上一分钟的落盘抢同一毫秒 */
const TICK_OFFSET_MS = 250
/** 一轮采样正常只隔一分钟；间隔远超它说明系统睡过（或被整段挂起），期间调度点被跳过 */
const SLEPT_GAP_THRESHOLD_MS = 2 * MINUTE_MS
/**
 * 睡过去多久以内才值得补跑。补跑只补最近一个调度点，不按次数补 —— 睡 8 小时的
 * 每小时任务醒来跑 8 遍没有意义。超过这个窗口的调度点已经过时：早上醒来再跑
 * 凌晨的报表不如不跑，一次性任务也不该在几天后被翻出来。
 */
const MISSED_RUN_GRACE_MS = 12 * 60 * MINUTE_MS

/** 正在执行的任务的控制柄：唤醒/解锁后重新计时，休眠期间不判超时 */
interface ActiveRunControl {
  suspend: () => void
  resume: () => void
  dispose: () => void
}

/**
 * cron 只有月/日没有年份语义，「单次」与「延后生效」必须由窗口补齐。
 * 不带窗口的老任务一律 active，行为与字段上线前一致。
 */
export function checkScheduleWindow(
  task: CronTask,
  now: Date,
): 'active' | 'pending' | 'expired' {
  const nowMs = now.getTime()
  // 单次的 startsAt 就是它唯一的时刻，整个那一分钟都算到点 —— 秒级判过期会让
  // 21:55:30 的采样把 21:55:00 的任务判成 expired，一次没跑就被禁用
  const onceDeadline = task.recurring === false && task.startsAt !== undefined
    ? task.startsAt + MINUTE_MS - 1
    : undefined
  const endsAt = task.endsAt ?? onceDeadline
  if (endsAt && nowMs > endsAt) return 'expired'
  if (task.startsAt && nowMs < task.startsAt) return 'pending'
  return 'active'
}

/**
 * 在 (fromMs, toMs] 里找最近一个该触发却被睡过去的调度点，按分钟粒度倒序扫。
 *
 * 只在系统刚睡醒的那一轮采样调用：正常 tick 的 from 与 to 只隔一分钟，永远走不到这里。
 * 返回的是最近一次而不是每次，所以「睡过 8 个整点」只补跑一次。
 */
export function findLastMissedMatch(task: CronTask, fromMs: number, toMs: number): number | null {
  const earliest = Math.max(fromMs, toMs - MISSED_RUN_GRACE_MS)
  for (let at = Math.floor(toMs / MINUTE_MS) * MINUTE_MS; at > earliest; at -= MINUTE_MS) {
    const atDate = new Date(at)
    // 窗口按「那个时刻」判：窗口结束后才醒来的任务当年确实该跑
    if (checkScheduleWindow(task, atDate) !== 'active') continue
    if (cronMatches(task.cron, atDate)) return at
  }
  return null
}

export class CronScheduler {
  private timer: ReturnType<typeof setTimeout> | null = null
  private runningTasks = new Set<string>()
  private firedMinuteKeys = new Set<string>()
  private activeRuns = new Map<string, ActiveRunControl>()
  private options: CronSchedulerOptions
  /** 上一轮采样时刻：与当前时刻差得离谱就说明系统睡过，睡过去的那段要补跑 */
  private lastTickAt: number | null = null
  /** 最近一次读到的任务表，供执行开始/结束时就地重算是否该持有唤醒 */
  private knownTasks: CronTask[] = []

  constructor(options: CronSchedulerOptions) {
    this.options = options
  }

  start(): void {
    if (this.timer) return
    const projectRoot = this.options.getProjectRoot()
    if (projectRoot) {
      cleanupStaleRuns(projectRoot).catch(() => {})
    }
    void this.tick().catch(() => {})
    this.scheduleNextTick()
  }

  /**
   * 每轮之后重新对齐到下一个整分。setInterval 的回调只会一次比一次晚，累计漂移
   * 跨过某个分钟边界时，那一分钟到点的任务就再也不会被采样到 —— 表现是任务凭空不跑。
   */
  private scheduleNextTick(): void {
    const now = new Date()
    const intoMinuteMs = now.getSeconds() * 1000 + now.getMilliseconds()
    const delay = MINUTE_MS - intoMinuteMs + TICK_OFFSET_MS
    this.timer = setTimeout(() => {
      void this.tick().catch(() => {}).finally(() => this.scheduleNextTick())
    }, delay)
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer)
      this.timer = null
    }
    for (const run of this.activeRuns.values()) run.dispose()
    this.activeRuns.clear()
    this.runningTasks.clear()
    this.firedMinuteKeys.clear()
    this.lastTickAt = null
    // 调度器已经不在了，没人会再来重算 —— 必须无条件释放，否则应用退出后机器再也不会睡
    this.options.setKeepAwake?.(false)
  }

  /**
   * 重算「现在该不该阻止系统休眠」：用户开关打开，且还有启用的任务或正在跑的任务。
   * 任务全部禁用/删除后必须释放，否则这台机器再也不会自动睡眠。
   */
  private syncKeepAwake(): void {
    const active = this.options.keepAwakeEnabled?.() === true
      && (this.activeRuns.size > 0 || this.knownTasks.some(task => task.enabled !== false))
    this.options.setKeepAwake?.(active)
  }

  /**
   * 系统即将休眠：冻结空闲超时判定。
   * Windows 休眠会暂停定时器，醒来时到点的定时器会立刻触发 —— 不拦住就会把
   * 一个只是随机器一起睡了一觉的任务在唤醒瞬间误杀。
   */
  notifySuspend(): void {
    for (const run of this.activeRuns.values()) run.suspend()
  }

  /** 系统唤醒/解锁：给仍在跑的任务一整段新的空闲窗口，等引擎恢复产出 */
  notifyResume(): void {
    for (const run of this.activeRuns.values()) run.resume()
  }

  private async tick(): Promise<void> {
    const projectRoot = this.options.getProjectRoot()
    if (!projectRoot) return

    const now = new Date()
    const prevTickAt = this.lastTickAt
    this.lastTickAt = now.getTime()
    // 上一轮采样隔了远不止一分钟 = 系统睡过（setTimeout 在休眠期间不走），
    // 睡过去的那段时间里的调度点全被跳过了，醒来要补最近一次
    const sleptFrom = prevTickAt !== null && this.lastTickAt - prevTickAt > SLEPT_GAP_THRESHOLD_MS
      ? prevTickAt
      : null

    const minuteKey = (taskId: string) =>
      `${taskId}:${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}T${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`

    let tasks: CronTask[]
    try {
      tasks = await readCronTasks(projectRoot)
    } catch {
      return
    }
    this.knownTasks = tasks
    this.syncKeepAwake()

    for (const task of tasks) {
      if (task.enabled === false) continue
      if (this.runningTasks.has(task.id)) continue
      const key = minuteKey(task.id)
      if (this.firedMinuteKeys.has(key)) continue
      if (task.lastFiredAt) {
        const lastFired = new Date(task.lastFiredAt)
        if (
          lastFired.getFullYear() === now.getFullYear() &&
          lastFired.getMonth() === now.getMonth() &&
          lastFired.getDate() === now.getDate() &&
          lastFired.getHours() === now.getHours() &&
          lastFired.getMinutes() === now.getMinutes()
        ) continue
      }
      const gate = checkScheduleWindow(task, now)
      if (gate === 'pending') continue
      const matchesNow = gate === 'active' && cronMatches(task.cron, now)
      // 睡醒补跑：只补最近一次调度点，且不能早于上次已触发的时刻
      const missedAt = !matchesNow && sleptFrom !== null
        ? findLastMissedMatch(task, Math.max(sleptFrom, task.lastFiredAt ?? 0), now.getTime())
        : null
      if (gate === 'expired' && missedAt === null) {
        // 过期即落盘禁用：列表显示「已禁用」，而不是永远算不出下次执行时间
        await disableCronTask(task.id, projectRoot)
        continue
      }
      if (!matchesNow && missedAt === null) continue

      this.firedMinuteKeys.add(key)
      this.executeTask(task, projectRoot).catch(() => {})
    }

    const currentMinute = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}T${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
    for (const key of this.firedMinuteKeys) {
      if (!key.endsWith(currentMinute)) {
        this.firedMinuteKeys.delete(key)
      }
    }
  }

  async executeTask(
    task: CronTask,
    projectRoot: string,
    execOptions?: { activate?: boolean },
  ): Promise<TaskRun> {
    const runId = randomUUID().replace(/-/g, '').slice(0, 8)
    const run: TaskRun = {
      id: runId,
      taskId: task.id,
      taskName: task.name || task.cron,
      startedAt: new Date().toISOString(),
      status: 'running',
      prompt: task.prompt,
      sessionId: randomUUID(),
    }

    this.runningTasks.add(task.id)
    await updateLastFired(task.id, Date.now(), projectRoot)
    await appendRun(run, projectRoot)
    this.options.onTaskFired?.(run)

    const controller = new AbortController()
    let timeoutTimer: ReturnType<typeof setTimeout> | null = null
    let suspended = false
    let resolveTimeout: (value: null) => void = () => {}

    const armInactivityTimer = () => {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      timeoutTimer = setTimeout(() => {
        // 休眠期间（唤醒事件还没派发到）到点的定时器不能直接判超时，等唤醒后重新计时
        if (suspended) {
          armInactivityTimer()
          return
        }
        // 先让竞速落定为超时，再中断执行器：执行器收到 abort 会立刻自行收口，
        // 反过来会让这次执行被记成 failed 而不是 timeout。
        resolveTimeout(null)
        controller.abort()
      }, CRON_INACTIVITY_TIMEOUT_MS)
    }

    this.activeRuns.set(runId, {
      suspend: () => { suspended = true },
      resume: () => {
        suspended = false
        armInactivityTimer()
      },
      dispose: () => {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer)
          timeoutTimer = null
        }
      },
    })
    // 手动「立即执行」可以跑一个已禁用的任务：跑着就仍然要保持唤醒
    this.syncKeepAwake()

    try {
      const timeoutPromise = new Promise<null>((resolve) => {
        resolveTimeout = resolve
        armInactivityTimer()
      })

      const result = await Promise.race([
        this.options.runPrompt(
          buildExecutionPrompt(task.prompt, task.attachments),
          task.workspace || projectRoot,
          {
            runId,
            taskId: task.id,
            taskName: run.taskName,
            sessionId: run.sessionId as string,
            activate: execOptions?.activate === true,
            signal: controller.signal,
            reportActivity: armInactivityTimer,
          },
          { model: task.model, effort: task.effort, agent: task.agent, permissionMode: task.permissionMode },
        ),
        timeoutPromise,
      ])

      const completedRun: Partial<TaskRun> = result === null
        ? {
            completedAt: new Date().toISOString(),
            status: 'timeout',
            error: 'Execution timeout',
            durationMs: Date.now() - new Date(run.startedAt).getTime(),
          }
        : {
            completedAt: new Date().toISOString(),
            status: result.exitCode === 0 ? 'completed' : 'failed',
            output: result.stdout.slice(0, 5000),
            error: result.stderr ? result.stderr.slice(0, 2000) : undefined,
            durationMs: Date.now() - new Date(run.startedAt).getTime(),
            // agent 是否真的落到会话上不改变任务成败，只作为独立事实记录 (#56)
            ...(result.agent ? {
              agent: result.agent.agent,
              agentApplied: result.agent.applied,
              agentExtensionLoaded: result.agent.extensionLoaded,
            } : {}),
          }

      await updateRun(runId, completedRun, projectRoot)
      Object.assign(run, completedRun)
    } catch (err) {
      const failedRun: Partial<TaskRun> = {
        completedAt: new Date().toISOString(),
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
        durationMs: Date.now() - new Date(run.startedAt).getTime(),
      }
      await updateRun(runId, failedRun, projectRoot)
      Object.assign(run, failedRun)
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer)
      this.activeRuns.delete(runId)
      this.runningTasks.delete(task.id)
      // 单次任务跑完就结束，成败都一样；放在 finally 才不会被收尾改写执行结果
      if (!task.recurring) {
        await disableCronTask(task.id, projectRoot)
        this.knownTasks = this.knownTasks.map(t => t.id === task.id ? { ...t, enabled: false } : t)
      }
      this.syncKeepAwake()
      this.options.onRunCompleted?.(run)
    }

    return run
  }
}
