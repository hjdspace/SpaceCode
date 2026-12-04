/**
 * 队友 DM 的空闲挂起调度（PA-08 #137）。
 *
 * DM 的引擎进程按需 spawn：首次发消息才起，空闲达到常量阈值后挂起（进程
 * 停止但 engineSessionId 与转录保留，下次发送自动 resume），切换队友时
 * 立即挂起空闲的那条。忙判定（isBusy，轮次进行中）由调用方注入 —— 挂起
 * 一个正在出活的进程会砍掉流式回复；轮次收尾后计时从收尾那一刻重新起算。
 *
 * 与主进程预热回收（claudeCodeProcessPool 的 sweepWarmedSessions）同一
 * 模式：注册表 + 周期 sweep，只在有追踪对象时占住一个 timer。
 */
/** 默认 sweep 周期；挂起判定精度 = 一个 sweep 周期。 */
const SWEEP_INTERVAL_MS = 15_000

/**
 * 空闲挂起阈值（PA-08 #137）：DM 引擎进程空闲达到该时长后挂起（进程停止、
 * 上下文与 engineSessionId 保留，下次发送自动 resume）。常量阈值，刻意
 * 不开放配置（与主进程预热回收 WARM_IDLE_RECYCLE_MS 同一口径）。
 */
export const DM_IDLE_SUSPEND_MS = 10 * 60_000

export interface TeammateDmIdleSuspendOptions {
  /** 空闲阈值；缺省用常量 DM_IDLE_SUSPEND_MS（PA-08：常量阈值，不开放配置）。 */
  idleMs?: number
  /** 该会话是否正有轮次在飞（不挂起）。 */
  isBusy: (sessionId: string) => boolean
  /** 挂起动作（engineGateway.suspendSession 一侧的渲染端入口）。 */
  suspend: (sessionId: string) => void
}

interface TrackedEntry {
  lastActivity: number
  busy: boolean
  /** 切换队友时想立即挂起、但轮次在飞：收尾后不再等空闲阈值，立即挂起。 */
  pendingSwitch: boolean
}

export interface TeammateDmIdleSuspend {
  /** 记录一次活动（消息发送、轮次收尾）并重置该会话的空闲计时。 */
  touch(sessionId: string): void
  /** 停止追踪：之后既不 sweep 挂起也不响应 suspendNow。 */
  release(sessionId: string): void
  /** 立即挂起（切换队友时用）；轮次在飞时留给 sweeper 收尾。 */
  suspendNow(sessionId: string): void
  /** 清空全部追踪并停掉 sweep timer（测试与应用卸载用）。 */
  dispose(): void
}

export function createTeammateDmIdleSuspend(
  options: TeammateDmIdleSuspendOptions,
): TeammateDmIdleSuspend {
  const idleMs = options.idleMs ?? DM_IDLE_SUSPEND_MS
  const tracked = new Map<string, TrackedEntry>()
  let sweepTimer: ReturnType<typeof setInterval> | null = null

  function ensureSweep(): void {
    if (sweepTimer) return
    sweepTimer = setInterval(sweep, SWEEP_INTERVAL_MS)
  }

  function stopSweepIfIdle(): void {
    if (tracked.size > 0 || !sweepTimer) return
    clearInterval(sweepTimer)
    sweepTimer = null
  }

  function sweep(): void {
    const now = Date.now()
    for (const [sessionId, entry] of Array.from(tracked.entries())) {
      if (options.isBusy(sessionId)) {
        // 轮次在飞：不挂起，并记住「上一刻在忙」，收尾时据此重置计时
        entry.busy = true
        continue
      }
      if (entry.busy) {
        // 轮次刚收尾：空闲从现在起算，不是从最后一条消息起算
        entry.busy = false
        entry.lastActivity = now
      }
      // 切换挂起被轮次挡过：收尾即挂，不再等空闲阈值（不并行泄漏进程）。
      // 放在 busy-transition 之外：轮次也可能在 suspendNow 与下个 tick 之间
      // 就收尾了（sweep 从未见过 busy=true），同样要立即挂起。
      if (entry.pendingSwitch) {
        tracked.delete(sessionId)
        options.suspend(sessionId)
        continue
      }
      if (now - entry.lastActivity < idleMs) continue
      tracked.delete(sessionId)
      options.suspend(sessionId)
    }
    stopSweepIfIdle()
  }

  return {
    touch(sessionId) {
      tracked.set(sessionId, {
        lastActivity: Date.now(),
        busy: options.isBusy(sessionId),
        pendingSwitch: false,
      })
      ensureSweep()
    },
    release(sessionId) {
      tracked.delete(sessionId)
      stopSweepIfIdle()
    },
    suspendNow(sessionId) {
      const entry = tracked.get(sessionId)
      if (!entry) return
      // 轮次在飞：不能砍掉流式回复 —— 记下意图，收尾后由 sweep 立即挂起
      if (options.isBusy(sessionId)) {
        entry.pendingSwitch = true
        return
      }
      tracked.delete(sessionId)
      options.suspend(sessionId)
      stopSweepIfIdle()
    },
    dispose() {
      tracked.clear()
      if (sweepTimer) {
        clearInterval(sweepTimer)
        sweepTimer = null
      }
    },
  }
}
