/**
 * 队友 DM 的空闲挂起调度（PA-08 #137）。
 *
 * 只钉可观察行为：空闲达到常量阈值后对挂起回调按会话触发一次；轮次进行中
 * （isBusy）不挂起，且轮次收尾时计时归零；touch 重置计时；suspendNow 供
 * 「切换队友即挂起」复用同一套忙判定。时钟用 vi.useFakeTimers 控制。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createTeammateDmIdleSuspend,
  DM_IDLE_SUSPEND_MS,
} from '../teammateDmIdleSuspend'

describe('teammateDmIdleSuspend', () => {
  let suspends: string[]
  let busy: Set<string>
  let scheduler: ReturnType<typeof createTeammateDmIdleSuspend>

  beforeEach(() => {
    vi.useFakeTimers()
    suspends = []
    busy = new Set()
    scheduler = createTeammateDmIdleSuspend({
      idleMs: DM_IDLE_SUSPEND_MS,
      isBusy: (sessionId) => busy.has(sessionId),
      suspend: (sessionId) => suspends.push(sessionId),
    })
  })

  afterEach(() => {
    scheduler.dispose()
    vi.useRealTimers()
  })

  it('exposes the idle threshold as a constant covering a sweep period', () => {
    // 阈值远大于 sweep 周期即可——挂起判定精度由 sweep 决定，
    // 这里只钉「这是个分钟级常量」而非具体值（具体值是产品决策）。
    expect(DM_IDLE_SUSPEND_MS).toBeGreaterThanOrEqual(60_000)
  })

  it('does not suspend before the idle threshold', () => {
    scheduler.touch('dm-1')
    vi.advanceTimersByTime(DM_IDLE_SUSPEND_MS - 1)
    expect(suspends).toEqual([])
  })

  it('suspends exactly once after the idle threshold', () => {
    scheduler.touch('dm-1')
    vi.advanceTimersByTime(DM_IDLE_SUSPEND_MS)
    expect(suspends).toEqual(['dm-1'])
    // 已挂起的会话不再追踪：重复 sweep 不重复挂起
    vi.advanceTimersByTime(DM_IDLE_SUSPEND_MS * 2)
    expect(suspends).toEqual(['dm-1'])
  })

  it('touch resets the idle timer', () => {
    scheduler.touch('dm-1')
    vi.advanceTimersByTime(DM_IDLE_SUSPEND_MS - 1)
    scheduler.touch('dm-1')
    vi.advanceTimersByTime(DM_IDLE_SUSPEND_MS - 1)
    expect(suspends).toEqual([])
    // 再过一个完整阈值（覆盖 sweep 周期精度）后挂起
    vi.advanceTimersByTime(DM_IDLE_SUSPEND_MS)
    expect(suspends).toEqual(['dm-1'])
  })

  it('never suspends a session with a turn in flight', () => {
    scheduler.touch('dm-1')
    busy.add('dm-1')
    vi.advanceTimersByTime(DM_IDLE_SUSPEND_MS * 3)
    expect(suspends).toEqual([])
  })

  it('resets the timer when the busy turn finishes', () => {
    scheduler.touch('dm-1')
    busy.add('dm-1')
    vi.advanceTimersByTime(DM_IDLE_SUSPEND_MS * 2)
    busy.delete('dm-1')
    // 轮次收尾：计时从这一刻重新起算
    vi.advanceTimersByTime(DM_IDLE_SUSPEND_MS - 1)
    expect(suspends).toEqual([])
    // 再过一个完整阈值（覆盖 sweep 周期精度）后挂起
    vi.advanceTimersByTime(DM_IDLE_SUSPEND_MS)
    expect(suspends).toEqual(['dm-1'])
  })

  it('suspendNow suspends an idle session immediately', () => {
    scheduler.touch('dm-1')
    scheduler.suspendNow('dm-1')
    expect(suspends).toEqual(['dm-1'])
    // 挂起后不再追踪
    vi.advanceTimersByTime(DM_IDLE_SUSPEND_MS * 2)
    expect(suspends).toEqual(['dm-1'])
  })

  it('suspendNow suspends a busy session as soon as the turn finishes', () => {
    scheduler.touch('dm-1')
    busy.add('dm-1')
    scheduler.suspendNow('dm-1')
    expect(suspends).toEqual([])
    // 轮次收尾后立即挂起：两个 sweep 周期内（远小于空闲阈值）就挂掉，
    // 不再等满 10 分钟 —— 否则切换队友后两条引擎进程并行泄漏
    busy.delete('dm-1')
    vi.advanceTimersByTime(30_000)
    expect(suspends).toEqual(['dm-1'])
  })

  it('release stops tracking without suspending', () => {
    scheduler.touch('dm-1')
    scheduler.release('dm-1')
    vi.advanceTimersByTime(DM_IDLE_SUSPEND_MS * 2)
    expect(suspends).toEqual([])
  })

  it('does not leak the sweep timer when nothing is tracked', () => {
    scheduler.touch('dm-1')
    vi.advanceTimersByTime(DM_IDLE_SUSPEND_MS) // suspend → 空了
    const timersBefore = vi.getTimerCount()
    vi.advanceTimersByTime(DM_IDLE_SUSPEND_MS)
    expect(vi.getTimerCount()).toBe(timersBefore)
    expect(suspends).toEqual(['dm-1'])
  })
})
