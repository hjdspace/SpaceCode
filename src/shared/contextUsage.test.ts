import { describe, expect, it } from 'vitest'
import {
  computeUsagePercentage,
  estimateTokensFromText,
  normalizeRuntimeUsage,
} from './contextUsage'

describe('normalizeRuntimeUsage', () => {
  it('收下 Anthropic 口径的 snake_case usage', () => {
    expect(
      normalizeRuntimeUsage({
        input_tokens: 1_000,
        output_tokens: 200,
        cache_read_input_tokens: 300,
        cache_creation_input_tokens: 40,
      }),
    ).toEqual({
      input_tokens: 1_000,
      output_tokens: 200,
      cache_read_input_tokens: 300,
      cache_creation_input_tokens: 40,
    })
  })

  it('收下 pi 的驼峰 usage', () => {
    expect(
      normalizeRuntimeUsage({ input: 2_000, output: 100, cacheRead: 50, cacheWrite: 10 }),
    ).toEqual({
      input_tokens: 2_000,
      output_tokens: 100,
      cache_read_input_tokens: 50,
      cache_creation_input_tokens: 10,
    })
  })

  it('全零帧返回 null —— 上游没给 usage 时不能把芯片打回 0%', () => {
    expect(normalizeRuntimeUsage({ input_tokens: 0, output_tokens: 0 })).toBeNull()
    expect(normalizeRuntimeUsage(null)).toBeNull()
  })
})

describe('estimateTokensFromText', () => {
  it('按 4 字符/token 估算并向上取整', () => {
    expect(estimateTokensFromText('')).toBe(0)
    expect(estimateTokensFromText('abcd')).toBe(1)
    expect(estimateTokensFromText('abcde')).toBe(2)
  })
})

describe('computeUsagePercentage', () => {
  it('四舍五入并封顶 100', () => {
    expect(computeUsagePercentage(84_000, 200_000)).toBe(42)
    expect(computeUsagePercentage(300_000, 200_000)).toBe(100)
    expect(computeUsagePercentage(-1, 200_000)).toBe(0)
  })

  it('窗口未知时返回 0 而不是 NaN', () => {
    expect(computeUsagePercentage(1_000, 0)).toBe(0)
  })
})
