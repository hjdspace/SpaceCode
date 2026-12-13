/**
 * 备用模型与失败切换的纯逻辑。
 *
 * 这里只做判断，不碰 store / 进程：分类错误、挑选下一个模型、冷却时长、
 * 是否该切回主模型。回合收口（turn store）与 IPC / 持久化层各自决定怎么执行，
 * 但「哪种失败值得换模型」「哪个模型还没试过」只有一个答案。
 *
 * 规则来自个人助手的现实约束：
 *  - 只有本回合还没产生有效工作（没写文本、没跑工具）时才重放 —— 否则用户会
 *    看到同一段回答被重新生成一遍，甚至工具被重复执行。
 *  - 每个模型最多重放一次，全部失败给汇总错误，不做无限接力。
 *  - 限流会自己恢复，记下冷却到期时间以便切回主模型；账单 / 鉴权问题不会自愈，
 *    只能由用户手动重置。
 */
import { isEffortLevel, type EffortLevel } from '@/shared/effort'
import { TEAMMATE_MODEL_MAX_LENGTH, TEAMMATE_PROVIDER_MAX_LENGTH } from '@/shared/channels/team'

/** 备用模型数量上限：再多也只是把「全失败」拖得更久。 */
export const MAX_BACKUP_MODELS = 8

/** 一次限流通常按小时恢复；到期后下一条用户消息会先切回主模型。 */
export const RATE_LIMIT_COOLDOWN_MS = 60 * 60 * 1000

const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9._-]*$/i
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/[\],=-]*$/

export interface ModelRef {
  provider: string
  model: string
  effort: EffortLevel
}

export type ModelFailureKind =
  | 'billing'
  | 'rate_limit'
  | 'authentication'
  | 'network'
  | 'timeout'
  | 'unknown'

export interface ModelFailoverState {
  /** 切换前的主模型；切回时按它恢复。 */
  primary: ModelRef
  /** 当前正在使用的模型。 */
  active: ModelRef
  reason: ModelFailureKind
  /**
   * 限流解除的预计时间（ms epoch）。null = 该失败不会自愈（账单 / 鉴权），
   * 或本来就不是限流 —— 只有用户手动重置才切回。
   */
  usageLimitReturnAt: number | null
  /** 已经试过的模型键（含主模型），每个模型最多重放一次。 */
  tried: string[]
}

// 顺序有意义：账单 / 鉴权先于限流判断 —— OpenAI 的 insufficient_quota 是 429，
// 但它不会随冷却恢复，按限流处理会让宿主反复切回一个仍然不可用的主模型。
const BILLING_PATTERN =
  /\b402\b|billing|payment required|insufficient[_\s-]?quota|exceeded your current quota|credit balance|out of credit/i
const AUTH_PATTERN =
  /\b401\b|\b403\b|unauthorized|forbidden|invalid[_\s-]?api[_\s-]?key|authentication|permission denied/i
const RATE_LIMIT_PATTERN =
  /\b429\b|rate[_\s-]?limit|too many requests|tpm\/rpm|usage limit|resource[_\s-]?exhausted/i
// 超时先于网络：ETIMEDOUT / connect timeout 里也带 "connect" 这类网络词。
const TIMEOUT_PATTERN = /timed?\s?out|timeout|etimedout|deadline exceeded/i
const NETWORK_PATTERN =
  /econn|enotfound|eai_again|fetch failed|network|socket hang up|epipe|connection (reset|refused|closed)|\b50[234]\b|service unavailable|bad gateway|gateway timeout/i

/**
 * 把一段错误文案收敛成六类原因之一；认不出的一律 unknown（不触发换模型）。
 * `fallbackCategory` 是 `errorHandler.classifyError` 已经判过的 ErrorCategory：
 * 文案里没有 HTTP 状态等线索时（如结构化 payload）用它兜底，避免两套分类漂移。
 */
export function classifyModelFailure(
  text: unknown,
  fallbackCategory?: string,
): ModelFailureKind {
  const raw = typeof text === 'string' ? text : text == null ? '' : String(text)
  if (raw) {
    if (BILLING_PATTERN.test(raw)) return 'billing'
    if (AUTH_PATTERN.test(raw)) return 'authentication'
    if (RATE_LIMIT_PATTERN.test(raw)) return 'rate_limit'
    if (TIMEOUT_PATTERN.test(raw)) return 'timeout'
    if (NETWORK_PATTERN.test(raw)) return 'network'
  }
  switch (fallbackCategory) {
    case 'rate_limit': return 'rate_limit'
    case 'auth_error': return 'authentication'
    case 'network_error':
    case 'server_error': return 'network'
    case 'timeout': return 'timeout'
    default: return 'unknown'
  }
}

/** 该失败是否值得换一个模型重放（请求体错误等换模型也没用，不在此列）。 */
export function isFailoverFailure(kind: ModelFailureKind): boolean {
  return kind !== 'unknown'
}

/** 限流冷却时长；0 表示不会自动切回，只能由用户手动重置。 */
export function failoverCooldownMs(kind: ModelFailureKind): number {
  return kind === 'rate_limit' ? RATE_LIMIT_COOLDOWN_MS : 0
}

/** 模型身份：同名的模型挂在不同 provider 下是两个不同的模型。 */
export function modelKey(ref: Pick<ModelRef, 'provider' | 'model'>): string {
  return `${ref.provider}/${ref.model}`
}

/**
 * 校验并归一化一个模型引用；`effort` 缺省为 high（与 teammate 默认档位同口径）。
 * 非法输入返回 null —— 调用方决定是「丢弃这一条」还是「拒绝整个请求」。
 */
export function normalizeModelRef(value: unknown): ModelRef | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
  const model = typeof raw.model === 'string' ? raw.model.trim() : ''
  if (!provider || provider.length > TEAMMATE_PROVIDER_MAX_LENGTH || !PROVIDER_PATTERN.test(provider)) {
    return null
  }
  if (!model || model.length > TEAMMATE_MODEL_MAX_LENGTH || !MODEL_PATTERN.test(model)) {
    return null
  }
  if (raw.effort !== undefined && raw.effort !== null && !isEffortLevel(raw.effort)) return null
  return { provider, model, effort: raw.effort == null ? 'high' : raw.effort }
}

/** 归一化一组备用模型：按 modelKey 去重、丢弃非法条目、截到上限。 */
export function normalizeBackupModels(value: unknown): ModelRef[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const result: ModelRef[] = []
  for (const entry of value) {
    const ref = normalizeModelRef(entry)
    if (!ref) continue
    const key = modelKey(ref)
    if (seen.has(key)) continue
    seen.add(key)
    result.push(ref)
    if (result.length >= MAX_BACKUP_MODELS) break
  }
  return result
}

/** 读库容忍坏数据：坏 JSON / 非数组一律当空列表，不让一条脏行弄挂整个投影。 */
export function parseBackupModelsJson(raw: string | null | undefined): ModelRef[] {
  if (!raw) return []
  try {
    return normalizeBackupModels(JSON.parse(raw))
  } catch {
    return []
  }
}

/**
 * 按顺序挑下一个还没试过的备用模型。
 * 跳过与主模型相同的条目：把「切到主模型」当成一次切换没有意义。
 */
export function nextBackupModel(
  primary: Pick<ModelRef, 'provider' | 'model'>,
  backups: readonly ModelRef[],
  triedKeys: readonly string[],
): ModelRef | null {
  const primaryKey = modelKey(primary)
  const tried = new Set(triedKeys)
  for (const backup of backups) {
    const key = modelKey(backup)
    if (key === primaryKey || tried.has(key)) continue
    return backup
  }
  return null
}

/** 限流冷却到期后，下一条用户消息应当先切回主模型。 */
export function shouldRestorePrimary(state: ModelFailoverState | undefined, now: number): boolean {
  if (!state) return false
  return state.usageLimitReturnAt !== null && now >= state.usageLimitReturnAt
}

/** 回合已产生输出的信号位；任一位为真就不能重放（会重复输出 / 重复执行工具）。 */
export interface TurnOutputSignals {
  /** 流式累计的模型正文。 */
  text?: string
  /** 已落到助手消息上的正文。 */
  messageContent?: string
  /** 助手消息上已有工具调用。 */
  hasToolCalls?: boolean
}

/**
 * 本回合是否已产生有效工作。
 * 换模型重放只在「什么都还没做」时成立：已经有正文或工具调用就如实报错，
 * 不然用户会看到同一段回答重新生成，或工具被重复执行。思考输出不算工作 ——
 * 用户界面上还没有任何产出。
 */
export function turnProducedWork(signals: TurnOutputSignals): boolean {
  return Boolean(
    signals.text?.trim()
    || signals.messageContent?.trim()
    || signals.hasToolCalls,
  )
}
