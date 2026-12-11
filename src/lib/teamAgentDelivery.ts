/**
 * 队友投递在收件人 DM 里的落地与自动回流（#160）。
 *
 * 两条纯函数 + 一个编排入口，全部不依赖 Pinia：
 *  - `buildTeamDeliveryMessage`：把 Mailbox 投递变成 DM 里那条可见的用户消息
 *    （正文为空，展示全交给 HandoffBlock 的折叠块；metadata 带回复协议字段）；
 *  - `resolveDeliveryReply`：收件人回合结束时，判断本轮是否需要把答案自动
 *    回传给请求方（对应 OpenBot `auto-result:<turnId>:<messageId>` 规则）；
 *  - `deliverTeamMessage`：唤醒收件人 DM 的编排（发送 / 在飞时排队 / 去重）。
 *
 * 队列由 #162 提供；#162 未落地前，在飞回合期间到达的投递按会话暂存在
 * `pendingDeliveries`，回合收口后重放（TODO #162）。
 */
import {
  buildTeamAgentAutoResultBody,
  buildTeamAgentDeliveryPrompt,
  isTeamSendToolName,
  teamAgentDeliveryMessageId,
} from '@/shared/teamAgentTools'
import type { TeamDeliveryEvent, TeammateSummary } from '@/shared/channels/team'
import type { Message, MessageMetadata, TeamDeliveryMeta } from '@/types'

function parseTimestamp(iso: string): number {
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : Date.now()
}

/** 投递消息的可见正文留空：折叠块自己带来源、正文与是否期待回复。 */
export function buildTeamDeliveryMessage(event: TeamDeliveryEvent): Message {
  const teamDelivery: TeamDeliveryMeta = {
    mailboxMessageId: event.messageId,
    teamId: event.teamId,
    fromTeammateId: event.fromTeammateId,
    fromTeammateName: event.fromTeammateName,
    expectsReply: event.expectsReply,
    replyToMessageId: event.replyToMessageId,
  }
  const metadata: MessageMetadata = {
    handoffMessages: [{
      sourceName: event.fromTeammateName,
      sourceColor: undefined,
      timestamp: parseTimestamp(event.createdAt),
      body: event.body,
      expectsReply: event.expectsReply,
      ...(event.attachments && event.attachments.length > 0 ? { attachments: event.attachments } : {}),
    }],
    teamDelivery,
  }
  return {
    id: teamAgentDeliveryMessageId(event.messageId),
    role: 'user',
    content: '',
    timestamp: parseTimestamp(event.createdAt),
    metadata,
  }
}

/** 收件人引擎实际收到的正文：投递信封 + 队友原话。 */
export function buildDeliveryPrompt(event: TeamDeliveryEvent): string {
  return buildTeamAgentDeliveryPrompt(
    {
      id: event.messageId,
      fromTeammateId: event.fromTeammateId,
      expectsReply: event.expectsReply,
      replyToMessageId: event.replyToMessageId,
    },
    { id: event.fromTeammateId, name: event.fromTeammateName },
    event.body,
  )
}

export type DeliveryReplyDecision =
  | {
    kind: 'auto-reply'
    delivery: TeamDeliveryMeta
    /** 本轮最终可见答案（自动回流正文）。 */
    text: string
    /** 本轮收口 assistant 消息 id：与投递 messageId 拼成幂等键。 */
    turnId: string
    /** 回传目标（原消息的发件人）。 */
    recipientTeammateId: string
  }
  | {
    /** 本轮已经显式 send_message 回复过：只把投递标记为已答，不再自动回流。 */
    kind: 'answered'
    delivery: TeamDeliveryMeta
  }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 该消息里有没有回复这条投递的 send_message：认 replyToMessageId 命中，
 * 或者显式发给发件人且没指向别的消息。只按「收件人包含发件人」判定会把
 * 「顺手给同一个人派个新活」误当成回复，让真正的请求永远收不到结果。
 */
function hasExplicitReply(message: Message, senderTeammateId: string, mailboxMessageId: string): boolean {
  for (const call of message.toolCalls ?? []) {
    if (!isTeamSendToolName(call.name) || call.status === 'error') continue
    const input = call.input
    if (!isRecord(input)) continue
    const replyTo = typeof input.replyToMessageId === 'string' ? input.replyToMessageId.trim() : ''
    if (replyTo) {
      if (replyTo === mailboxMessageId) return true
      continue
    }
    const recipients = input.recipientAgentIds
    if (Array.isArray(recipients) && recipients.includes(senderTeammateId)) return true
  }
  return false
}

/**
 * 回合收口后的回流判定：从最近一条投递往前找，第一条仍期待回复的投递就是本轮
 * 要答的（对应 OpenBot「一轮把待答的请求都答掉」的语义，但同一轮只回一条）。
 * 本轮没有显式 `send_message` 回复它时，把本轮答案按 `expectsReply:false`
 * 回传；已答或 `expectsReply:false` 的投递（含自动回流结果本身）跳过。
 */
export function resolveDeliveryReply(messages: Message[]): DeliveryReplyDecision | null {
  let deliveryIndex = -1
  let delivery: TeamDeliveryMeta | null = null
  for (let i = messages.length - 1; i >= 0; i--) {
    const meta = messages[i].metadata?.teamDelivery
    if (!meta || meta.answered || !meta.expectsReply) continue
    deliveryIndex = i
    delivery = meta
    break
  }
  if (!delivery || deliveryIndex < 0) return null

  const tail = messages.slice(deliveryIndex + 1)
  if (tail.some(message => hasExplicitReply(message, delivery!.fromTeammateId, delivery!.mailboxMessageId))) {
    return { kind: 'answered', delivery }
  }

  let turnId = ''
  let answer = ''
  for (let i = tail.length - 1; i >= 0; i--) {
    const message = tail[i]
    if (message.role !== 'assistant') continue
    turnId = message.id
    answer = message.content ?? ''
    break
  }
  if (!turnId) return null

  return {
    kind: 'auto-reply',
    delivery,
    text: buildTeamAgentAutoResultBody(answer),
    turnId,
    recipientTeammateId: delivery.fromTeammateId,
  }
}

// ── 编排：把投递送进收件人 DM（投递即唤醒）──────────────────────────────

export interface TeamDeliveryDeps {
  /** 解析收件队友；未知返回 null。 */
  teammateById: (teammateId: string) => TeammateSummary | null
  /** 收件人的规范 DM 会话（按需创建，不 spawn）。 */
  ensureDmSession: (teammate: TeammateSummary) => Promise<{ id: string; messages: Message[] }>
  /** 该会话当前是否有在飞回合。 */
  isBusy: (sessionId: string) => boolean
  /** 消息是否已在会话里（重放去重）。 */
  hasMessage: (sessionId: string, messageId: string) => boolean
  /** 追加可见投递消息并落库。 */
  appendMessage: (sessionId: string, message: Message) => void | Promise<void>
  /** 把投递正文送进引擎（hideUserMessage）；`onAccepted` 在引擎接受后回调。 */
  dispatch: (sessionId: string, prompt: string, onAccepted?: () => void) => Promise<void>
  /** 投递已送达收件人：从「未交付」收件箱移出。只有真正送达才调用。 */
  markDelivered?: (event: TeamDeliveryEvent) => void
  log?: (message: string, detail?: unknown) => void
}

export interface TeamDeliveryOrchestrator {
  handle: (event: TeamDeliveryEvent) => Promise<void>
  /** 回合收口后重放暂存的投递（首次触发即尝试，在飞时留到下一次）。 */
  flushPending: (sessionId: string) => Promise<void>
  /** 取走 `expectsReply:false` 的上下文：收件人下一轮开始时与它的消息合成一轮。 */
  takeQueuedContext: (sessionId: string) => string[]
  /** 把待注入的上下文拼到用户正文前面（没有时原样返回）。 */
  withQueuedContext: (sessionId: string, content: string) => string
}

export function createTeamDeliveryOrchestrator(deps: TeamDeliveryDeps): TeamDeliveryOrchestrator {
  const pending = new Map<string, TeamDeliveryEvent[]>()
  const queuedContext = new Map<string, string[]>()
  const inFlight = new Map<string, Promise<void>>()

  async function dispatchOne(event: TeamDeliveryEvent): Promise<void> {
    const teammate = deps.teammateById(event.toTeammateId)
    if (!teammate) {
      deps.log?.('delivery dropped: unknown recipient', event.toTeammateId)
      return
    }
    const session = await deps.ensureDmSession(teammate)
    const targetSessionId = session.id
    const messageId = teamAgentDeliveryMessageId(event.messageId)
    if (deps.hasMessage(targetSessionId, messageId)) return
    // 投递落到收件人 DM：一条只带交接折叠块的用户消息（hideUserMessage 时仍会
    // 落进会话历史，所以重放靠 message id 去重，而不是靠引擎侧状态）。
    deps.appendMessage(targetSessionId, buildTeamDeliveryMessage(event))
    // expectsReply:false = 信息只读：不唤醒收件人，留到它下一轮开始时进上下文。
    if (!event.expectsReply) {
      const list = queuedContext.get(targetSessionId) ?? []
      list.push(buildDeliveryPrompt(event))
      queuedContext.set(targetSessionId, list)
      deps.markDelivered?.(event)
      return
    }
    try {
      await deps.dispatch(targetSessionId, buildDeliveryPrompt(event), () => deps.markDelivered?.(event))
    } catch (err) {
      // TODO(#162)：delivery 队列落地后，失败与在飞都改由持久队列重试。
      // 当前语义：在飞回合（TurnInFlightError）留到收口后重放，其他失败只记日志。
      const code = (err as { code?: unknown })?.code
      if (code === 'turn-in-flight') {
        queue(targetSessionId, event)
        return
      }
      deps.log?.('delivery dispatch failed', err)
    }
  }

  function queue(sessionId: string, event: TeamDeliveryEvent): void {
    const list = pending.get(sessionId) ?? []
    list.push(event)
    pending.set(sessionId, list)
  }

  async function run(sessionId: string, events: TeamDeliveryEvent[]): Promise<void> {
    for (const event of events) {
      // 前一条投递可能已经打开了回合：后面的留到下一次收口。
      if (deps.isBusy(sessionId)) {
        queue(sessionId, event)
        continue
      }
      await dispatchOne(event)
    }
  }

  async function flushPending(sessionId: string): Promise<void> {
    const queued = pending.get(sessionId)
    if (!queued || queued.length === 0) return
    if (deps.isBusy(sessionId)) return
    pending.delete(sessionId)
    const previous = inFlight.get(sessionId)
    const own = (previous ?? Promise.resolve()).then(() => run(sessionId, queued))
    inFlight.set(sessionId, own)
    try {
      await own
    } finally {
      if (inFlight.get(sessionId) === own) inFlight.delete(sessionId)
    }
  }

  async function handle(event: TeamDeliveryEvent): Promise<void> {
    // 回合在飞：不派发（会撞上 TurnInFlightError 且用户消息气泡早贴），排队等收口。
    if (deps.isBusy(event.sessionId)) {
      queue(event.sessionId, event)
      return
    }
    await dispatchOne(event)
  }

  function takeQueuedContext(sessionId: string): string[] {
    const list = queuedContext.get(sessionId)
    if (!list || list.length === 0) return []
    queuedContext.delete(sessionId)
    return list
  }

  function withQueuedContext(sessionId: string, content: string): string {
    const list = takeQueuedContext(sessionId)
    if (list.length === 0) return content
    return `${list.join('\n\n')}\n\n--- your message ---\n\n${content}`
  }

  return { handle, flushPending, takeQueuedContext, withQueuedContext }
}
