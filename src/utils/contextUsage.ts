import type { Message } from '@/types'
import type {
  ContextApiUsage,
  ContextCategory,
  ContextUsageData,
  ContextUsageSnapshot,
  ContextWarningLevel,
} from '@/types/contextUsage'
import type { ModelCapabilityOverride } from '@/types/profile'

const MODEL_CONTEXT_DEFAULT = 200_000
const AUTOCOMPACT_BUFFER = 13_000
const WARNING_BUFFER = 20_000
const MAX_OUTPUT_RESERVE = 20_000
const MANUAL_COMPACT_BUFFER = 3_000

const RESERVED_CATEGORY_NAMES = new Set([
  'Free space',
  'Autocompact buffer',
  'Compact buffer',
])

/** Display order aligned with engine ContextVisualization / Cursor-style panel. */
export const CONTEXT_CATEGORY_ORDER = [
  'System prompt',
  'System tools',
  '[ANT-ONLY] System tools',
  'MCP tools',
  'Custom agents',
  'Memory files',
  'Skills',
  'Messages',
] as const

const CATEGORY_I18N_KEYS: Record<string, string> = {
  'System prompt': 'contextUsage.categorySystemPrompt',
  'System tools': 'contextUsage.categoryToolDefinitions',
  '[ANT-ONLY] System tools': 'contextUsage.categoryToolDefinitions',
  'MCP tools': 'contextUsage.categoryMcpTools',
  'MCP tools (deferred)': 'contextUsage.categoryMcpToolsDeferred',
  'System tools (deferred)': 'contextUsage.categoryToolDefinitionsDeferred',
  'Custom agents': 'contextUsage.categorySubagents',
  'Memory files': 'contextUsage.categoryRules',
  Skills: 'contextUsage.categorySkills',
  Messages: 'contextUsage.categoryConversation',
}

export function getCategoryI18nKey(name: string): string | undefined {
  return CATEGORY_I18N_KEYS[name]
}

export function sortContextCategories(categories: ContextCategory[]): ContextCategory[] {
  const orderIndex = new Map(
    CONTEXT_CATEGORY_ORDER.map((name, index) => [name, index]),
  )
  return [...categories].sort((a, b) => {
    const ai = orderIndex.get(a.name as (typeof CONTEXT_CATEGORY_ORDER)[number]) ?? 999
    const bi = orderIndex.get(b.name as (typeof CONTEXT_CATEGORY_ORDER)[number]) ?? 999
    if (ai !== bi) return ai - bi
    return b.tokens - a.tokens
  })
}

function sumTokens(values: Array<number | undefined>): number {
  return values.reduce<number>((sum, value) => sum + (value ?? 0), 0)
}

function messageBreakdownTotal(
  breakdown: NonNullable<ContextUsageData['messageBreakdown']>,
): number {
  return sumTokens([
    breakdown.toolCallTokens,
    breakdown.toolResultTokens,
    breakdown.attachmentTokens,
    breakdown.assistantMessageTokens,
    breakdown.userMessageTokens,
  ])
}

function upsertCategory(
  categories: ContextCategory[],
  byName: Map<string, ContextCategory>,
  name: string,
  tokens: number,
  color: string,
  isEstimated = false,
): void {
  if (tokens <= 0) return
  const existing = byName.get(name)
  if (existing) {
    if (existing.tokens <= 0) existing.tokens = tokens
    if (!existing.color) existing.color = color
    if (isEstimated) existing.isEstimated = true
    return
  }
  const category = { name, tokens, color, isEstimated: isEstimated || undefined }
  categories.push(category)
  byName.set(name, category)
}

function hasFixedOverheadCategories(byName: Map<string, ContextCategory>): boolean {
  return (
    (byName.get('System prompt')?.tokens ?? 0) > 0 ||
    (byName.get('System tools')?.tokens ?? 0) > 0 ||
    (byName.get('[ANT-ONLY] System tools')?.tokens ?? 0) > 0
  )
}

/** Rough chars/4 token estimate — works without Anthropic counting API. */
export function roughTokenEstimate(text: string): number {
  if (!text) return 0
  return Math.max(1, Math.ceil(text.length / 4))
}

/** Client-side message breakdown; engine-version agnostic. */
export function estimateMessageBreakdownFromMessages(
  messages: Message[],
): NonNullable<ContextUsageData['messageBreakdown']> {
  const breakdown = {
    toolCallTokens: 0,
    toolResultTokens: 0,
    attachmentTokens: 0,
    assistantMessageTokens: 0,
    userMessageTokens: 0,
  }

  for (const msg of messages) {
    if (msg.role === 'assistant') {
      breakdown.assistantMessageTokens += roughTokenEstimate(msg.content)
      if (msg.reasoning?.content) {
        breakdown.assistantMessageTokens += roughTokenEstimate(msg.reasoning.content)
      }
      for (const toolCall of msg.toolCalls ?? []) {
        breakdown.toolCallTokens += roughTokenEstimate(
          JSON.stringify({ name: toolCall.name, input: toolCall.input }),
        )
      }
    } else if (msg.role === 'user') {
      breakdown.userMessageTokens += roughTokenEstimate(msg.content)
      for (const attachment of msg.attachments ?? []) {
        breakdown.attachmentTokens += roughTokenEstimate(JSON.stringify(attachment))
      }
      for (const image of msg.imageAttachments ?? []) {
        breakdown.attachmentTokens += roughTokenEstimate(image.data || image.name)
      }
    }

    for (const result of msg.toolResults ?? []) {
      breakdown.toolResultTokens += roughTokenEstimate(result.output)
    }
  }

  return breakdown
}

function distributeEstimatedFixedOverhead(
  categories: ContextCategory[],
  byName: Map<string, ContextCategory>,
  gap: number,
): number {
  if (gap <= 50 || hasFixedOverheadCategories(byName)) return gap

  const budget = Math.min(gap, 18_000)
  const systemPrompt = Math.min(800, Math.round(budget * 0.08))
  const tools = Math.min(10_000, Math.round(budget * 0.5))
  const rules = Math.min(4_000, Math.round(budget * 0.18))
  const agents = Math.min(600, Math.round(budget * 0.04))

  upsertCategory(categories, byName, 'System prompt', systemPrompt, 'system', true)
  upsertCategory(categories, byName, 'System tools', tools, 'tools', true)
  upsertCategory(categories, byName, 'Memory files', rules, 'memory', true)
  upsertCategory(categories, byName, 'Custom agents', agents, 'agents', true)

  const distributed = systemPrompt + tools + rules + agents
  return Math.max(0, gap - distributed)
}

/** Fill missing engine categories from detail fields, client messages, and API total. */
export function normalizeContextCategories(
  data: ContextUsageData,
  messages: Message[] = [],
): ContextCategory[] {
  const categories = [...(data.categories ?? [])]
  const byName = new Map(categories.map(category => [category.name, category]))

  if (data.memoryFiles?.length) {
    upsertCategory(
      categories,
      byName,
      'Memory files',
      sumTokens(data.memoryFiles.map(file => file.tokens)),
      'memory',
    )
  }

  if (data.mcpTools?.length) {
    upsertCategory(
      categories,
      byName,
      'MCP tools',
      sumTokens(
        data.mcpTools
          .filter(tool => tool.isLoaded !== false)
          .map(tool => tool.tokens),
      ),
      'mcp',
    )
  }

  if (data.agents?.length) {
    upsertCategory(
      categories,
      byName,
      'Custom agents',
      sumTokens(data.agents.map(agent => agent.tokens)),
      'agents',
    )
  }

  if (data.skills?.tokens) {
    upsertCategory(categories, byName, 'Skills', data.skills.tokens, 'skills')
  }

  if (data.messageBreakdown) {
    upsertCategory(
      categories,
      byName,
      'Messages',
      messageBreakdownTotal(data.messageBreakdown),
      'messages',
    )
  } else if (messages.length > 0) {
    upsertCategory(
      categories,
      byName,
      'Messages',
      messageBreakdownTotal(estimateMessageBreakdownFromMessages(messages)),
      'messages',
      true,
    )
  }

  let gap = Math.max(
    0,
    data.totalTokens -
      categories
        .filter(
          category =>
            !category.isDeferred && !RESERVED_CATEGORY_NAMES.has(category.name),
        )
        .reduce((sum, category) => sum + category.tokens, 0),
  )

  gap = distributeEstimatedFixedOverhead(categories, byName, gap)

  if (gap > 50) {
    const messagesCategory = byName.get('Messages')
    if (messagesCategory) {
      messagesCategory.tokens += gap
      if (!data.messageBreakdown) messagesCategory.isEstimated = true
    } else {
      upsertCategory(categories, byName, 'Messages', gap, 'messages', true)
    }
  }

  return categories
}

/**
 * Client-side enrichment layer — guarantees usable categories regardless of
 * bundled vs locally installed claude-code engine version.
 */
export function enrichContextDataFromClient(
  data: ContextUsageData,
  messages: Message[],
): ContextUsageData {
  const enriched: ContextUsageData = { ...data }

  const engineBreakdownTotal = enriched.messageBreakdown
    ? messageBreakdownTotal(enriched.messageBreakdown)
    : 0
  if (!enriched.messageBreakdown || engineBreakdownTotal === 0) {
    enriched.messageBreakdown = estimateMessageBreakdownFromMessages(messages)
  }

  enriched.categories = normalizeContextCategories(enriched, messages)
  return enriched
}

export function getVisibleContextCategories(
  data: ContextUsageData | null | undefined,
  messages: Message[] = [],
): ContextCategory[] {
  if (!data) return []
  const normalized = normalizeContextCategories(data, messages)
  return sortContextCategories(
    normalized.filter(
      category =>
        category.tokens > 0 &&
        !RESERVED_CATEGORY_NAMES.has(category.name) &&
        !category.isDeferred,
    ),
  )
}

/**
 * 用户为各模型设定的上下文窗口（模型 id → tokens），引擎侧与用量展示共用这一份。
 *
 * 设置页写入的是 modelCapabilities（带 contextWindow 的能力覆盖）；
 * modelContextWindows 是它之前的载体，只可能来自旧版持久化数据与 Profile。
 * 两者冲突时以 modelCapabilities 为准 —— 那里才是用户当前编辑的字段。
 */
export function resolveContextWindowOverrides(
  modelCapabilities?: Record<string, ModelCapabilityOverride>,
  legacyModelContextWindows?: Record<string, number>,
): Record<string, number> {
  const overrides: Record<string, number> = {}
  for (const [model, window] of Object.entries(legacyModelContextWindows ?? {})) {
    if (window > 0) overrides[model] = window
  }
  for (const [model, capability] of Object.entries(modelCapabilities ?? {})) {
    if (capability?.contextWindow && capability.contextWindow > 0) {
      overrides[model] = capability.contextWindow
    }
  }
  return overrides
}

/** Client-side context window resolution (mirrors engine getContextWindowForModel). */
export function getContextWindowForModel(model: string, userOverride?: number): number {
  // User-configured override takes highest priority
  if (userOverride && userOverride > 0) return userOverride
  const m = model.toLowerCase()
  if (/\[1m\]/i.test(model)) return 1_000_000
  if (m.includes('opus-4-6') || m.includes('sonnet-4-6')) {
    if (m.includes('sonnet-4-6') && !/\[1m\]/i.test(model)) {
      // Default sonnet 4.6 without [1m] — still 200k unless user opts in
    }
  }
  if (m.includes('claude-sonnet-4') || m.includes('opus-4-6')) {
    // 1M capable models default to 200k unless [1m] suffix
  }
  return MODEL_CONTEXT_DEFAULT
}

export function getMaxOutputTokensForModel(model: string): number {
  const m = model.toLowerCase()
  if (m.includes('opus-4-6')) return 64_000
  if (m.includes('sonnet-4-6')) return 32_000
  if (m.includes('opus-4') || m.includes('sonnet-4') || m.includes('haiku-4')) return 32_000
  return 32_000
}

export function getEffectiveContextWindowSize(model: string, userOverride?: number): number {
  const window = getContextWindowForModel(model, userOverride)
  // Mirror cc-haha autoCompact: the output reserve never exceeds 25% of the
  // window, so small user-configured windows keep a usable threshold.
  const reserved = Math.min(
    getMaxOutputTokensForModel(model),
    MAX_OUTPUT_RESERVE,
    Math.floor(window * 0.25),
  )
  return window - reserved
}

export function getAutoCompactThreshold(model: string, userOverride?: number): number {
  const effective = getEffectiveContextWindowSize(model, userOverride)
  // Mirror cc-haha autoCompact: the autocompact buffer shrinks to a third of
  // the effective window on small contexts.
  return effective - Math.min(AUTOCOMPACT_BUFFER, Math.floor(effective / 3))
}

export function getWarningThreshold(model: string, userOverride?: number): number {
  return getAutoCompactThreshold(model, userOverride) - WARNING_BUFFER
}

export function formatTokens(count: number): string {
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  }
  if (count >= 1_000) {
    return `${(count / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  }
  return String(count)
}

export function formatNumber(count: number): string {
  return count.toLocaleString('en-US')
}

/** Mirrors engine forkedAgent / perfettoTracing cache hit rate formula. */
export function calculateCacheHitRate(totals: {
  inputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
}): number | null {
  const promptTokens =
    totals.inputTokens + totals.cacheReadInputTokens + totals.cacheCreationInputTokens
  if (promptTokens <= 0) return null
  return Math.round((totals.cacheReadInputTokens / promptTokens) * 10000) / 100
}

/**
 * Context fill formula (mirrors cc-haha getUsageTokenTotal, includeOutput=true):
 * input + cache_creation + cache_read + output. Output must be included —
 * it becomes part of the next request's context, so omitting it makes the
 * usage dip right after the model finishes responding, then jump back up.
 *
 * 兼容网关的嵌套口径：部分网关（GLM 等直连 Anthropic 协议的兼容网关、以及本地代理
 * 映射的 OpenAI prompt_tokens/cached_tokens）回报的 input_tokens 已是完整 prompt
 * 大小，cache_read 是其中命中缓存的**子集**（in ≥ cr 恒成立）。Anthropic 原生口径
 * 三者不相交（prompt = in + cr + cc）。嵌套口径下再三项相加会把缓存 token 全额
 * 重复计入 —— 实测样本 in=474,944 / cr=468,992 / out=6,694 被算成 950,630，
 * 1M 窗口下芯片显示 95%（真实约 48%），压缩刚结束就"突然突破 90%"。
 * 判据（cr > 0 && cc=0 && in ≥ cr）在原生口径下几乎不成立：缓存一旦建立，未缓存
 * 片段远小于缓存读，且原生稳态样本要么带 cc>0（缓存创建期）要么 in << cr。
 * 嵌套网关则恒为 in ≥ cr、cc=0。据此识别嵌套口径：fill = input + output。
 */
export function getContextFillFromApiUsage(usage: ContextApiUsage | null | undefined): number {
  if (!usage) return 0
  const cacheRead = usage.cache_read_input_tokens ?? 0
  const cacheCreation = usage.cache_creation_input_tokens ?? 0
  if (cacheRead > 0 && cacheCreation === 0 && usage.input_tokens >= cacheRead) {
    return usage.input_tokens + (usage.output_tokens ?? 0)
  }
  return usage.input_tokens + cacheCreation + cacheRead + (usage.output_tokens ?? 0)
}

export function calculateContextPercentages(
  usage: ContextApiUsage | null,
  contextWindowSize: number,
): { used: number | null; remaining: number | null } {
  if (!usage) return { used: null, remaining: null }
  const totalInput = getContextFillFromApiUsage(usage)
  const used = Math.min(100, Math.max(0, Math.round((totalInput / contextWindowSize) * 100)))
  return { used, remaining: 100 - used }
}

export function calculateTokenWarningState(
  tokenUsage: number,
  model: string,
  isAutoCompactEnabled = true,
  userOverride?: number,
): {
  percentLeft: number
  warningLevel: ContextWarningLevel
  warningMessage: string | null
} {
  const autoCompactThreshold = getAutoCompactThreshold(model, userOverride)
  const threshold = isAutoCompactEnabled
    ? autoCompactThreshold
    : getEffectiveContextWindowSize(model, userOverride)

  const percentLeft = Math.max(
    0,
    Math.round(((threshold - tokenUsage) / threshold) * 100),
  )

  const warningThreshold = threshold - WARNING_BUFFER
  const errorThreshold = threshold - WARNING_BUFFER
  const blockingLimit = getEffectiveContextWindowSize(model, userOverride) - MANUAL_COMPACT_BUFFER

  let warningLevel: ContextWarningLevel = 'ok'
  if (tokenUsage >= blockingLimit) warningLevel = 'blocking'
  else if (tokenUsage >= errorThreshold) warningLevel = 'error'
  else if (tokenUsage >= warningThreshold) warningLevel = 'warn'

  let warningMessage: string | null = null
  if (warningLevel === 'warn' || warningLevel === 'error') {
    warningMessage =
      isAutoCompactEnabled
        ? `${percentLeft}% until auto-compact`
        : `Context low (${percentLeft}% remaining)`
  } else if (warningLevel === 'blocking') {
    warningMessage = `Context nearly full · run /compact to continue`
  }

  return { percentLeft, warningLevel, warningMessage }
}

export function sumSessionTokensFromMessages(messages: Message[]): {
  inputTokens: number
  outputTokens: number
  cacheReadInputTokens: number
  cacheCreationInputTokens: number
} {
  let inputTokens = 0
  let outputTokens = 0
  let cacheReadInputTokens = 0
  let cacheCreationInputTokens = 0
  for (const msg of messages) {
    const inTok = msg.metadata?.inputTokens ?? 0
    const crTok = msg.metadata?.cacheReadInputTokens ?? 0
    const ccTok = msg.metadata?.cacheCreationInputTokens ?? 0
    // 嵌套口径归一（判据与 getContextFillFromApiUsage 一致）：网关把完整 prompt
    // 塞进 input_tokens 时，cr 是 in 的子集，直接累计会把缓存读全额重复计入
    // 「输入 tokens」并压低缓存命中率。同一会话只连一个网关，逐条按同一规则判。
    const nested = crTok > 0 && ccTok === 0 && inTok >= crTok
    if (inTok) inputTokens += nested ? inTok - crTok : inTok
    if (msg.metadata?.outputTokens) outputTokens += msg.metadata.outputTokens
    if (crTok) cacheReadInputTokens += crTok
    if (ccTok) cacheCreationInputTokens += ccTok
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadInputTokens,
    cacheCreationInputTokens,
  }
}

export function buildSnapshotFromEngineData(
  data: ContextUsageData,
  model: string,
  userOverride?: number,
): ContextUsageSnapshot {
  const sessionTotals = {
    inputTokens: data.apiUsage?.input_tokens ?? 0,
    outputTokens: data.apiUsage?.output_tokens ?? 0,
    cacheReadInputTokens: data.apiUsage?.cache_read_input_tokens ?? 0,
    cacheCreationInputTokens: data.apiUsage?.cache_creation_input_tokens ?? 0,
  }
  const hasUserOverride = userOverride != null && userOverride > 0
  const ctxSize = hasUserOverride
    ? getContextWindowForModel(model, userOverride)
    : data.rawMaxTokens || getContextWindowForModel(model)
  const effectiveData = hasUserOverride
    ? {
        ...data,
        maxTokens: ctxSize,
        rawMaxTokens: ctxSize,
        percentage: Math.min(100, Math.round((data.totalTokens / ctxSize) * 100)),
      }
    : data
  const { used, remaining } = calculateContextPercentages(data.apiUsage, ctxSize)
  const { percentLeft, warningLevel, warningMessage } = calculateTokenWarningState(
    data.totalTokens,
    model,
    data.isAutoCompactEnabled,
    userOverride,
  )

  return {
    data: effectiveData,
    usedPercentage: used ?? effectiveData.percentage,
    remainingPercentage: remaining,
    warningLevel,
    percentUntilAutocompact: percentLeft,
    warningMessage,
    sessionTotals,
  }
}

/**
 * 单次 API 调用的上下文占用不可能超过「窗口 + 该次输出上限」：prompt 本身受窗口
 * 约束，多出来的只有本次生成的 output。超过这个上限的样本是坏的 —— 兼容网关会把
 * 「累计 prompt 数」塞进 input_tokens（实测 1.08M–1.58M vs 1M 窗口），采信它会让
 * 芯片卡在 100% 并弹出 blocking 红条。这类样本跳过，继续往前找可信的一条。
 */
function isPlausibleUsageSample(usage: ContextApiUsage, maxPlausibleFill: number): boolean {
  return getContextFillFromApiUsage(usage) <= maxPlausibleFill
}

function getLastApiUsageFromMessages(
  messages: Message[],
  maxPlausibleFill: number,
): ContextApiUsage | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    // Prefer `apiCallUsage` (last per-API-call usage) for context-fill
    // calculation. Falling back to top-level token fields would risk using
    // the cumulative-per-turn `result.usage`, which double-counts cache
    // reads across iterations and reports an inflated context fill.
    const callUsage = m?.metadata?.apiCallUsage
    if (callUsage) {
      const usage = {
        input_tokens: callUsage.input_tokens ?? 0,
        output_tokens: callUsage.output_tokens ?? 0,
        cache_read_input_tokens: callUsage.cache_read_input_tokens ?? 0,
        cache_creation_input_tokens: callUsage.cache_creation_input_tokens ?? 0,
      }
      if (isPlausibleUsageSample(usage, maxPlausibleFill)) return usage
      continue
    }
    if (m?.metadata?.inputTokens != null) {
      const usage = {
        input_tokens: m.metadata.inputTokens,
        output_tokens: m.metadata.outputTokens ?? 0,
        cache_read_input_tokens: m.metadata.cacheReadInputTokens ?? 0,
        cache_creation_input_tokens: m.metadata.cacheCreationInputTokens ?? 0,
      }
      if (isPlausibleUsageSample(usage, maxPlausibleFill)) return usage
    }
  }
  return null
}

export function buildFallbackSnapshot(
  messages: Message[],
  model: string,
  userOverride?: number,
  /**
   * 引擎回报的压缩后上下文 token 数。压缩刚结束时最后一条 API usage 还是压缩前的值，
   * 用它顶替 totalTokens，芯片才立刻显示压缩后的占用；下一次真实 API usage 到达后
   * 由调用方撤掉这个覆盖。
   */
  forcedTotalTokens?: number,
): ContextUsageSnapshot {
  const ctxSize = getContextWindowForModel(model, userOverride)
  const lastUsage = getLastApiUsageFromMessages(
    messages,
    ctxSize + getMaxOutputTokensForModel(model),
  )

  const sessionTotals = sumSessionTokensFromMessages(messages)
  let estimatedTotal = 0
  for (const msg of messages) {
    const len =
      typeof msg.content === 'string'
        ? msg.content.length
        : JSON.stringify(msg.content ?? '').length
    estimatedTotal += Math.ceil(len / 4)
  }

  // 上下文占用不可能超过窗口（超限本身由引擎在请求前拦截）。历史消息里残留的
  // 坏样本（兼容网关的累计 prompt 数）会让总量超过窗口，把百分比与告警钉在
  // 100% / blocking 上再也降不下来 —— 这里按窗口封顶。
  const rawTotal = forcedTotalTokens != null
    ? forcedTotalTokens
    : lastUsage
      ? getContextFillFromApiUsage(lastUsage)
      : estimatedTotal
  const totalTokens = Math.min(rawTotal, ctxSize)

  const percentage = Math.min(100, Math.round((totalTokens / ctxSize) * 100))
  const { used, remaining } = calculateContextPercentages(lastUsage, ctxSize)
  const { percentLeft, warningLevel, warningMessage } = calculateTokenWarningState(
    totalTokens,
    model,
    undefined,
    userOverride,
  )

  const data: ContextUsageData = {
    categories: [],
    totalTokens,
    maxTokens: getEffectiveContextWindowSize(model, userOverride),
    rawMaxTokens: ctxSize,
    percentage,
    model,
    isAutoCompactEnabled: true,
    apiUsage: lastUsage,
  }

  // 压缩后用总量覆盖时不能再用历史消息做分类估算：那些消息引擎侧已经摘要掉了，
  // 逐条估算会得出比总量还大的「对话内容」。
  const enriched = enrichContextDataFromClient(data, forcedTotalTokens != null ? [] : messages)

  return {
    data: enriched,
    usedPercentage: forcedTotalTokens != null ? percentage : (used ?? percentage),
    remainingPercentage: forcedTotalTokens != null ? 100 - percentage : remaining,
    warningLevel,
    percentUntilAutocompact: percentLeft,
    warningMessage,
    // 没有真实 usage 的兜底快照同样是估算值（#166）。
    isEstimated: forcedTotalTokens == null && lastUsage == null,
    sessionTotals,
  }
}

/**
 * 主进程回报的用量 → 面板快照（#166）。
 *
 * 主进程持有唯一真实读数，这里只负责把它铺成现有面板要的分类结构；没有真实 usage
 * 时（isEstimated）分类按消息长度估算，绝不冒充引擎测量值。
 */
export function buildSnapshotFromRuntimeState(
  state: {
    model: string
    totalTokens: number
    contextWindow: number
    isEstimated: boolean
  },
  messages: Message[] = [],
): ContextUsageSnapshot {
  const ctxSize = state.contextWindow > 0
    ? state.contextWindow
    : getContextWindowForModel(state.model)
  const totalTokens = Math.min(Math.max(0, state.totalTokens), ctxSize)
  const percentage = Math.min(100, Math.round((totalTokens / ctxSize) * 100))
  const { percentLeft, warningLevel, warningMessage } = calculateTokenWarningState(
    totalTokens,
    state.model,
    true,
    ctxSize,
  )
  const data: ContextUsageData = {
    categories: [],
    totalTokens,
    maxTokens: getEffectiveContextWindowSize(state.model, ctxSize),
    rawMaxTokens: ctxSize,
    percentage,
    model: state.model,
    isAutoCompactEnabled: true,
    apiUsage: null,
  }
  const enriched = enrichContextDataFromClient(data, state.isEstimated ? [] : messages)

  return {
    data: enriched,
    usedPercentage: percentage,
    remainingPercentage: 100 - percentage,
    warningLevel,
    percentUntilAutocompact: percentLeft,
    warningMessage,
    isEstimated: state.isEstimated,
    sessionTotals: sumSessionTokensFromMessages(messages),
  }
}

/** Map engine theme color keys to CSS colors for grid. */
export function categoryColorToCss(color?: string): string {
  const map: Record<string, string> = {
    permission: '#d97757',
    plan: '#6a9bcc',
    mcp: '#c49a6c',
    memory: '#a3b985',
    skills: '#8bb3d9',
    tools: '#d97757',
    messages: '#6a9bcc',
    system: '#788c5d',
    agents: '#e0a87a',
    promptBorder: '#788c5d',
    inactive: '#8a8880',
    claude: '#a3b985',
    warning: '#8bb3d9',
    cyan_FOR_SUBAGENTS_ONLY: '#c49a6c',
    purple_FOR_SUBAGENTS_ONLY: '#6a9bcc',
  }
  if (!color) return '#6a9bcc'
  return map[color] ?? '#6a9bcc'
}
