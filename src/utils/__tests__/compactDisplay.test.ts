import { describe, expect, it } from 'vitest'
import { parseCompactDisplayTokens } from '@/utils/compactDisplay'

describe('parseCompactDisplayTokens', () => {
  it('解析引擎的 compact 回显行（带 ANSI 残渣也认）', () => {
    expect(
      parseCompactDisplayTokens('Compacted\nContext: ~150k → ~32k tokens\n(other tips)'),
    ).toEqual({ preTokens: 150_000, postTokens: 32_000 })
  })

  it('支持 1M 与小数，以及 -> / => 两种箭头', () => {
    expect(parseCompactDisplayTokens('Context: ~1.2M -> ~24.5k tokens')).toEqual({
      preTokens: 1_200_000,
      postTokens: 24_500,
    })
    expect(parseCompactDisplayTokens('Context: ~900 => ~300 tokens')).toEqual({
      preTokens: 900,
      postTokens: 300,
    })
  })

  it('没有这行回显时返回 null', () => {
    expect(parseCompactDisplayTokens('Compacted (ctrl+o to see full summary)')).toBeNull()
    expect(parseCompactDisplayTokens('')).toBeNull()
  })
})