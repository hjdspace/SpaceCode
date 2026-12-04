/**
 * 频道历史上下文预算（PA-19 #148）。
 *
 * 将频道消息列表转为注入给被触发队友的上下文文本，
 * 确保有预算上限：只保留最近的消息，总字符数不超过预算。
 *
 * 参考 OpenBot ConversationTimeline 的上下文组装：
 * 历史消息按时间线排列，超出预算时从最旧开始截断。
 */
import type { ChannelMessageSummary } from '@/shared/channels/team'

/** 频道历史注入的字符预算上限（约 12k tokens）。 */
export const CHANNEL_HISTORY_BUDGET_CHARS = 20_000

/**
 * 将频道消息列表转为上下文文本，在预算内截断最旧的消息。
 *
 * @param messages 频道消息列表（按 seq 升序）
 * @returns 可注入的上下文文本
 */
export function buildChannelHistoryContext(
  messages: ChannelMessageSummary[],
): string {
  if (messages.length === 0) return ''

  const header = '[channel conversation history]\n'
  const lines: string[] = []

  // 从最新向最旧收集，直到达到预算
  let total = header.length
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    const line = `[${msg.authorId}] ${msg.body}`
    if (total + line.length + 1 > CHANNEL_HISTORY_BUDGET_CHARS) break
    lines.unshift(line)
    total += line.length + 1
  }

  return header + lines.join('\n')
}
