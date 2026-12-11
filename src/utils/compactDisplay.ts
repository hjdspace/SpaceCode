/**
 * 解析 claude-code `/compact` 的回显文本，取出压缩前后 token 数。
 *
 * 引擎的命令回显形如（chalk.dim 换行拼接）：
 *   Compacted (ctrl+o to see full summary)
 *   Context: ~150k → ~32k tokens
 * compact_boundary 的 compact_metadata 只带 pre_tokens，压缩后的值只在这行里，
 * 所以渲染层要从它补上，否则芯片要等下一次 API usage 才降下来。
 *
 * 数字用引擎的 compact 记法（150k / 1.5k / 1M）；解析不到返回 null。
 */
export interface CompactDisplayTokens {
  preTokens?: number
  postTokens?: number
}

const COMPACT_DISPLAY_RE = /Context:\s*~?\s*([\d.]+)\s*([kKmM]?)\s*(?:→|->|=>)\s*~?\s*([\d.]+)\s*([kKmM]?)\s*tokens/i

function toTokens(value: string, unit: string): number | undefined {
  const num = Number.parseFloat(value)
  if (!Number.isFinite(num) || num < 0) return undefined
  const scale = unit.toLowerCase() === 'm' ? 1_000_000 : unit.toLowerCase() === 'k' ? 1_000 : 1
  return Math.round(num * scale)
}

export function parseCompactDisplayTokens(text: string): CompactDisplayTokens | null {
  const match = COMPACT_DISPLAY_RE.exec(text)
  if (!match) return null
  const preTokens = toTokens(match[1], match[2])
  const postTokens = toTokens(match[3], match[4])
  if (preTokens == null && postTokens == null) return null
  return {
    ...(preTokens != null ? { preTokens } : {}),
    ...(postTokens != null ? { postTokens } : {}),
  }
}