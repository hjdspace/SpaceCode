import { resolveThinkingParams, isThinkingRequested, readRequestedEffort } from './thinkingParams'

/**
 * Rough input-token estimate (~chars/4) over the full Anthropic request body:
 * system prompt, messages, and tool definitions. Used to seed message_start's
 * input_tokens for OpenAI-compatible streams, which only report real usage in a
 * trailing chunk (after message_start is already emitted). Approximate but enough
 * to keep the context-usage indicator from sitting at 0 until the real value
 * (if any) arrives via message_delta.
 */
export function estimateInputTokens(body: Record<string, unknown>): number {
  let chars = 0

  if (body.system) {
    chars += typeof body.system === 'string'
      ? body.system.length
      : JSON.stringify(body.system).length
  }
  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      chars += contentCharLength(msg.content)
    }
  }
  if (Array.isArray(body.tools)) {
    chars += JSON.stringify(body.tools).length
  }

  return Math.ceil(chars / 4)
}

/**
 * Anthropic 对一张 ≤1.15 百万像素的图片约计 1300 token，按本文件的 chars/4 口径
 * 折算成字符数。不能直接量 base64 字符串 —— 一张 25KB 的截图就有 ~34k 字符，
 * 会让上下文用量条凭空多报 8k+ token。
 */
const IMAGE_APPROX_CHARS = 1300 * 4

function contentCharLength(content: unknown): number {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0

  let chars = 0
  for (const block of content) {
    if (block?.type === 'image') chars += IMAGE_APPROX_CHARS
    else if (block?.type === 'tool_result') chars += contentCharLength(block.content)
    else chars += JSON.stringify(block ?? '').length
  }
  return chars
}

export function anthropicToOpenAIRequest(body: Record<string, unknown>): Record<string, unknown> {
  const messages: Array<Record<string, unknown>> = []

  if (body.system) {
    const systemContent = typeof body.system === 'string'
      ? body.system
      : extractTextFromContent(body.system)
    if (systemContent) messages.push({ role: 'system', content: systemContent })
  }

  if (Array.isArray(body.messages)) {
    for (const msg of body.messages) {
      convertMessage(msg, messages)
    }
  }

  const result: Record<string, unknown> = {
    model: body.model,
    messages,
    stream: body.stream || false,
    // Request usage data in streaming responses. Without this, OpenAI-compatible
    // endpoints omit the usage field from SSE chunks, causing token counts to
    // always show as 0 in the UI.
    stream_options: { include_usage: true },
  }

  if (body.max_tokens !== undefined) result.max_tokens = body.max_tokens
  if (body.temperature !== undefined) result.temperature = body.temperature
  if (body.top_p !== undefined) result.top_p = body.top_p
  if (body.stop_sequences) result.stop = body.stop_sequences

  // 转发工具定义：Anthropic tool → OpenAI function。缺了这一步，模型会把工具
  // 调用当成纯文本（如 DeepSeek 的 <｜DSML｜tool_calls｜>）吐出来。
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    const tools = body.tools
      .filter((t) => t && t.name)
      .map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description || '',
          parameters: t.input_schema || { type: 'object', properties: {} },
        },
      }))
    if (tools.length > 0) result.tools = tools
  }

  if (body.tool_choice) {
    result.tool_choice = mapToolChoice(body.tool_choice)
  }

  // ── thinking / extended thinking → OpenAI-compatible chain-of-thought ──
  //
  // `body.model` 此刻已经被 applyModelMapping 换成上游真实模型名（server.ts 先映射
  // 再转换），所以这里能按模型族挑出那一家认得的思考写法。
  const thinkingEnabled = isThinkingRequested(body.thinking)
  Object.assign(result, resolveThinkingParams(body.model, thinkingEnabled, readRequestedEffort(body)))

  return result
}

/**
 * Convert one Anthropic message into one or more OpenAI messages.
 * - assistant tool_use blocks → assistant.tool_calls
 * - user tool_result blocks   → separate { role: 'tool', tool_call_id } messages
 * - user image blocks         → image_url parts on a multimodal user content array
 */
function convertMessage(msg: unknown, out: Array<Record<string, unknown>>): void {
  const record = (msg ?? {}) as { role?: unknown; content?: unknown }
  const role = record.role
  const content = record.content

  if (typeof content === 'string') {
    out.push({ role, content })
    return
  }
  if (!Array.isArray(content)) {
    out.push({ role, content: content == null ? '' : String(content) })
    return
  }

  if (role === 'assistant') {
    let text = ''
    let reasoning = ''
    const toolCalls: Array<Record<string, unknown>> = []
    for (const block of content) {
      if (block.type === 'text') {
        text += block.text || ''
      } else if (block.type === 'thinking') {
        // Anthropic thinking blocks → OpenAI reasoning_content (sent back
        // to the API in subsequent requests). DeepSeek v4 thinking mode
        // requires this round-trip — see openaiStreamAdapter.ts thinking support.
        reasoning += block.thinking || block.text || ''
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id,
          type: 'function',
          function: {
            name: block.name,
            arguments: JSON.stringify(block.input ?? {}),
          },
        })
      }
    }
    const m: Record<string, unknown> = { role: 'assistant', content: text || null }
    if (reasoning) m.reasoning_content = reasoning
    if (toolCalls.length > 0) m.tool_calls = toolCalls
    out.push(m)
    return
  }

  // role === 'user'：可能混有 text / image / tool_result
  const textParts: string[] = []
  const imageParts: Array<Record<string, unknown>> = []
  const toolResultImageParts: Array<Record<string, unknown>> = []
  for (const block of content) {
    if (block.type === 'text') {
      textParts.push(block.text || '')
    } else if (block.type === 'image') {
      const part = toOpenAIImagePart(block)
      if (part) imageParts.push(part)
    } else if (block.type === 'tool_result') {
      out.push({
        role: 'tool',
        tool_call_id: block.tool_use_id,
        content: extractToolResultText(block.content),
      })
      toolResultImageParts.push(...collectImageParts(block.content))
    }
  }

  if (textParts.length > 0 || imageParts.length > 0) {
    out.push(
      imageParts.length > 0
        ? {
            role: 'user',
            content: [
              ...(textParts.length > 0 ? [{ type: 'text', text: textParts.join('') }] : []),
              ...imageParts,
            ],
          }
        : { role: 'user', content: textParts.join('') },
    )
  }

  // 模型自己 Read 回来的图片藏在 tool_result 里，而 OpenAI 的 role:'tool' 只能带
  // 字符串 —— 只能另起一条 user 消息把图片补上，否则这条链上的图必然丢。
  // 放在所有 tool 消息之后，避免把 tool 消息插到 user 消息后面破坏配对顺序。
  if (toolResultImageParts.length > 0) {
    out.push({
      role: 'user',
      content: [
        { type: 'text', text: '[Image content attached from the tool results above]' },
        ...toolResultImageParts,
      ],
    })
  }
}

/**
 * Anthropic image block → OpenAI image_url part。
 *
 * base64 源拼成 data URL；url 源直接透传。其余（如 file source）返回 null。
 */
function toOpenAIImagePart(block: unknown): Record<string, unknown> | null {
  const source = (block as { source?: Record<string, unknown> } | null | undefined)?.source
  if (!source) return null
  if (source.type === 'base64' && typeof source.data === 'string' && source.data.length > 0) {
    const mediaType = typeof source.media_type === 'string' ? source.media_type : 'image/png'
    return { type: 'image_url', image_url: { url: `data:${mediaType};base64,${source.data}` } }
  }
  if (source.type === 'url' && typeof source.url === 'string' && source.url.length > 0) {
    return { type: 'image_url', image_url: { url: source.url } }
  }
  return null
}

/** 从任意 content（block 数组）里收集可转换的 image_url part */
function collectImageParts(content: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(content)) return []
  const parts: Array<Record<string, unknown>> = []
  for (const block of content) {
    if (block?.type !== 'image') continue
    const part = toOpenAIImagePart(block)
    if (part) parts.push(part)
  }
  return parts
}

/**
 * @param opts.includeReasoning 本次请求有没有要思考（由 server.ts 按原始 Anthropic body 判定）。
 *   false 时上游的 reasoning_content 不落成 thinking 块：用户关了思考开关却还能看到推理过程，
 *   就是因为兼容网关默认吐 reasoning_content 而这里无条件映射过它。
 */
export function openAIToAnthropicResponse(
  body: Record<string, unknown>,
  opts: { includeReasoning?: boolean } = {},
): Record<string, unknown> {
  const { includeReasoning = true } = opts
  const usage = body.usage as { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | undefined
  const choice = (body.choices as Array<{ message?: Record<string, unknown>; finish_reason?: string }> | undefined)?.[0]
  const message: Record<string, unknown> = choice?.message ?? {}
  const id = typeof body.id === 'string' ? body.id : undefined
  const model = typeof body.model === 'string' ? body.model : undefined

  const contentBlocks: Array<Record<string, any>> = []
  // OpenAI reasoning_content → Anthropic thinking block. DeepSeek and other
  // compatible providers put chain-of-thought in `message.reasoning_content`.
  // Without this mapping the thinking content is silently dropped and the
  // desktop UI never shows the model's reasoning process.
  if (includeReasoning && message.reasoning_content) {
    contentBlocks.push({ type: 'thinking', thinking: message.reasoning_content })
  }
  if (message.content) {
    contentBlocks.push({ type: 'text', text: message.content })
  }
  if (Array.isArray(message.tool_calls)) {
    for (const tc of message.tool_calls) {
      contentBlocks.push({
        type: 'tool_use',
        id: tc.id || `toolu_${Date.now()}`,
        name: tc.function?.name || '',
        input: toToolInput(tc.function?.arguments),
      })
    }
  }
  if (contentBlocks.length === 0) {
    contentBlocks.push({ type: 'text', text: '' })
  }

  // prompt_tokens 已含 cached_tokens；Anthropic 口径下 input_tokens 与 cache_read 不相交。
  const promptTokens = usage?.prompt_tokens || 0
  const cachedTokens = usage?.prompt_tokens_details?.cached_tokens || 0

  return {
    id: id?.replace('chatcmpl-', 'msg_') || `msg_${Date.now()}`,
    type: 'message',
    role: 'assistant',
    content: contentBlocks,
    model: model || '',
    stop_reason: mapFinishReason(choice?.finish_reason),
    stop_sequence: null,
    usage: {
      input_tokens: Math.max(0, promptTokens - cachedTokens),
      output_tokens: usage?.completion_tokens || 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: cachedTokens,
    },
  }
}

/**
 * tool_calls[].function.arguments 按规范是 JSON 字符串，但自建网关常直接回对象
 * （它们在服务端就把字符串反序列化成 dict 了）。JSON.parse(对象) 会先把参数强转成
 * "[object Object]" 再抛错，异常被吞掉后工具入参静默变空 —— 所以先判类型再解析。
 */
function toToolInput(args: unknown): Record<string, unknown> {
  if (args == null || args === '') return {}
  if (typeof args === 'object') return args as Record<string, unknown>
  try {
    const parsed = JSON.parse(String(args))
    return parsed !== null && typeof parsed === 'object' ? parsed as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((block) => block.type === 'text')
      .map((block) => block.text || '')
      .join('')
  }
  return String(content)
}

function extractToolResultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((block) => block.type === 'text')
      .map((block) => block.text || '')
      .join('')
  }
  return content == null ? '' : String(content)
}

function mapToolChoice(toolChoice: unknown): string | Record<string, unknown> {
  if (typeof toolChoice === 'string') return toolChoice
  const choice = (toolChoice ?? {}) as { type?: unknown; name?: unknown }
  switch (choice.type) {
    case 'auto': return 'auto'
    case 'any': return 'required'
    case 'none': return 'none'
    case 'tool': return { type: 'function', function: { name: choice.name } }
    default: return 'auto'
  }
}

function mapFinishReason(reason: string | undefined): string {
  switch (reason) {
    case 'stop': return 'end_turn'
    case 'length': return 'max_tokens'
    case 'tool_calls': return 'tool_use'
    default: return 'end_turn'
  }
}
