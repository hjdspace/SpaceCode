import { describe, expect, it } from 'vitest'
import type { Message } from '@/types'
import {
  buildFallbackSnapshot,
  buildSnapshotFromEngineData,
  calculateTokenWarningState,
  getContextFillFromApiUsage,
  resolveContextWindowOverrides,
} from '@/utils/contextUsage'
import type { ContextUsageData } from '@/types/contextUsage'

function createEngineData(overrides: Partial<ContextUsageData> = {}): ContextUsageData {
  return {
    categories: [],
    totalTokens: 92_154,
    maxTokens: 200_000,
    rawMaxTokens: 200_000,
    percentage: 46,
    model: 'claude-sonnet-4-20250514',
    isAutoCompactEnabled: true,
    apiUsage: {
      input_tokens: 47_098,
      output_tokens: 1_291,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 45_056,
    },
    ...overrides,
  }
}

describe('resolveContextWindowOverrides', () => {
  it('设置页写入的 modelCapabilities 覆盖旧版 modelContextWindows', () => {
    const overrides = resolveContextWindowOverrides(
      { 'glm-5.3-flash': { contextWindow: 200_000 } },
      { 'glm-5.3-flash': 1_000_000, 'glm-5.3': 1_000_000 },
    )

    expect(overrides).toEqual({ 'glm-5.3-flash': 200_000, 'glm-5.3': 1_000_000 })
  })

  it('只有 capabilities 里非正数的清空值时不产出覆盖', () => {
    expect(resolveContextWindowOverrides({ 'glm-5.3': { contextWindow: 0 } }, {})).toEqual({})
    expect(resolveContextWindowOverrides(undefined, undefined)).toEqual({})
  })
})

describe('buildSnapshotFromEngineData', () => {
  it('uses the configured context window when the engine reports its default window', () => {
    const snapshot = buildSnapshotFromEngineData(
      // 引擎数据的 usage 来自兼容网关（in=47,098 ≥ cr=45,056、cc=0 → 嵌套口径）：
      // usedPercentage = round((47,098 + 1,291) / 1_000_000 * 100) = 5。
      // effectiveData.percentage 仍按引擎回报的 totalTokens（92,154）折算 = 9 ——
      // 两个口径不同，各自断言。
      createEngineData(),
      'deepseek-v4-flash',
      1_000_000,
    )

    expect(snapshot.data?.rawMaxTokens).toBe(1_000_000)
    expect(snapshot.data?.maxTokens).toBe(1_000_000)
    expect(snapshot.data?.percentage).toBe(9)
    expect(snapshot.usedPercentage).toBe(5)
  })

  it('keeps the engine window when no user override is configured', () => {
    const snapshot = buildSnapshotFromEngineData(
      createEngineData({
        maxTokens: 1_000_000,
        rawMaxTokens: 1_000_000,
        percentage: 9,
      }),
      'claude-sonnet-4-20250514[1m]',
    )

    expect(snapshot.data?.rawMaxTokens).toBe(1_000_000)
    expect(snapshot.data?.maxTokens).toBe(1_000_000)
  })
})

describe('getContextFillFromApiUsage', () => {
  it('includes output tokens — they become part of the next request context', () => {
    // Mirrors cc-haha's getUsageTokenTotal / getTokenCountFromUsage.
    // 该样本来自兼容网关（in=47,098 ≥ cr=45,056、cc=0 → 嵌套口径）：
    // fill = input + output = 47,098 + 1,291。
    expect(
      getContextFillFromApiUsage({
        input_tokens: 47_098,
        output_tokens: 1_291,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 45_056,
      }),
    ).toBe(48_389)
  })

  it('嵌套口径（兼容网关把完整 prompt 塞进 input_tokens）只计 input + output', () => {
    // GLM 兼容网关实测：in ≥ cr 且 cc=0 → in 已含缓存读，相加会重复计入。
    expect(
      getContextFillFromApiUsage({
        input_tokens: 474_944,
        output_tokens: 6_694,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 468_992,
      }),
    ).toBe(481_638)
  })
})

describe('usedPercentage includes output tokens (engine path)', () => {
  it('does not drop right after the model finishes responding', () => {
    // 引擎数据（兼容网关）in=47,098 ≥ cr=45,056、cc=0 → 嵌套口径
    // usedPercentage = round((47,098 + 1,291) / 200_000 * 100) = 24。
    const snapshot = buildSnapshotFromEngineData(
      createEngineData({ percentage: 46 }),
      'claude-sonnet-4-20250514',
    )
    expect(snapshot.usedPercentage).toBe(24)
  })
})

describe('small context window clamps (mirrors cc-haha autoCompact)', () => {
  it('caps the output reserve at 25% of the window', () => {
    // 32k window: reserve = min(32_000, 20_000, floor(32_000*0.25)) = 8_000
    // → effective = 24_000. Pre-fix: 32_000 - 20_000 = 12_000.
    const { percentLeft } = calculateTokenWarningState(12_000, 'claude-sonnet-4-6', true, 32_000)
    // threshold = 24_000 - min(13_000, floor(24_000/3)=8_000) = 16_000
    // percentLeft = round((16_000 - 12_000) / 16_000 * 100) = 25 (pre-fix: threshold
    // = 12_000 - 13_000 = -1_000 → percent = round(11 * 100) = 1100)
    expect(percentLeft).toBe(25)
  })

  it('never returns an absurd percentLeft for tiny windows', () => {
    const { percentLeft } = calculateTokenWarningState(0, 'claude-sonnet-4-6', true, 32_000)
    expect(percentLeft).toBeGreaterThanOrEqual(0)
    expect(percentLeft).toBeLessThanOrEqual(100)
  })
})

describe('buildFallbackSnapshot uses output-inclusive context fill', () => {
  it('bases totalTokens on input + cache + output of the last API call', () => {
    // 原生口径（in << cr）：四项相加。
    const messages = [
      {
        id: 'm1',
        role: 'user',
        content: 'hi',
        timestamp: Date.now(),
      },
      {
        id: 'm2',
        role: 'assistant',
        content: 'hello',
        timestamp: Date.now(),
        metadata: {
          apiCallUsage: {
            input_tokens: 1_000,
            output_tokens: 500,
            cache_read_input_tokens: 2_000,
            cache_creation_input_tokens: 0,
          },
        },
      },
    ] as unknown as Message[]

    const snapshot = buildFallbackSnapshot(messages, 'claude-sonnet-4-6')
    // 1_000 + 2_000 + 500 = 3_500 (pre-fix: 3_000)
    expect(snapshot.data?.totalTokens).toBe(3_500)
    expect(snapshot.usedPercentage).toBe(2)
  })
})
