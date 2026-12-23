// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { CronScheduler, checkScheduleWindow, findLastMissedMatch } from '../cron/cronScheduler'
import type { CronRunContext } from '../cron/cronScheduler'
import { addCronTask, deleteCronTask, readCronTasks, updateCronTask, type CronTask } from '../cron/cronFileStore'
import { getTaskRuns } from '../cron/taskRunLogger'

function taskWith(extra: Partial<CronTask>): CronTask {
  return { id: 'a', cron: '0 9 5 10 *', prompt: 'p', createdAt: 0, ...extra }
}

describe('checkScheduleWindow', () => {
  it('不带窗口字段的老任务不受门控', () => {
    expect(checkScheduleWindow(taskWith({}), new Date(2026, 9, 5, 9, 0, 0))).toBe('active')
  })

  it('startsAt 未到给 pending，到点那一分钟给 active', () => {
    const startsAt = new Date(2026, 9, 5, 9, 0, 0).getTime()
    const task = taskWith({ startsAt })
    expect(checkScheduleWindow(task, new Date(2026, 9, 5, 8, 59, 0))).toBe('pending')
    expect(checkScheduleWindow(task, new Date(2026, 9, 5, 9, 0, 0))).toBe('active')
  })

  it('endsAt 已过给 expired', () => {
    const endsAt = new Date(2026, 9, 5, 23, 59, 59).getTime()
    expect(checkScheduleWindow(taskWith({ endsAt }), new Date(2026, 9, 6, 0, 0, 0))).toBe('expired')
  })

  it('单次的 startsAt 就是终点：过了判 expired，不会明年同一分钟再跑一次', () => {
    const startsAt = new Date(2026, 9, 7, 21, 55, 0).getTime()
    const task = taskWith({ recurring: false, startsAt })
    expect(checkScheduleWindow(task, new Date(2026, 9, 7, 21, 55, 30))).toBe('active')
    expect(checkScheduleWindow(task, new Date(2026, 9, 7, 21, 56, 0))).toBe('expired')
  })
})

describe('findLastMissedMatch', () => {
  it('返回睡过去的那段时间里最近的调度点', () => {
    const task = taskWith({ cron: '0 2 * * *' })
    const from = new Date(2026, 9, 5, 22, 0, 0).getTime()
    const to = new Date(2026, 9, 6, 8, 0, 30).getTime()
    expect(findLastMissedMatch(task, from, to)).toBe(new Date(2026, 9, 6, 2, 0, 0).getTime())
  })

  it('超出补偿窗口的调度点不再补跑', () => {
    const task = taskWith({ cron: '0 2 * * *' })
    const to = new Date(2026, 9, 6, 20, 30, 0).getTime()
    // 02:00 已经过去 18 小时，醒来再跑没有意义
    expect(findLastMissedMatch(task, to - 20 * 60 * 60 * 1000, to)).toBeNull()
  })

  it('起点之后（上次已触发之后）没有调度点时不补', () => {
    const task = taskWith({ cron: '0 2 * * *' })
    const from = new Date(2026, 9, 6, 2, 30, 0).getTime()
    const to = new Date(2026, 9, 6, 8, 0, 30).getTime()
    expect(findLastMissedMatch(task, from, to)).toBeNull()
  })
})

describe('CronScheduler 执行会话', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cron-session-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('sessionId 落到执行记录，并区分立即执行与定时触发的前台行为', async () => {
    const contexts: CronRunContext[] = []
    const scheduler = new CronScheduler({
      getProjectRoot: () => root,
      runPrompt: (_prompt, _cwd, context) => {
        contexts.push(context)
        return Promise.resolve({ exitCode: 0, stdout: 'ok', stderr: '' })
      },
    })
    const task = await addCronTask(
      { cron: '0 9 * * *', prompt: 'p', recurring: true, name: 'nightly' },
      root,
    )

    const manual = await scheduler.executeTask(task, root, { activate: true })
    expect(manual.status).toBe('completed')
    expect(manual.sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(contexts[0].sessionId).toBe(manual.sessionId)
    expect(contexts[0].taskName).toBe('nightly')
    expect(contexts[0].activate).toBe(true)

    const auto = await scheduler.executeTask(task, root)
    expect(contexts[1].activate).toBe(false)
    expect(auto.sessionId).not.toBe(manual.sessionId)
  })

  it('单次任务跑完即禁用', async () => {
    const scheduler = new CronScheduler({
      getProjectRoot: () => root,
      runPrompt: () => Promise.resolve({ exitCode: 0, stdout: 'ok', stderr: '' }),
    })
    const task = await addCronTask({ cron: '55 21 7 10 *', prompt: 'p', recurring: false }, root)

    const run = await scheduler.executeTask(task, root)
    expect(run.status).toBe('completed')
    expect((await readCronTasks(root))[0].enabled).toBe(false)
  })

  it('收尾时任务已不在文件里，也不把成功的执行改成失败', async () => {
    const scheduler = new CronScheduler({
      getProjectRoot: () => root,
      runPrompt: () => Promise.resolve({ exitCode: 0, stdout: '你好', stderr: '' }),
    })
    const task = await addCronTask({ cron: '55 21 7 10 *', prompt: 'p', recurring: false }, root)
    // 引擎侧的调度器可能在这一轮跑完前就把单次任务删掉
    await deleteCronTask(task.id, root)

    const run = await scheduler.executeTask(task, root)
    expect(run.status).toBe('completed')
    expect(run.output).toBe('你好')
    expect(run.error).toBeUndefined()
  })

  it('agent 未生效不改变任务成败，但写进执行记录', async () => {
    const scheduler = new CronScheduler({
      getProjectRoot: () => root,
      runPrompt: () => Promise.resolve({
        exitCode: 0,
        stdout: 'ok',
        stderr: '',
        agent: { agent: 'reviewer', applied: false, extensionLoaded: false },
      }),
    })
    const task = await addCronTask({ cron: '0 9 * * *', prompt: 'p', recurring: true }, root)

    const run = await scheduler.executeTask(task, root)

    expect(run).toMatchObject({
      status: 'completed',
      agent: 'reviewer',
      agentApplied: false,
      agentExtensionLoaded: false,
    })
    const persisted = await getTaskRuns(task.id, root)
    expect(persisted[0]).toMatchObject({
      status: 'completed',
      agent: 'reviewer',
      agentApplied: false,
      agentExtensionLoaded: false,
    })
  })

  it('超时不只落记录，还中断执行信号', async () => {
    vi.useFakeTimers()
    try {
      let signal: AbortSignal | undefined
      const scheduler = new CronScheduler({
        getProjectRoot: () => root,
        runPrompt: (_prompt, _cwd, context) => {
          signal = context.signal
          return new Promise(() => {})
        },
      })
      const task = await addCronTask({ cron: '0 9 * * *', prompt: 'p', recurring: true }, root)

      const pending = scheduler.executeTask(task, root)
      await vi.advanceTimersByTimeAsync(1)
      expect(signal?.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(11 * 60 * 1000)
      const run = await pending
      expect(run.status).toBe('timeout')
      expect(signal?.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('执行器被超时中断后自行收口时，记录仍记为 timeout 而不是 failed', async () => {
    vi.useFakeTimers()
    try {
      const scheduler = new CronScheduler({
        getProjectRoot: () => root,
        runPrompt: (_prompt, _cwd, context) => new Promise((resolve) => {
          context.signal.addEventListener('abort', () => {
            resolve({ exitCode: null, stdout: '', stderr: 'Execution timeout' })
          })
        }),
      })
      const task = await addCronTask({ cron: '0 9 * * *', prompt: 'p', recurring: true }, root)

      const pending = scheduler.executeTask(task, root)
      await vi.advanceTimersByTimeAsync(11 * 60 * 1000)
      const run = await pending
      expect(run.status).toBe('timeout')
    } finally {
      vi.useRealTimers()
    }
  })

  it('有引擎活动时刷新空闲超时，长任务不会被固定总时长误杀', async () => {
    vi.useFakeTimers()
    try {
      let context: CronRunContext | undefined
      const scheduler = new CronScheduler({
        getProjectRoot: () => root,
        runPrompt: (_prompt, _cwd, ctx) => {
          context = ctx
          return new Promise(() => {})
        },
      })
      const task = await addCronTask({ cron: '0 9 * * *', prompt: 'p', recurring: true }, root)

      void scheduler.executeTask(task, root)
      await vi.advanceTimersByTimeAsync(1)
      expect(context?.reportActivity).toBeTypeOf('function')

      await vi.advanceTimersByTimeAsync(9 * 60 * 1000)
      context!.reportActivity?.()
      await vi.advanceTimersByTimeAsync(9 * 60 * 1000)
      expect(context?.signal.aborted).toBe(false)

      // 之后再无活动，空闲满 10 分钟才判超时
      await vi.advanceTimersByTimeAsync(2 * 60 * 1000)
      expect(context?.signal.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('系统休眠期间不误杀；唤醒后重新计时', async () => {
    vi.useFakeTimers()
    try {
      let context: CronRunContext | undefined
      const scheduler = new CronScheduler({
        getProjectRoot: () => root,
        runPrompt: (_prompt, _cwd, ctx) => {
          context = ctx
          return new Promise(() => {})
        },
      })
      const task = await addCronTask({ cron: '0 9 * * *', prompt: 'p', recurring: true }, root)

      void scheduler.executeTask(task, root)
      await vi.advanceTimersByTimeAsync(1)

      await vi.advanceTimersByTimeAsync(9 * 60 * 1000)
      scheduler.notifySuspend()
      // 休眠期间计时器被冻结，醒来时到点的定时器不能直接判超时
      await vi.advanceTimersByTimeAsync(11 * 60 * 1000)
      expect(context?.signal.aborted).toBe(false)

      scheduler.notifyResume()
      await vi.advanceTimersByTimeAsync(9 * 60 * 1000)
      expect(context?.signal.aborted).toBe(false)

      await vi.advanceTimersByTimeAsync(2 * 60 * 1000)
      expect(context?.signal.aborted).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('CronScheduler 有效期门控', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cron-window-'))
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  })

  /** start() 立即 tick 一次；推进 1ms 让 tick 里的 await 链落定 */
  async function tickAt(at: Date) {
    const spawn = vi.fn().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })
    vi.setSystemTime(at)
    const scheduler = new CronScheduler({ getProjectRoot: () => root, runPrompt: spawn })
    scheduler.start()
    await vi.advanceTimersByTimeAsync(1)
    scheduler.stop()
    return spawn
  }

  it('不带窗口的老任务照常在匹配分钟执行', async () => {
    await addCronTask({ cron: '0 9 * * *', prompt: 'p', recurring: true }, root)
    const spawn = await tickAt(new Date(2026, 9, 5, 9, 0, 0))
    expect(spawn).toHaveBeenCalledTimes(1)
  })

  it('单次任务不在 startsAt 之前的同名分钟误触发', async () => {
    const startsAt = new Date(2027, 9, 5, 9, 0, 0).getTime()
    await addCronTask(
      { cron: '0 9 5 10 *', prompt: 'p', recurring: false, scheduleMode: 'once', startsAt },
      root,
    )

    // 这条 cron 在 2026-10-05 09:00 同样命中；加门控前它会提前一年跑掉
    const early = await tickAt(new Date(2026, 9, 5, 9, 0, 0))
    expect(early).not.toHaveBeenCalled()

    const due = await tickAt(new Date(2027, 9, 5, 9, 0, 30))
    expect(due).toHaveBeenCalledTimes(1)
  })

  it('到期任务写回 enabled:false 并停止执行', async () => {
    const created = await addCronTask({
      cron: '0 9 * * *',
      prompt: 'p',
      recurring: true,
      scheduleMode: 'repeat',
      endsAt: new Date(2026, 9, 4, 23, 59, 59).getTime(),
    }, root)

    const spawn = await tickAt(new Date(2026, 9, 5, 9, 0, 0))
    expect(spawn).not.toHaveBeenCalled()

    const stored = await readCronTasks(root)
    expect(stored.find(t => t.id === created.id)?.enabled).toBe(false)
  })

  it('单次的时刻已过即禁用，不等明年同一分钟', async () => {
    const created = await addCronTask({
      cron: '0 9 5 10 *',
      prompt: 'p',
      recurring: false,
      scheduleMode: 'once',
      startsAt: new Date(2026, 9, 5, 9, 0, 0).getTime(),
    }, root)

    const spawn = await tickAt(new Date(2026, 9, 6, 9, 0, 0))
    expect(spawn).not.toHaveBeenCalled()

    const stored = await readCronTasks(root)
    expect(stored.find(t => t.id === created.id)?.enabled).toBe(false)
  })
})

describe('CronScheduler 睡醒补跑', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cron-catchup-'))
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  })

  /**
   * 起一轮采样，然后把墙上时钟直接跳到醒来那一刻（setTimeout 在真休眠里不会走），
   * 再推 60s 让挂起的那一轮采样落地。
   */
  async function sleepUntil(wakeAt: Date) {
    vi.setSystemTime(wakeAt)
    await vi.advanceTimersByTimeAsync(60_000)
    // 让补跑那条 promise 链（落盘 → 起执行器）走完
    await vi.advanceTimersByTimeAsync(0)
  }

  it('睡过了调度点，醒来第一轮补跑最近一次', async () => {
    await addCronTask({ cron: '0 2 * * *', prompt: 'p', recurring: true }, root)
    const spawn = vi.fn().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })

    vi.setSystemTime(new Date(2026, 9, 5, 22, 0, 30))
    const scheduler = new CronScheduler({ getProjectRoot: () => root, runPrompt: spawn })
    scheduler.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(spawn).not.toHaveBeenCalled()

    await sleepUntil(new Date(2026, 9, 6, 8, 0, 30))
    expect(spawn).toHaveBeenCalledTimes(1)
    scheduler.stop()
  })

  it('睡过多个调度点也只补一次，不按次数重放', async () => {
    await addCronTask({ cron: '0 * * * *', prompt: 'p', recurring: true }, root)
    const spawn = vi.fn().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })

    // 23:10 不是整点，睡前这一轮采样不会命中；睡过去的是 00:00–07:00 那七个整点
    vi.setSystemTime(new Date(2026, 9, 5, 23, 10, 30))
    const scheduler = new CronScheduler({ getProjectRoot: () => root, runPrompt: spawn })
    scheduler.start()
    await vi.advanceTimersByTimeAsync(1)
    expect(spawn).not.toHaveBeenCalled()

    await sleepUntil(new Date(2026, 9, 6, 7, 10, 30))
    expect(spawn).toHaveBeenCalledTimes(1)
    scheduler.stop()
  })

  it('睡过太久（超过补偿窗口）就不补跑', async () => {
    await addCronTask({ cron: '0 2 * * *', prompt: 'p', recurring: true }, root)
    const spawn = vi.fn().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })

    vi.setSystemTime(new Date(2026, 9, 5, 0, 30, 0))
    const scheduler = new CronScheduler({ getProjectRoot: () => root, runPrompt: spawn })
    scheduler.start()
    await vi.advanceTimersByTimeAsync(1)

    // 02:00 那一次已经过去 18 小时
    await sleepUntil(new Date(2026, 9, 5, 20, 30, 0))
    expect(spawn).not.toHaveBeenCalled()
    scheduler.stop()
  })

  it('睡过去的一次性任务醒来补跑，跑完即禁用', async () => {
    const created = await addCronTask({
      cron: '0 2 5 10 *',
      prompt: 'p',
      recurring: false,
      scheduleMode: 'once',
      startsAt: new Date(2026, 9, 5, 2, 0, 0).getTime(),
    }, root)
    const spawn = vi.fn().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })

    vi.setSystemTime(new Date(2026, 9, 5, 1, 0, 30))
    const scheduler = new CronScheduler({ getProjectRoot: () => root, runPrompt: spawn })
    scheduler.start()
    await vi.advanceTimersByTimeAsync(1)

    await sleepUntil(new Date(2026, 9, 5, 8, 0, 30))
    expect(spawn).toHaveBeenCalledTimes(1)

    const stored = await readCronTasks(root)
    expect(stored.find(t => t.id === created.id)?.enabled).toBe(false)
    scheduler.stop()
  })

  it('正常一轮采样（没有被睡过）不会补跑', async () => {
    await addCronTask({ cron: '0 2 * * *', prompt: 'p', recurring: true }, root)
    const spawn = vi.fn().mockResolvedValue({ exitCode: 0, stdout: '', stderr: '' })

    vi.setSystemTime(new Date(2026, 9, 5, 22, 0, 30))
    const scheduler = new CronScheduler({ getProjectRoot: () => root, runPrompt: spawn })
    scheduler.start()
    await vi.advanceTimersByTimeAsync(1)

    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(spawn).not.toHaveBeenCalled()
    scheduler.stop()
  })
})

describe('CronScheduler 阻止系统休眠', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cron-keepawake-'))
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
    rmSync(root, { recursive: true, force: true })
  })

  async function tickOnce(options: { keepAwakeEnabled: boolean }) {
    const setKeepAwake = vi.fn()
    vi.setSystemTime(new Date(2026, 9, 5, 10, 0, 30))
    const scheduler = new CronScheduler({
      getProjectRoot: () => root,
      runPrompt: vi.fn(),
      keepAwakeEnabled: () => options.keepAwakeEnabled,
      setKeepAwake,
    })
    scheduler.start()
    await vi.advanceTimersByTimeAsync(1)
    return { scheduler, setKeepAwake }
  }

  it('开关打开且有启用任务时持有', async () => {
    await addCronTask({ cron: '0 9 * * *', prompt: 'p', recurring: true }, root)
    const { scheduler, setKeepAwake } = await tickOnce({ keepAwakeEnabled: true })
    expect(setKeepAwake).toHaveBeenLastCalledWith(true)
    scheduler.stop()
  })

  it('开关关着就不持有', async () => {
    await addCronTask({ cron: '0 9 * * *', prompt: 'p', recurring: true }, root)
    const { scheduler, setKeepAwake } = await tickOnce({ keepAwakeEnabled: false })
    expect(setKeepAwake).toHaveBeenLastCalledWith(false)
    scheduler.stop()
  })

  it('任务全部禁用后释放', async () => {
    const task = await addCronTask({ cron: '0 9 * * *', prompt: 'p', recurring: true }, root)
    await updateCronTask(task.id, { enabled: false }, root)
    const { scheduler, setKeepAwake } = await tickOnce({ keepAwakeEnabled: true })
    expect(setKeepAwake).toHaveBeenLastCalledWith(false)
    scheduler.stop()
  })

  it('调度器停止时释放，避免应用退出后还拦着系统休眠', async () => {
    await addCronTask({ cron: '0 9 * * *', prompt: 'p', recurring: true }, root)
    const { scheduler, setKeepAwake } = await tickOnce({ keepAwakeEnabled: true })
    setKeepAwake.mockClear()
    scheduler.stop()
    expect(setKeepAwake).toHaveBeenCalledWith(false)
  })
})
