/**
 * 程序层 Gate → 语义 Eval → Decision，以及续接前的 revalidate（从 domain.ts 拆出）。
 */
import { superAgentError } from '../errors'
import {
  clonePolicyAdmissions,
  clonePolicyRules,
  gateTrigger,
  type SuperAgentGateAdmission,
} from '../policy'
import { canonical, type DomainCore } from './core'
import type { TicketCommands } from './tickets'
import type { LifecycleCommands } from './lifecycle'
import type { SubscriptionCommands } from './subscriptions'
import type {
  DeliverEvalInput,
  DismissEvalInput,
  ExpireEvalInput,
  ExpireEvalResult,
  FilterTriggerInput,
  ReevaluateEvalInput,
  ReevaluateEvalResult,
  RevalidateTicketResult,
  SetPolicyInput,
  SetPolicyResult,
  StartEvalInput,
  SubmitEvalDecisionInput,
  SubmitEvalDecisionResult,
} from './types'
import type {
  SuperAgentAcceptMode,
  SuperAgentDecision,
  SuperAgentEval,
  SuperAgentMandate,
  SuperAgentMandateBasis,
  SuperAgentMandateStrength,
  SuperAgentPolicy,
  SuperAgentPolicyRule,
  SuperAgentSourceAdmission,
  SuperAgentThread,
  SuperAgentTicket,
  SuperAgentTrigger,
} from '../model'

export function createEvalCommands(
  core: DomainCore,
  tickets: TicketCommands,
  lifecycle: LifecycleCommands,
  subscriptions: SubscriptionCommands,
) {
  const { state, newId, atNow, nextOrdinal, evalTtlMs, requireTicket } = core
  const { newAssignmentForTicket } = tickets
  const { endTicketInternal } = lifecycle
  const { followupOwners } = subscriptions

  // ------------------------------------------------------------------
  // T16 #86：程序层 Gate → 语义 Eval → Decision（Policy 三模式与版本化）
  // ------------------------------------------------------------------

  /** T16 #86：超时重排 2 次，连续第 3 次记 unavailable。 */
  const MAX_EVAL_TIMEOUTS = 3

  function requireEval(evalId: string): SuperAgentEval {
    const evalRecord = state.evals[evalId]
    if (!evalRecord) throw superAgentError('evalNotFound', { evalId })
    return evalRecord
  }

  /** 校验 Policy 子项并归一成新快照（不落库）。 */
  function normalizePolicy(
    acceptMode: SuperAgentAcceptMode | undefined,
    rules: SuperAgentPolicyRule[] | undefined,
    admissions: SuperAgentSourceAdmission[] | undefined,
  ): Pick<SuperAgentPolicy, 'acceptMode' | 'rules' | 'admissions'> {
    const invalid = (field: string) => superAgentError('invalidPolicy', { field })
    if (acceptMode === undefined) acceptMode = state.policy.acceptMode
    if (acceptMode !== 'off' && acceptMode !== 'observe' && acceptMode !== 'auto') {
      throw invalid('acceptMode')
    }
    const nextRules = rules ?? state.policy.rules
    const ruleNames = new Set<string>()
    for (const rule of nextRules) {
      if (typeof rule?.name !== 'string' || rule.name.trim() === '') throw invalid('rules')
      if (typeof rule?.instruction !== 'string' || rule.instruction.trim() === '') {
        throw invalid('rules')
      }
      if (ruleNames.has(rule.name)) throw invalid('rules')
      ruleNames.add(rule.name)
    }
    const nextAdmissions = admissions ?? state.policy.admissions
    const sources = new Set<string>()
    for (const entry of nextAdmissions) {
      if (typeof entry?.source !== 'string' || entry.source.trim() === '') {
        throw invalid('admissions')
      }
      if (sources.has(entry.source)) throw invalid('admissions')
      sources.add(entry.source)
      for (const list of [entry.channels, entry.allowlist, entry.bots]) {
        if (!Array.isArray(list) || list.some((id) => typeof id !== 'string' || id === '')) {
          throw invalid('admissions')
        }
      }
    }
    return {
      acceptMode,
      rules: clonePolicyRules(nextRules),
      admissions: clonePolicyAdmissions(nextAdmissions),
    }
  }

  /**
   * T16 #86：Policy 变更。任一子项变化 version+1，并丢弃运行中
   * （queued/delivered）Eval：批次 Trigger 按新版本重排回队，
   * 旧版本的评估结果在提交口被拒绝（evalPolicyStale）。
   */
  function setPolicy(input: SetPolicyInput): SetPolicyResult {
    const next = normalizePolicy(input.acceptMode, input.rules, input.admissions)
    const changed =
      canonical(next) !==
      canonical({
        acceptMode: state.policy.acceptMode,
        rules: state.policy.rules,
        admissions: state.policy.admissions,
      })
    const discardedEvalIds: string[] = []
    if (changed) {
      state.policy = { version: state.policy.version + 1, ...next }
      for (const evalRecord of Object.values(state.evals)) {
        if (evalRecord.state !== 'queued' && evalRecord.state !== 'delivered') continue
        evalRecord.state = 'discarded'
        const thread = state.threads[evalRecord.threadId]
        if (thread) {
          thread.evaluating = false
          // 丢弃不是超时：按新版本重排后的批次重新获得完整的重排配额。
          thread.expired = 0
          requeueTriggers(thread, evalRecord.triggerIds)
        }
        discardedEvalIds.push(evalRecord.evalId)
      }
      nextOrdinal()
    }
    return { policy: state.policy, changed, discardedEvalIds }
  }

  /** T16 #86：程序层过滤落库 —— Trigger 记原因码并退出 Eval 候选（幂等，首个原因码生效）。 */
  function filterTrigger(input: FilterTriggerInput): SuperAgentTrigger {
    const trigger = state.triggers[input.triggerId]
    if (!trigger) throw superAgentError('triggerNotFound', { triggerId: input.triggerId })
    // 已过滤（含断档重放/策略变化后原因码不同）幂等返回：首个原因码为准，
    // 不因重放换码而报错 —— 否则重放会被 Ingestor 误判为坏事件进隔离区。
    if (trigger.disposition.filtered !== null) return trigger
    trigger.disposition.filtered = input.reason
    for (const thread of Object.values(state.threads)) {
      const pendingIndex = thread.pendingTriggerIds.indexOf(trigger.triggerId)
      if (pendingIndex >= 0) thread.pendingTriggerIds.splice(pendingIndex, 1)
    }
    nextOrdinal()
    return trigger
  }

  /** 批次 Trigger 回队（保持时序；已在队中不重复入队）。 */
  function requeueTriggers(thread: SuperAgentThread, triggerIds: string[]): void {
    for (const triggerId of triggerIds) {
      const trigger = state.triggers[triggerId]
      if (trigger) trigger.disposition.requeued = true
      if (!thread.pendingTriggerIds.includes(triggerId)) thread.pendingTriggerIds.push(triggerId)
    }
  }

  /**
   * T16 #86：按 Thread 建批进入语义 Eval（串行）。批次 = 该 Thread 全部
   * pending 候选，经当前 Policy 重新过程序层 Gate：不再准入的落原因码，
   * 准入的聚合批次强度（任一 bot → 整批按 bot 处理，不能借批次显式请求）。
   */
  function startEval(input: StartEvalInput): SuperAgentEval {
    const thread = state.threads[input.threadId]
    if (!thread) throw superAgentError('threadNotFound', { threadId: input.threadId })
    if (thread.evaluating) throw superAgentError('evalBusy', { threadId: input.threadId })
    if (state.policy.acceptMode === 'off') {
      throw superAgentError('acceptModeOff', { threadId: input.threadId })
    }

    const at = atNow(input.at)
    const admitted: { triggerId: string; gate: Exclude<SuperAgentGateAdmission, { admitted: false }> }[] = []
    let anyExplicit = false
    for (const triggerId of [...thread.pendingTriggerIds]) {
      const trigger = state.triggers[triggerId]
      if (!trigger) continue
      // T17 #87 fast path 防御：仍有存活 owner 的人消息归 Worker 裁决，
      // 不进 Eval（正常流程不会入队；此处兜底拦下陈旧队列里的持有消息）。
      if (trigger.human && followupOwners(triggerId).length > 0) continue
      const gate = gateTrigger(state.policy, trigger)
      if (!gate.admitted) {
        filterTrigger({ triggerId, reason: gate.filtered })
        continue
      }
      if (gate.strength === 'explicit') anyExplicit = true
      admitted.push({ triggerId, gate })
    }
    if (admitted.length === 0) throw superAgentError('evalEmpty', { threadId: input.threadId })

    // 聚合：整批都是 bot 才按 bot 处理（bot 不能借批次显式请求/停止）；
    // 混入人消息的批次按人消息授权判定。
    const allBots = admitted.every((item) => item.gate.bot)
    const strength: SuperAgentMandateStrength = allBots || !anyExplicit ? 'inferred' : 'explicit'
    const basis: SuperAgentMandateBasis = allBots
      ? 'bot'
      : anyExplicit
        ? 'addressed'
        : 'admission'
    const primary = state.triggers[admitted[0]!.triggerId]!
    const evalRecord: SuperAgentEval = {
      evalId: newId('eval'),
      threadId: thread.threadId,
      triggerIds: admitted.map((item) => item.triggerId),
      policyVersion: state.policy.version,
      state: 'queued',
      strength,
      basis,
      bot: allBots,
      actor: primary.actor,
      createdAt: at,
      deliveredAt: null,
      deadlineAt: null,
      decision: null,
      disposal: null,
    }
    state.evals[evalRecord.evalId] = evalRecord
    const admittedIds = new Set(evalRecord.triggerIds)
    thread.pendingTriggerIds = thread.pendingTriggerIds.filter((id) => !admittedIds.has(id))
    thread.evaluating = true
    nextOrdinal()
    return evalRecord
  }

  /** T16 #86：候选送达 Router —— deadline 从这一刻起算（未送达不计时）。 */
  function deliverEval(input: DeliverEvalInput): SuperAgentEval {
    const evalRecord = requireEval(input.evalId)
    if (evalRecord.state !== 'queued') {
      throw superAgentError('conflict', { evalId: input.evalId, state: evalRecord.state })
    }
    const at = atNow(input.at)
    evalRecord.state = 'delivered'
    evalRecord.deliveredAt = at
    evalRecord.deadlineAt = new Date(Date.parse(at) + evalTtlMs).toISOString()
    nextOrdinal()
    return evalRecord
  }

  /**
   * T16 #86：deadline 到点检查。暂停期间不超时（恢复时顺延）；未到点/未送达
   * no-op。超时重排 2 次；连续第 3 次记 unavailable —— Trigger 扣住不回队，
   * 等待人工处置（unavailable 不是 ignore）。
   */
  function expireEval(input: ExpireEvalInput): ExpireEvalResult {
    const evalRecord = requireEval(input.evalId)
    if (evalRecord.state !== 'delivered' || evalRecord.deadlineAt === null) {
      return { eval: evalRecord, outcome: 'ignored' }
    }
    if (state.paused) return { eval: evalRecord, outcome: 'ignored' }
    const at = atNow(input.at)
    if (Date.parse(at) < Date.parse(evalRecord.deadlineAt)) {
      return { eval: evalRecord, outcome: 'ignored' }
    }
    const thread = state.threads[evalRecord.threadId]
    if (!thread) return { eval: evalRecord, outcome: 'ignored' }

    thread.expired += 1
    if (thread.expired >= MAX_EVAL_TIMEOUTS) {
      evalRecord.state = 'unavailable'
      evalRecord.decision = { action: 'unavailable', at, matchedRules: [], ticketId: null }
      thread.evaluating = false
      nextOrdinal()
      return { eval: evalRecord, outcome: 'unavailable' }
    }

    evalRecord.state = 'requeued'
    requeueTriggers(thread, evalRecord.triggerIds)
    thread.evaluating = false
    nextOrdinal()
    return { eval: evalRecord, outcome: 'requeued' }
  }

  /**
   * T20 #90：unavailable Eval 的人工处置 —— 重新评估。批次里未被其他工单
   * 消费的 Trigger 回队，连续超时计数清零（重新评估重置计数），Thread 可
   * 立即开新一轮评估；处置事实落 disposal 审计。
   */
  function reevaluateEval(input: ReevaluateEvalInput): ReevaluateEvalResult {
    const evalRecord = requireEval(input.evalId)
    if (evalRecord.state !== 'unavailable') {
      throw superAgentError('evalNotUnavailable', {
        evalId: input.evalId,
        state: evalRecord.state,
      })
    }
    const at = atNow(input.at)
    const thread = state.threads[evalRecord.threadId]
    if (!thread) throw superAgentError('threadNotFound', { threadId: evalRecord.threadId })

    // 已被其他工单消费的 Trigger 不抢归属（与 accept 去重同规则）。
    const requeuedTriggerIds = evalRecord.triggerIds.filter((triggerId) => {
      const trigger = state.triggers[triggerId]
      return trigger !== undefined && trigger.disposition.ticketIds.length === 0
    })
    requeueTriggers(thread, requeuedTriggerIds)
    thread.expired = 0
    thread.evaluating = false
    evalRecord.state = 'reevaluated'
    evalRecord.disposal = { action: 'reevaluated', at }
    nextOrdinal()
    return { eval: evalRecord, requeuedTriggerIds }
  }

  /**
   * T20 #90：unavailable Eval 的人工处置 —— 显式忽略。扣住的 Trigger
   * 释放但不回队（不阻塞 Thread、不再提示），处置事实落 disposal 审计。
   */
  function dismissEval(input: DismissEvalInput): SuperAgentEval {
    const evalRecord = requireEval(input.evalId)
    if (evalRecord.state !== 'unavailable') {
      throw superAgentError('evalNotUnavailable', {
        evalId: input.evalId,
        state: evalRecord.state,
      })
    }
    const at = atNow(input.at)
    const thread = state.threads[evalRecord.threadId]
    if (!thread) throw superAgentError('threadNotFound', { threadId: evalRecord.threadId })

    thread.expired = 0
    thread.evaluating = false
    evalRecord.state = 'dismissed'
    evalRecord.disposal = { action: 'dismissed', at }
    nextOrdinal()
    return evalRecord
  }

  /** auto 模式 accept 建单：Decision → Mandate（含命中规则）→ pending Assignment。 */
  function createEvalTicket(
    evalRecord: SuperAgentEval,
    triggerIds: string[],
    input: SubmitEvalDecisionInput,
    at: string,
  ): { ticket: SuperAgentTicket; decision: SuperAgentDecision } {
    const repoRoot = input.repoRoot as string
    const primary = state.triggers[triggerIds[0]]!
    const thread = state.threads[evalRecord.threadId]!
    const ticketId = newId('ticket')
    const mandate: SuperAgentMandate = {
      mandateId: newId('mandate'),
      ticketId,
      policyVersion: state.policy.version,
      strength: evalRecord.strength,
      basis: evalRecord.basis,
      actor: evalRecord.actor,
      scope: { repoRoot, paths: [] },
      matchedRules: [...new Set(input.matchedRules ?? [])],
      createdAt: at,
      revokedAt: null,
    }
    const ticket: SuperAgentTicket = {
      ticketId,
      title: primary.text,
      state: 'open',
      createdAt: at,
      origin: { triggerId: triggerIds[0], triggerIds: [...triggerIds] },
      mandateId: mandate.mandateId,
      threadId: evalRecord.threadId,
      assignmentIds: [],
      inputIds: [],
      answers: [],
      attentionId: null,
      execution: { name: 'main', directory: repoRoot, assignmentId: null },
      follows: [],
      dependsOn: [],
      planId: null,
      planning: false,
      plan: null,
      displayText: null,
      delivery: null,
      undelivered: [],
      reviewRemindedAt: null,
      ended: null,
      // PA-16 / #145：Eval auto-accept 是 Router 的授权建单路径
      creator: 'router',
    }
    for (const triggerId of triggerIds) {
      const trigger = state.triggers[triggerId]
      if (!trigger) continue
      if (!trigger.disposition.ticketIds.includes(ticketId)) {
        trigger.disposition.ticketIds.push(ticketId)
      }
      trigger.disposition.ackedAt = at
    }
    thread.subscriptions.push({ ticketId, attachedAt: at, contextOnly: false })
    state.mandates[mandate.mandateId] = mandate
    state.tickets[ticketId] = ticket

    const decision: SuperAgentDecision = {
      decisionId: newId('decision'),
      ticketId,
      triggerId: triggerIds[0],
      action: 'accept',
      source: primary.source,
      actor: evalRecord.actor,
      human: primary.human,
      policyVersion: state.policy.version,
      strength: evalRecord.strength,
      basis: evalRecord.basis,
      at,
    }
    state.decisions[ticketId] = decision

    newAssignmentForTicket(ticket, at, 'pending')
    return { ticket, decision }
  }

  /**
   * T16 #86：Router 提交语义裁决。重新校验 Policy 版本（旧版本不得落地）、
   * matchedRules 合法性、bot 限制与触发器去重；observe 只记录「本会接受」，
   * auto 建单；stop 结束订阅该 Thread 的开放工单（bot 拒绝，无对象降级 ignore）。
   */
  function submitEvalDecision(input: SubmitEvalDecisionInput): SubmitEvalDecisionResult {
    const evalRecord = requireEval(input.evalId)
    if (evalRecord.state === 'decided') {
      const ticket = evalRecord.decision?.ticketId
        ? (state.tickets[evalRecord.decision.ticketId] ?? null)
        : null
      const decision = ticket ? (state.decisions[ticket.ticketId] ?? null) : null
      return { eval: evalRecord, ticket, decision, duplicate: true }
    }
    if (evalRecord.policyVersion !== state.policy.version) {
      throw superAgentError('evalPolicyStale', {
        evalId: input.evalId,
        evalPolicyVersion: evalRecord.policyVersion,
        policyVersion: state.policy.version,
      })
    }
    if (evalRecord.state !== 'delivered') {
      throw superAgentError('evalNotDelivered', {
        evalId: input.evalId,
        state: evalRecord.state,
      })
    }
    const at = atNow(input.at)
    const matchedRules = [...new Set(input.matchedRules ?? [])]
    if (
      matchedRules.some((name) => !state.policy.rules.some((rule) => rule.name === name))
    ) {
      throw superAgentError('invalidPolicy', { evalId: input.evalId, field: 'matchedRules' })
    }
    const thread = state.threads[evalRecord.threadId]
    if (!thread) throw superAgentError('threadNotFound', { threadId: evalRecord.threadId })

    let action = input.action
    let ticket: SuperAgentTicket | null = null
    let decision: SuperAgentDecision | null = null

    if (action === 'stop') {
      // bot 不能显式请求、不能 stop。
      if (evalRecord.bot) throw superAgentError('botForbidden', { evalId: input.evalId })
      const openTickets = thread.subscriptions
        .filter((subscription) => !subscription.contextOnly)
        .map((subscription) => state.tickets[subscription.ticketId])
        .filter((target): target is SuperAgentTicket => target !== undefined && target.state === 'open')
      if (openTickets.length === 0) {
        // 无对象 stop 降级为 ignore 落档（人工 stop 需要存活工单）。
        action = 'ignore'
      } else {
        for (const target of openTickets) {
          endTicketInternal(target, {
            outcome: 'stopped',
            by: 'policy',
            reason: 'eval-stop',
            at,
          })
        }
      }
    }

    if (action === 'accept') {
      if (state.policy.acceptMode === 'off') {
        throw superAgentError('acceptModeOff', { evalId: input.evalId })
      }
      if (state.policy.acceptMode === 'observe') {
        // observe：只记录「本会接受」，不建单（适合观察模型路由质量）。
      } else {
        // auto：去重 —— 已被其他工单消费的 Trigger 不参与建单。
        const included = evalRecord.triggerIds.filter((triggerId) => {
          const trigger = state.triggers[triggerId]
          return trigger !== undefined && trigger.disposition.ticketIds.length === 0
        })
        if (included.length === 0) {
          action = 'ignore'
        } else {
          if (typeof input.repoRoot !== 'string' || input.repoRoot === '') {
            throw superAgentError('invalidDispatch', { requestId: input.evalId })
          }
          ;({ ticket, decision } = createEvalTicket(evalRecord, included, input, at))
        }
      }
    }

    evalRecord.state = action === 'unavailable' ? 'unavailable' : 'decided'
    evalRecord.decision = {
      action,
      at,
      matchedRules,
      ticketId: ticket?.ticketId ?? null,
      ...(input.reason ? { reason: input.reason } : {}),
    }
    thread.evaluating = false
    // Router 真实响应（含模型自报 unavailable）打断连续超时序列，计数清零；
    // 超时路径（expireEval）保持计数作为升级护栏。
    thread.expired = 0
    nextOrdinal()
    return { eval: evalRecord, ticket, decision, duplicate: false }
  }

  /**
   * T16 #86：续接前 revalidate —— 按 Mandate 的来源 Trigger 在当前 Policy
   * 下重新过程序层 Gate；撤回/不再准入/授权被降级（显式 → 推断，或被 bot 化）判失效。
   */
  function revalidateTicket(ticketId: string): RevalidateTicketResult {
    const ticket = requireTicket(ticketId)
    const mandate = state.mandates[ticket.mandateId]
    if (!mandate || mandate.revokedAt !== null) return { valid: false, reason: 'revoked' }
    const trigger = state.triggers[ticket.origin.triggerId]
    if (!trigger) return { valid: false, reason: 'missing' }
    const gate = gateTrigger(state.policy, trigger)
    if (!gate.admitted) return { valid: false, reason: gate.filtered }
    if (mandate.strength === 'explicit' && (gate.bot || gate.strength !== 'explicit')) {
      return { valid: false, reason: 'downgraded' }
    }
    return { valid: true, reason: null }
  }

  /** T16 #86：人工续接入口的公共闸门：revalidate 失效即拒绝续接。 */
  function assertMandateAdmitsContinuation(ticketId: string): void {
    const check = revalidateTicket(ticketId)
    if (!check.valid) {
      throw superAgentError('mandateRevoked', {
        ticketId,
        reason: check.reason ?? 'revoked',
      })
    }
  }

  return {
    setPolicy,
    filterTrigger,
    startEval,
    deliverEval,
    expireEval,
    reevaluateEval,
    dismissEval,
    submitEvalDecision,
    revalidateTicket,
    assertMandateAdmitsContinuation,
  }
}

export type EvalCommands = ReturnType<typeof createEvalCommands>
