/**
 * AI 下一步建议 — 参考 soc-verify 的 followup-generator（LLM 动态生成）。
 *
 * 输入「最后一轮 user + assistant」生成一条贴合会话内容的追问建议；失败静默
 * 返回 null，UI 继续显示静态规则候选。与 aiSessionTitle 同一条直连 LLM 通路
 * （services/llm.ts），走 haiku 快速模型槽位控制成本。
 */
import { initLLMService, sendMessage } from '@/services/llm'
import { useSettingsStore } from '@/stores/settings'
import type { Message } from '@/types'

const MAX_USER_INPUT_CHARS = 1200
const MAX_ASSISTANT_INPUT_CHARS = 3000
// 推理型网关会先把 completion 预算花在 reasoning_content 上；预算一小就出现
// finish_reason=length 而 content 始终为空（aiSessionTitle 同款教训）。
const NEXT_REPLY_MAX_TOKENS = 1024
const NEXT_REPLY_TIMEOUT_MS = 20_000
// 后台补写不重试：拿不到就继续显示静态规则建议，不值得烧重试风暴。
const NEXT_REPLY_MAX_RETRIES = 0
const MAX_SUGGESTION_LENGTH = 120
const NONE_SENTINELS = new Set(['none', 'null', '无', '没有'])
const DATA_URL_RE = /data:[a-z/-]+;base64,[A-Za-z0-9+/=]+/gi

export interface LastTurnPair {
  userMessage: string
  assistantMessage: string
}

/** data-URL 图片 payload 对建议生成毫无信息量，剥掉再截断（soc-verify 同款）。 */
export function stripDataUrls(message: string): string {
  return message.replace(DATA_URL_RE, '[图片]')
}

function truncate(message: string, max: number): string {
  const cleaned = stripDataUrls(message).trim()
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned
}

/**
 * 从消息数组提取最后一轮问答：从尾向前扫第一条 assistant 与其后第一条 user。
 * 前提校验（assistant 是否存在、是否错误收场）由调用方完成，这里只做提取与截断。
 */
export function extractLastTurnPair(messages: Message[]): LastTurnPair | null {
  let assistant: Message | null = null
  let user: Message | null = null
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (msg.role === 'assistant') {
      assistant = msg
    } else if (msg.role === 'user' && assistant) {
      user = msg
      break
    }
  }
  if (!assistant || !user) return null
  const assistantText = assistant.content.trim()
  const userText = user.content.trim()
  if (!assistantText || !userText) return null
  return {
    userMessage: truncate(userText, MAX_USER_INPUT_CHARS),
    assistantMessage: truncate(assistantText, MAX_ASSISTANT_INPUT_CHARS),
  }
}

export function buildNextReplyPrompt(
  pair: LastTurnPair,
  isZh: boolean,
): { system: string; user: string } {
  if (isZh) {
    return {
      system:
        '你是对话建议生成器。根据最近一轮用户提问与助手回答，生成一条用户最可能继续追问的后续消息。要求：建议必须具体、与对话内容直接相关、可以直接作为用户消息发送；使用与用户提问相同的语言。只输出建议文本本身，不要引号、编号或解释。如果没有值得追问的内容，输出 none。',
      user: `用户提问:\n${pair.userMessage}\n\n助手回答:\n${pair.assistantMessage}\n\n请生成一条后续追问建议:`,
    }
  }
  return {
    system:
      'You are a conversation suggestion generator. From the latest user message and assistant reply, produce one follow-up message the user is most likely to send next. The suggestion must be specific, directly relevant to the conversation, and usable as a user message verbatim; use the same language as the user\'s message. Output only the suggestion text — no quotes, numbering, or explanation. If there is nothing worth following up on, output "none".',
    user: `User message:\n${pair.userMessage}\n\nAssistant reply:\n${pair.assistantMessage}\n\nGenerate one follow-up suggestion:`,
  }
}

/** 模型不守约时的清洗：剥引号/列表前缀，识别 none 哨兵，截断。 */
export function normalizeGeneratedSuggestion(value: string | null | undefined): string | null {
  const firstLine = value?.trim().split(/\r?\n/, 1)[0]?.trim()
  if (!firstLine) return null
  const suggestion = firstLine
    .replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, '')
    .replace(/^(\d+[.、)\s]|[-*]\s)/, '')
    .replace(/^(建议|Suggestion)\s*[:：]\s*/i, '')
    .trim()
  if (!suggestion || NONE_SENTINELS.has(suggestion.toLowerCase())) return null
  return suggestion.length > MAX_SUGGESTION_LENGTH
    ? `${suggestion.slice(0, MAX_SUGGESTION_LENGTH)}…`
    : suggestion
}

/** AI 建议请求的 in-flight 互斥 + 按候选缓存：结果不随 computed 重算反复烧 token。 */
const suggestionCache = new Map<string, string | null>()
const pendingCandidates = new Set<string>()

export function clearNextReplyCache(): void {
  suggestionCache.clear()
  pendingCandidates.clear()
}

/**
 * 取某轮问答的 AI 建议。相同 candidate.id 只请求一次（缓存含失败结果）；
 * 请求中途重复调用共享同一次在途请求（single-flight）。失败返回 null 静默降级。
 */
export async function getNextReplySuggestion(
  candidateId: string,
  pair: LastTurnPair,
  isZh: boolean,
): Promise<string | null> {
  if (suggestionCache.has(candidateId)) return suggestionCache.get(candidateId) ?? null
  // 同步登记在途请求（任何 await 之前）：并发调用共享同一次请求而不是各发一次；
  // 在途期间到的重复调用返回 null —— 结果稍后经缓存可达，不影响正确性。
  if (pendingCandidates.has(candidateId)) return null
  pendingCandidates.add(candidateId)
  try {
    const settings = useSettingsStore()
    const cfg = settings.config
    // claudeai / console 是 OAuth 登录，config.apiKey 为空、无法直连 API —— 静默降级
    if (!cfg.apiKey) return null
    await initLLMService({ provider: cfg.provider, apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, model: cfg.model })

    // 主模型跑对话，建议这种后台补写用 haiku 快速槽位（aiSessionTitle 同款口径）。
    const model = settings.getHaikuModel() || cfg.model
    const prompt = buildNextReplyPrompt(pair, isZh)

    const raw = await sendMessage([{ role: 'user', content: prompt.user }], {
      system: prompt.system,
      model,
      maxTokens: NEXT_REPLY_MAX_TOKENS,
      timeoutMs: NEXT_REPLY_TIMEOUT_MS,
      maxRetries: NEXT_REPLY_MAX_RETRIES,
    })
    const suggestion = normalizeGeneratedSuggestion(raw)
    suggestionCache.set(candidateId, suggestion)
    return suggestion
  } catch (err) {
    console.warn('[aiNextReply] generation failed:', err instanceof Error ? err.message : String(err))
    suggestionCache.set(candidateId, null)
    return null
  } finally {
    pendingCandidates.delete(candidateId)
  }
}
