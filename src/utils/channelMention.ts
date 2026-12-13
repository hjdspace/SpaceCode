/**
 * 频道 @mention 解析（PA-19 #148）。
 *
 * 从输入文本中提取被 @ 的队友 ID，用于决定触发哪些队友发言。
 * 规则：
 * - `@Name` 匹配队友名（大小写不敏感），不含空格的名字直接匹配
 * - `@"First Last"` 匹配含空格的名字
 * - 不匹配邮箱地址（`@` 前有非空白字符）
 * - 不匹配 `@@`（双重 @）
 * - 归档队友不被匹配
 * - 去重：同一队友被 @ 多次只返回一次
 */
import type { TeammateSummary } from '@/shared/channels/team'

/** 解析 @ 提及只需要这三个字段，主进程与渲染层共用同一实现。 */
export type MentionableTeammate = Pick<TeammateSummary, 'id' | 'name' | 'archivedAt'>

/**
 * 从文本中解析被 @ 提及的队友 ID 列表。
 *
 * @param text 用户输入的文本
 * @param teammates 当前活跃的队友列表（归档队友会被跳过）
 * @returns 被 @ 的队友 ID 列表（保持首次出现顺序，去重）
 */
export function parseMentions(
  text: string,
  teammates: MentionableTeammate[],
): string[] {
  if (!text || text.trim().length === 0) return []

  // 只保留未归档的队友，按名字建查找表（小写键 → 队友 id）
  const nameMap = new Map<string, string>()
  for (const tm of teammates) {
    if (tm.archivedAt !== null) continue
    const key = tm.name.toLowerCase()
    if (!nameMap.has(key)) {
      nameMap.set(key, tm.id)
    }
  }

  const mentioned = new Set<string>()
  const ordered: string[] = []

  // 正则：匹配 @Name 或 @"Name with spaces"
  // 排除邮箱：@ 前不能紧跟非空白字符（用 lookbehind）
  // 排除 @@：@ 后不紧跟另一个 @
  const mentionRegex = /(?<!\S)@(?!\s)(?:"([^"]+)"|(\S+))/g
  let match: RegExpExecArray | null
  while ((match = mentionRegex.exec(text)) !== null) {
    const name = (match[1] ?? match[2] ?? '').trim()
    if (!name) continue
    const id = nameMap.get(name.toLowerCase())
    if (id && !mentioned.has(id)) {
      mentioned.add(id)
      ordered.push(id)
    }
  }

  return ordered
}
