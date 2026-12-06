import { describe, it, expect } from 'vitest'
import { computeSoftLimit, TEAMMATE_SOFT_LIMIT } from '../teamSoftLimit'

describe('computeSoftLimit', () => {
  it('reports not reached when below limit', () => {
    const status = computeSoftLimit(3)
    expect(status.reached).toBe(false)
    expect(status.excess).toBe(0)
    expect(status.activeCount).toBe(3)
    expect(status.limit).toBe(TEAMMATE_SOFT_LIMIT)
  })

  it('reports reached when exactly at limit', () => {
    const status = computeSoftLimit(TEAMMATE_SOFT_LIMIT)
    expect(status.reached).toBe(true)
    expect(status.excess).toBe(0)
  })

  it('reports reached and excess when above limit', () => {
    const status = computeSoftLimit(10)
    expect(status.reached).toBe(true)
    expect(status.excess).toBe(10 - TEAMMATE_SOFT_LIMIT)
  })

  it('respects custom limit', () => {
    const status = computeSoftLimit(5, 4)
    expect(status.reached).toBe(true)
    expect(status.excess).toBe(1)
    expect(status.limit).toBe(4)
  })

  it('handles zero active teammates', () => {
    const status = computeSoftLimit(0)
    expect(status.reached).toBe(false)
    expect(status.excess).toBe(0)
    expect(status.activeCount).toBe(0)
  })
})
