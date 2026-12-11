import * as fs from 'fs'
import type { Stats } from 'fs'

/**
 * 转录行缓存：listSessionTurnCheckpoints / getTurnCheckpointDiff / rewindTurn /
 * getTurnRewindPreviewFiles / getSessionFileDiff 全部要「读整个 JSONL + 全行 parse」，
 * 而这些调用都发生在同一份转录未变的窗口内（切换会话、悬停文件、点开回滚）。
 * 缓存解析结果（mtime+size 失效），把「每次全量读」变成「转录变了才读一次」。
 *
 * 行数组按只读约定共享给调用方 —— checkpoint 服务只做 filter/find，不改行对象。
 */

interface CachedTranscript {
  mtimeMs: number
  size: number
  lines: string[]
}

const MAX_CACHE_ENTRIES = 8
const transcriptCache = new Map<string, CachedTranscript>()

/**
 * 读取并解析转录 JSONL，命中缓存时零 IO。
 * 返回原始行数组（可能含无法解析的行，已剔除空行）；文件不存在返回 null。
 */
export function readSessionTranscriptLines(sessionPath: string): string[] | null {
  let stat: Stats
  try {
    stat = fs.statSync(sessionPath)
  } catch {
    return null
  }

  const cached = transcriptCache.get(sessionPath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.lines
  }

  let content: string
  try {
    content = fs.readFileSync(sessionPath, 'utf8')
  } catch {
    return null
  }

  const lines = content.split('\n').filter(line => line.trim())

  if (transcriptCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = transcriptCache.keys().next().value
    if (oldest) transcriptCache.delete(oldest)
  }
  transcriptCache.set(sessionPath, { mtimeMs: stat.mtimeMs, size: stat.size, lines })
  return lines
}

/**
 * 清除缓存（测试用）。生产代码不需要调用 —— 失效由 mtime+size 保证。
 */
export function clearTranscriptCacheForTests(): void {
  transcriptCache.clear()
}
