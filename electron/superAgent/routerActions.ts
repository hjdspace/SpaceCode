/**
 * Router 的路由协议严格解析（与 reportParser 同一取向，T06 #76 的做法复用）。
 *
 * Router 的回复里最多一个 ```super-agent:route 围栏块，块内是一份 JSON：
 *   {"version":2,"routes":[
 *     {"kind":"accept","title":"…","note":"路由说明"},
 *     {"kind":"attach","ticketId":"…","note":"路由说明","triggerId":"外部 Source Trigger"},
 *     {"kind":"retry","ticketId":"…"},
 *     {"kind":"status","ticketId":"…"},
 *     {"kind":"notify","ticketId":"…","text":"已核实的事实"},
 *     {"kind":"stop","ticketId":"…"},
 *     {"kind":"ignore","reason":"…"}]}
 *
 * attach 与 retry 分得很开：attach 把这条人消息投给一次**还活着**的执行，复用代次；
 * retry 让一张 open 但已经没有活执行的工单起新一代。把「重跑」写成 attach 只会得到
 * 一条投不出去的人消息，所以两个动词必须分开。
 *
 * status 是唯一允许在「收尾缺 Report」后使用的恢复动作：向同一 Worker 会话补一条
 * 只读状态请求，不建新一代、不中止后台作业。notify 只传已核实的事实，不构成授权。
 *
 * 工单目标不在这个协议里：宿主按 sourceRequestId 取原话并保留后续约束（见 routerRunner），
 * `note` 只放路由背景或人明确给出的约束 —— 转述与扩写进不了 Worker 的视野。
 *
 * 严格校验，失败一律抛稳定错误码（refused 类），不猜意图：
 *   routeNotUnique   — 出现多个块（相互矛盾的路由指令不能任选其一执行）
 *   routeUnparsable  — JSON 无法解析
 *   routeInvalid     — 根字段缺失/版本不符/越界条数/未知根字段
 * 单条指令的字段错误不再拖垮整块：坏的那条进 `rejected`，好的照常执行（与原型
 * per-item refused 同一取向）。没有块是正常路径（纯闲聊），返回空 routes，不报错。
 *
 * 授权边界：解析出来的只是「建议路由」，实际建单仍走 Domain.dispatch ——
 * Decision/Mandate 与幂等键都由领域侧生成，模型拿不到授权（设计 §8.4）。
 */
import { SUPER_AGENT_ROUTE_FENCE } from '@/shared/channels/superAgent'
import { superAgentError } from './errors'

/** 一次回复最多给出的路由指令数：再多说明 Router 在拆碎一件事，宁可退回给人看。 */
export const MAX_ROUTER_ROUTES = 4

/**
 * 路由说明的长度上限（设计 §B.11「路由说明 ≤30 字」）。
 * 卡这个字数不是为了排版：装得下实现计划的字段一定会被拿来写实现计划。
 */
export const MAX_ROUTE_NOTE_CHARS = 30

/** notify 是给 Worker 的事实旁注，上限只容得下结论，容不下任务书。 */
export const MAX_ROUTE_NOTIFY_CHARS = 200

const ROUTE_BLOCK_PATTERN = new RegExp(
  `(^|\\n)[ \\t]*\`\`\`${SUPER_AGENT_ROUTE_FENCE}[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n?\`\`\``,
  'g',
)

const ROOT_FIELDS = new Set(['version', 'routes'])
/** 每种 kind 允许的字段；多一个就按 routeInvalid 拒，不静默忽略。 */
const ROUTE_FIELDS: Record<SuperAgentRouteKind, ReadonlySet<string>> = {
  accept: new Set(['kind', 'title', 'note', 'sourceRequestId', 'resumeTicketId']),
  attach: new Set(['kind', 'ticketId', 'note', 'triggerId']),
  // retry 不带 note：新一代的目标仍是人的原话，路由旁注在这里没有可落的位置，
  // 留个字段只会被当成"写了就会传给 Worker"。
  retry: new Set(['kind', 'ticketId']),
  status: new Set(['kind', 'ticketId']),
  notify: new Set(['kind', 'ticketId', 'text']),
  stop: new Set(['kind', 'ticketId', 'note']),
  ignore: new Set(['kind', 'reason']),
}

const ROUTE_KINDS = new Set<string>(Object.keys(ROUTE_FIELDS))

export type SuperAgentRouteKind =
  | 'accept'
  | 'attach'
  | 'retry'
  | 'status'
  | 'notify'
  | 'stop'
  | 'ignore'

export type SuperAgentRouteAction =
  | { kind: 'accept'; title: string; note: string | null; sourceRequestId?: string; resumeTicketId?: string }
  | { kind: 'attach'; ticketId: string; note: string | null; triggerId?: string }
  | { kind: 'retry'; ticketId: string }
  | { kind: 'status'; ticketId: string }
  | { kind: 'notify'; ticketId: string; text: string }
  | { kind: 'stop'; ticketId: string; note: string | null }
  | { kind: 'ignore'; reason: string | null }

/** 单条指令的拒绝事实：坏的那条不影响同块其它指令。 */
export interface SuperAgentRejectedRoute {
  index: number
  kind: SuperAgentRouteKind | 'unknown'
  code: string
  /** 具体字段（来自错误参数），便于测试与审计。 */
  field?: string
}

export interface ParsedSuperAgentRoute {
  routes: SuperAgentRouteAction[]
  /** 字段级被拒的指令；由 RouterRunner 逐条回报 [路由未执行]。 */
  rejected: SuperAgentRejectedRoute[]
  /** 命中的原文块（审计用；不进入任何 UI 投影）。 */
  raw: string | null
}

function errorCode(err: unknown): string {
  return err && typeof err === 'object' && 'code' in err
    ? String((err as { code: unknown }).code)
    : 'routeInvalid'
}

function rejectedField(err: unknown): string | undefined {
  if (!err || typeof err !== 'object' || !('params' in err)) return undefined
  const field = (err as { params?: Record<string, unknown> }).params?.field
  return typeof field === 'string' ? field : undefined
}

function rejectedKind(value: unknown): SuperAgentRouteKind | 'unknown' {
  if (typeof value !== 'object' || value === null) return 'unknown'
  const kind = (value as Record<string, unknown>).kind
  if (typeof kind !== 'string') return 'unknown'
  const trimmed = kind.trim()
  return ROUTE_KINDS.has(trimmed) ? (trimmed as SuperAgentRouteKind) : 'unknown'
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw superAgentError('routeInvalid', { field })
  }
  return value.trim()
}

/** `note` 可缺省；给了就必须是有界的路由说明，不是任务书。 */
function optionalNote(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null
  const note = requireNonEmptyString(value, field)
  if (note.length > MAX_ROUTE_NOTE_CHARS) {
    throw superAgentError('routeInvalid', { field: `${field}.length` })
  }
  return note
}

function optionalReason(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null
  return requireNonEmptyString(value, field)
}

/** 提取回复中的全部块原文。 */
export function findSuperAgentRouteBlocks(text: string): string[] {
  const blocks: string[] = []
  for (const match of text.matchAll(ROUTE_BLOCK_PATTERN)) {
    blocks.push((match[2] ?? '').trim())
  }
  return blocks
}

function toRouteAction(value: unknown, index: number): SuperAgentRouteAction {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw superAgentError('routeInvalid', { field: `routes[${index}]` })
  }
  const route = value as Record<string, unknown>
  // kind 是判别式，不是内容：多余的空白来自 JSON 排版，trim 它不算猜意图。
  const rawKind = typeof route.kind === 'string' ? route.kind.trim() : route.kind
  if (typeof rawKind !== 'string' || !ROUTE_KINDS.has(rawKind)) {
    throw superAgentError('routeInvalid', { field: `routes[${index}].kind` })
  }
  const kind = rawKind as SuperAgentRouteKind
  for (const field of Object.keys(route)) {
    if (!ROUTE_FIELDS[kind].has(field)) {
      throw superAgentError('routeInvalid', { field: `routes[${index}].${field}` })
    }
  }
  const note = optionalNote(route.note, `routes[${index}].note`)
  if (kind === 'accept') {
    return {
      kind,
      title: requireNonEmptyString(route.title, `routes[${index}].title`),
      note,
      ...(route.sourceRequestId !== undefined
        ? { sourceRequestId: requireNonEmptyString(route.sourceRequestId, `routes[${index}].sourceRequestId`) }
        : {}),
      ...(route.resumeTicketId !== undefined
        ? { resumeTicketId: requireNonEmptyString(route.resumeTicketId, `routes[${index}].resumeTicketId`) }
        : {}),
    }
  }
  if (kind === 'ignore') {
    return { kind, reason: optionalReason(route.reason, `routes[${index}].reason`) }
  }
  if (kind === 'retry') {
    return { kind, ticketId: requireNonEmptyString(route.ticketId, `routes[${index}].ticketId`) }
  }
  if (kind === 'status') {
    return { kind, ticketId: requireNonEmptyString(route.ticketId, `routes[${index}].ticketId`) }
  }
  if (kind === 'notify') {
    const text = requireNonEmptyString(route.text, `routes[${index}].text`)
    if (text.length > MAX_ROUTE_NOTIFY_CHARS) {
      throw superAgentError('routeInvalid', { field: `routes[${index}].text.length` })
    }
    return { kind, ticketId: requireNonEmptyString(route.ticketId, `routes[${index}].ticketId`), text }
  }
  // attach 可携带外部 Source Trigger：宿主据此绑定 Trigger 并订阅整条 Thread；
  // 桌面消息没有 triggerId，继续走 ticketMessage。
  const triggerId =
    route.triggerId === undefined
      ? undefined
      : requireNonEmptyString(route.triggerId, `routes[${index}].triggerId`)
  return {
    kind,
    ticketId: requireNonEmptyString(route.ticketId, `routes[${index}].ticketId`),
    note,
    ...(triggerId !== undefined ? { triggerId } : {}),
  }
}

/**
 * 解析整条 Router 回复。
 *
 * 无块 → `{routes: [], rejected: [], raw: null}`（纯对话，正常路径）；
 * 有块 → 根级严格校验后逐条解析：坏的指令进 rejected，好的照常执行。
 */
export function parseSuperAgentRouteText(text: string): ParsedSuperAgentRoute {
  const blocks = findSuperAgentRouteBlocks(text)
  if (blocks.length === 0) return { routes: [], rejected: [], raw: null }
  if (blocks.length > 1) throw superAgentError('routeNotUnique')

  const raw = blocks[0]
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw superAgentError('routeUnparsable')
  }

  const record = value as Record<string, unknown>
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    throw superAgentError('routeInvalid', { field: 'root' })
  }
  for (const field of Object.keys(record)) {
    if (!ROOT_FIELDS.has(field)) throw superAgentError('routeInvalid', { field })
  }
  if (record.version !== 2) throw superAgentError('routeInvalid', { field: 'version' })

  const routesRaw = record.routes
  if (!Array.isArray(routesRaw) || routesRaw.length === 0) {
    throw superAgentError('routeInvalid', { field: 'routes' })
  }
  if (routesRaw.length > MAX_ROUTER_ROUTES) {
    throw superAgentError('routeInvalid', { field: 'routes.length' })
  }

  const routes: SuperAgentRouteAction[] = []
  const rejected: SuperAgentRejectedRoute[] = []
  routesRaw.forEach((item, index) => {
    try {
      routes.push(toRouteAction(item, index))
    } catch (err) {
      // 单条字段错误不拖垮整块：其余指令照常执行，坏的那条作为事实回报。
      const field = rejectedField(err)
      rejected.push({
        index,
        kind: rejectedKind(item),
        code: errorCode(err),
        ...(field !== undefined ? { field } : {}),
      })
    }
  })

  return { routes, rejected, raw }
}
