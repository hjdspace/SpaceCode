// @vitest-environment node
/**
 * 自动压缩策略的纯状态机：阈值、防抖、失败/无效停止与恢复。
 * 数值口径对齐 issue #166（80% 触发、70% 重置、连续 2 次失败或无效停止）。
 */
import { describe, expect, it } from 'vitest'
import { CONTEXT_COMPACTION_DEBOUNCE_GROWTH } from '@/shared/contextUsage'
import {
  createCompactionGuard,
  decideAutoCompaction,
  decidePredictiveCompaction,
  markTriggered,
  noteCompactionFailure,
  noteCompactionSuccess,
  noteUsage,
} from '../contextUsagePolicy'

const WINDOW = 200_000

describe('decideAutoCompaction', () => {
  it('达到 80% 触发阈值压缩', () => {
    const decision = decideAutoCompaction(createCompactionGuard(), 160_000, WINDOW)
    expect(decision).toEqual({ compact: true, trigger: 'threshold' })
  })

  it('低于 80% 不触发', () => {
    expect(decideAutoCompaction(createCompactionGuard(), 159_000, WINDOW)).toEqual({
      compact: false,
      reason: 'below-threshold',
    })
  })

  it('防抖：距上次触发增长不足阈值时不重复触发', () => {
    const guard = markTriggered(createCompactionGuard(), 160_000)
    expect(
      decideAutoCompaction(guard, 160_000 + CONTEXT_COMPACTION_DEBOUNCE_GROWTH - 1, WINDOW),
    ).toEqual({ compact: false, reason: 'debounce' })
    expect(
      decideAutoCompaction(guard, 160_000 + CONTEXT_COMPACTION_DEBOUNCE_GROWTH, WINDOW),
    ).toEqual({ compact: true, trigger: 'threshold' })
  })

  it('已停止自动压缩后不再触发', () => {
    const guard = {
      ...createCompactionGuard(),
      stoppedReason: 'failures' as const,
    }
    expect(decideAutoCompaction(guard, 190_000, WINDOW)).toEqual({
      compact: false,
      reason: 'stopped',
    })
  })
})

describe('decidePredictiveCompaction', () => {
  it('当前占用 + 预计输入超过 80% 时提前压缩', () => {
    expect(
      decidePredictiveCompaction(createCompactionGuard(), 140_000, 30_000, WINDOW),
    ).toEqual({ compact: true, trigger: 'predictive' })
  })

  it('预计输入仍在阈值内不压缩', () => {
    expect(
      decidePredictiveCompaction(createCompactionGuard(), 140_000, 10_000, WINDOW),
    ).toEqual({ compact: false, reason: 'below-threshold' })
  })
})

describe('noteUsage', () => {
  it('降到 70% 以下重置失败/无效计数与停止状态', () => {
    const guard = {
      consecutiveFailures: 2,
      consecutiveIneffective: 2,
      stoppedReason: 'failures' as const,
      lastTriggeredTotal: 170_000,
    }
    const next = noteUsage(guard, 120_000, WINDOW)
    expect(next.consecutiveFailures).toBe(0)
    expect(next.consecutiveIneffective).toBe(0)
    expect(next.stoppedReason).toBeNull()
  })

  it('仍高于 70% 时保留计数', () => {
    const guard = {
      consecutiveFailures: 1,
      consecutiveIneffective: 0,
      stoppedReason: null,
      lastTriggeredTotal: null,
    }
    const next = noteUsage(guard, 150_000, WINDOW)
    expect(next.consecutiveFailures).toBe(1)
  })
})

describe('noteCompactionFailure', () => {
  it('第一次失败只累加计数，仍可再试', () => {
    const result = noteCompactionFailure(createCompactionGuard(), 'boom')
    expect(result.status).toBe('idle')
    expect(result.shouldStop).toBe(false)
    expect(result.guard.consecutiveFailures).toBe(1)
  })

  it('连续第二次失败停止自动压缩', () => {
    const first = noteCompactionFailure(createCompactionGuard(), 'boom')
    const second = noteCompactionFailure(first.guard, 'boom again')
    expect(second.status).toBe('stopped')
    expect(second.shouldStop).toBe(true)
    expect(second.guard.stoppedReason).toBe('failures')
  })
})

describe('noteCompactionSuccess', () => {
  it('压到 70% 以下算有效并清零计数', () => {
    const result = noteCompactionSuccess(
      { ...createCompactionGuard(), consecutiveFailures: 1 },
      100_000,
      WINDOW,
    )
    expect(result.status).toBe('completed')
    expect(result.shouldStop).toBe(false)
    expect(result.guard.consecutiveFailures).toBe(0)
    expect(result.guard.consecutiveIneffective).toBe(0)
  })

  it('压完仍 ≥70% 记为无效，连续两次后停止', () => {
    const first = noteCompactionSuccess(createCompactionGuard(), 150_000, WINDOW)
    expect(first.status).toBe('completed')
    expect(first.guard.consecutiveIneffective).toBe(1)

    const second = noteCompactionSuccess(first.guard, 150_000, WINDOW)
    expect(second.status).toBe('ineffective')
    expect(second.shouldStop).toBe(true)
    expect(second.guard.stoppedReason).toBe('ineffective')
  })
})
