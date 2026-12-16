/**
 * nextReply — 「下一步建议」纯规则引擎（参考 PiBot packages/client-core/chat/next-reply.ts）。
 *
 * 只读本地消息状态派生一条建议，不发任何请求：最后一条 assistant 消息的
 * 错误 / 工具报错 / 警告 → 排查；结尾问号 → 澄清；默认 → 总结与下一步。
 * 展示时机（回合结束、输入框为空）由宿主（ChatInput）负责，这里只做内容选择。
 */
import type { Message } from '@/types'

export type NextReplyKey = 'investigate' | 'clarify' | 'nextSteps'

export interface NextReplyCandidate {
  /** 会话 id + 最后一条消息 id：候选变化时宿主据此重置「已隐藏」状态 */
  id: string
  key: NextReplyKey
}

export function nextReply(
  sessionId: string | null | undefined,
  messages: Message[],
): NextReplyCandidate | null {
  if (!sessionId || messages.length === 0) return null
  const latest = messages[messages.length - 1]
  if (latest.role !== 'assistant') return null
  if (!messages.some(m => m.role === 'user')) return null

  let key: NextReplyKey = 'nextSteps'
  if (
    latest.metadata?.error
    || latest.metadata?.warning
    || latest.toolCalls?.some(tc => tc.status === 'error')
  ) {
    key = 'investigate'
  } else if (/[?？]$/.test(latest.content.trimEnd())) {
    key = 'clarify'
  }
  return { id: `${sessionId}:${latest.id}`, key }
}
