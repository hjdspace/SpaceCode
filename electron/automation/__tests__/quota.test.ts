// @vitest-environment node
/**
 * 每小时配额（#168）：每个队友独立计数、滑动 1 小时窗口、超限拒绝且不记录。
 *
 * 读请求与审批应答不计数的规则由 service/server 决定，这里只提供计数原语。
 */
import { describe, expect, it } from 'vitest'

import { createAutomationQuota } from '../quota'

const HOUR = 60 * 60 * 1000

describe('automation quota', () => {
  it('同一队友每小时超过上限后拒绝，其他队友不受影响', () => {
    const quota = createAutomationQuota()
    const at = new Date('2026-01-01T00:00:00.000Z')
    expect(quota.consume('agent-a', 2, at)).toBe(true)
    expect(quota.consume('agent-a', 2, at)).toBe(true)
    expect(quota.consume('agent-a', 2, at)).toBe(false)
    expect(quota.used('agent-a', at)).toBe(2)

    expect(quota.consume('agent-b', 2, at)).toBe(true)
    expect(quota.used('agent-b', at)).toBe(1)
  })

  it('滑动窗口过期后重新放行', () => {
    const quota = createAutomationQuota()
    const at = new Date('2026-01-01T00:00:00.000Z')
    expect(quota.consume('agent-a', 1, at)).toBe(true)
    expect(quota.consume('agent-a', 1, new Date(at.getTime() + HOUR - 1))).toBe(false)
    expect(quota.consume('agent-a', 1, new Date(at.getTime() + HOUR))).toBe(true)
  })

  it('超限的拒绝不写入计数（窗口一过即可用满配额）', () => {
    const quota = createAutomationQuota()
    const at = new Date('2026-01-01T00:00:00.000Z')
    expect(quota.consume('agent-a', 1, at)).toBe(true)
    expect(quota.consume('agent-a', 1, at)).toBe(false)
    expect(quota.consume('agent-a', 1, at)).toBe(false)
    expect(quota.used('agent-a', at)).toBe(1)
  })

  it('reset 清空所有计数（关闭开关 / 重启服务）', () => {
    const quota = createAutomationQuota()
    const at = new Date('2026-01-01T00:00:00.000Z')
    quota.consume('agent-a', 1, at)
    quota.reset()
    expect(quota.used('agent-a', at)).toBe(0)
    expect(quota.consume('agent-a', 1, at)).toBe(true)
  })
})
