// @vitest-environment node
/**
 * 用过一轮的会话也要回收：
 *  - 轮次收口（result + status idle）后登记为空闲起点；
 *  - 超过 IDLE_RECYCLE_MS 的会话挂起，只保留最近 IDLE_KEEP_WARM 个热会话；
 *  - 正在进行（status != idle）或不能安全挂起的会话不动；
 *  - 再次发送会清除空闲标记，重新计时。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const electronProbe = vi.hoisted(() => ({ windows: [] as any[] }))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => electronProbe.windows },
  app: { isPackaged: false },
}))

vi.mock('../../infra/logger', () => {
  const noop = vi.fn()
  return { info: noop, warn: noop, error: noop, debug: noop }
})

vi.mock('../../session/sessionProcess', async () => {
  const { FakeSessionProcess } = await import('./fixtures/fakeSessionProcess')
  return { SessionProcess: FakeSessionProcess }
})

import { ClaudeCodeProcessPool, IDLE_RECYCLE_MS, IDLE_KEEP_WARM } from '../claudeCodeProcessPool'
import { FakeSessionProcess, fakeInstances } from './fixtures/fakeSessionProcess'

const SIDS = ['session-aaaa', 'session-bbbb', 'session-cccc']

function baseConfig(extra: Record<string, unknown> = {}) {
  return { cwd: '/repo', provider: 'anthropic', model: 'sonnet', ...extra } as any
}

function fakeWindow() {
  const win = { isDestroyed: () => false, webContents: { send: vi.fn() } } as any
  electronProbe.windows.push(win)
  return win
}

function procOf(sessionId: string) {
  return fakeInstances().find(p => p.sessionId === sessionId)!
}

beforeEach(() => {
  electronProbe.windows.length = 0
  FakeSessionProcess.instances = []
  FakeSessionProcess.failNextStart = null
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('used 会话的空闲回收', () => {
  it('超过回收时限且不在保留名单里的会话被挂起', async () => {
    const pool = new ClaudeCodeProcessPool()
    pool.setMainWindow(fakeWindow())

    for (const sid of SIDS) {
      await pool.startSession(sid, baseConfig())
      procOf(sid).emitResult()
      // 拉开空闲时间，保证保留名单取"最近"的两个
      await vi.advanceTimersByTimeAsync(1_000)
    }

    await vi.advanceTimersByTimeAsync(IDLE_RECYCLE_MS + 1_000)

    // 最早的会话被挂起，最近的 IDLE_KEEP_WARM 个继续热着
    expect(procOf(SIDS[0]).suspend).toHaveBeenCalledTimes(1)
    expect(pool.getSessionStatus(SIDS[0])?.status).toBe('suspended')
    for (const sid of SIDS.slice(-IDLE_KEEP_WARM)) {
      expect(procOf(sid).suspend).not.toHaveBeenCalled()
      expect(pool.getSessionStatus(sid)?.isRunning).toBe(true)
    }
  })

  it('轮次仍在进行（status !== idle）的会话不回收', async () => {
    const pool = new ClaudeCodeProcessPool()
    pool.setMainWindow(fakeWindow())

    for (const sid of SIDS) {
      await pool.startSession(sid, baseConfig())
    }
    await vi.advanceTimersByTimeAsync(1_000)

    // 只让其中两个收口，第三个停在 active
    procOf(SIDS[0]).emitResult()
    procOf(SIDS[1]).emitResult()
    await vi.advanceTimersByTimeAsync(IDLE_RECYCLE_MS + 1_000)

    expect(procOf(SIDS[2]).status).toBe('active')
    expect(procOf(SIDS[2]).suspend).not.toHaveBeenCalled()
  })

  it('不能安全挂起的会话保留，等到下一次 sweep', async () => {
    const pool = new ClaudeCodeProcessPool()
    pool.setMainWindow(fakeWindow())

    for (const sid of SIDS) {
      await pool.startSession(sid, baseConfig())
      procOf(sid).emitResult()
      await vi.advanceTimersByTimeAsync(1_000)
    }
    procOf(SIDS[0]).canSafelySuspend.mockReturnValue(false)

    await vi.advanceTimersByTimeAsync(IDLE_RECYCLE_MS + 1_000)
    expect(procOf(SIDS[0]).suspend).not.toHaveBeenCalled()

    // 挂起条件恢复后，下一轮 sweep 收掉
    procOf(SIDS[0]).canSafelySuspend.mockReturnValue(true)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(procOf(SIDS[0]).suspend).toHaveBeenCalledTimes(1)
  })

  it('发送消息会清除空闲标记，之后不再被回收（除非再次收口）', async () => {
    const pool = new ClaudeCodeProcessPool()
    pool.setMainWindow(fakeWindow())

    for (const sid of SIDS) {
      await pool.startSession(sid, baseConfig())
      procOf(sid).emitResult()
      await vi.advanceTimersByTimeAsync(1_000)
    }

    await pool.sendMessage(SIDS[0], '继续')
    await vi.advanceTimersByTimeAsync(IDLE_RECYCLE_MS + 1_000)

    expect(procOf(SIDS[0]).suspend).not.toHaveBeenCalled()
  })
})
