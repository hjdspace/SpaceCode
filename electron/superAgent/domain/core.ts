/**
 * 领域状态与跨命令共享的底层辅助（从 domain.ts 拆出）。
 *
 * 命令簇模块只依赖这里暴露的 state / 时钟 / 序号 / 查表等最小能力，
 * 不各自持有状态，保证单写者语义不被拆分破坏。
 */
import { randomUUID } from 'crypto'
import { superAgentError } from '../errors'
import {
  cloneSuperAgentPolicy,
  DEFAULT_SUPER_AGENT_POLICY,
} from '../policy'
import { deriveTicketStage, type TicketStageFacts } from '../stage'
import type {
  SuperAgentDomainState,
  SuperAgentExecutionMode,
  SuperAgentExecutionPolicy,
  SuperAgentIdempotencyEntry,
  SuperAgentThread,
  SuperAgentTicket,
  SuperAgentTicketStage,
  SuperAgentWorkerActionAudit,
  SuperAgentWorktreeMode,
} from '../model'
import {
  DEFAULT_EXECUTION_POLICY,
  DEFAULT_SUBSCRIPTION_TTL_MS,
  PARALLEL_MIN_WORKERS,
} from './constants'
import { normalizeSuperAgentMaxWorkers } from '@/shared/channels/superAgent'
import type { SetExecutionPolicyInput, SuperAgentDomainOptions } from './types'

export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
    .join(',')}}`
}

function newThread(threadId: string, source: string): SuperAgentThread {
  return {
    threadId,
    source,
    title: null,
    triggerIds: [],
    subscriptions: [],
    contextTriggerIds: [],
    pendingTriggerIds: [],
    evaluating: false,
    expired: 0,
    correlatedThreadIds: [],
    meta: {},
  }
}

/**
 * T12 #82：解析目标执行策略（纯函数）—— worktree 由 mode 派生，上限校验
 * serial=1、parallel=2–maxWorkersCap（缺省为设置可配的安全阀，默认 10）。
 * setExecutionPolicy 与 service 闸门共用，保证派生逻辑单一出处。
 */
export function resolveExecutionPolicy(
  input: SetExecutionPolicyInput,
  maxWorkersCap?: number,
): SuperAgentExecutionPolicy {
  const mode: SuperAgentExecutionMode = input.mode
  if (mode !== 'serial' && mode !== 'parallel') {
    throw superAgentError('invalidWorkerLimit', { mode })
  }
  const cap = normalizeSuperAgentMaxWorkers(maxWorkersCap)
  const maxWorkers = input.maxWorkers ?? (mode === 'parallel' ? PARALLEL_MIN_WORKERS : 1)
  if (
    !Number.isInteger(maxWorkers) ||
    (mode === 'serial'
      ? maxWorkers !== 1
      : maxWorkers < PARALLEL_MIN_WORKERS || maxWorkers > cap)
  ) {
    throw superAgentError('invalidWorkerLimit', { maxWorkers, mode })
  }
  // 并行强制 per-ticket worktree（共享目录并行写被代码拒绝）；
  // 串行回共享根目录。
  const worktree: SuperAgentWorktreeMode = mode === 'parallel' ? 'per-ticket' : 'none'
  if (mode === 'parallel' && worktree !== 'per-ticket') {
    // 结构上不可达（worktree 由 mode 派生）；保留防御以守住「并行必须 worktree」
    throw superAgentError('parallelRequiresWorktree', { mode })
  }
  return { mode, maxWorkers, worktree }
}

/** 命令簇共享的最小领域上下文：状态 + 时钟/序号 + 查表辅助。 */
export interface DomainCore {
  readonly state: SuperAgentDomainState
  readonly evalTtlMs: number
  readonly subscriptionTtlMs: number
  newId(kind: string): string
  atNow(at?: string): string
  nextOrdinal(): number
  recordWorkerAction(
    entry: Omit<SuperAgentWorkerActionAudit, 'reason'> & { reason?: string | null },
  ): void
  ensureThread(threadId: string, source: string): SuperAgentThread
  requireTicket(ticketId: string): SuperAgentTicket
  factsOf(ticket: SuperAgentTicket): TicketStageFacts
  stageOf(ticketId: string): SuperAgentTicketStage
  findByIdempotencyKey(key: string): SuperAgentIdempotencyEntry | undefined
  assertSameFact(existing: SuperAgentIdempotencyEntry, fingerprint: string): void
  /** 当前生效的并行上限（设置可配，非法值回落默认）。 */
  parallelMaxWorkersCap(): number
}

export function createDomainCore(options: SuperAgentDomainOptions = {}): DomainCore {
  const now = options.now ?? (() => new Date())
  const newId = options.newId ?? ((kind: string) => `${kind}-${randomUUID()}`)
  const evalTtlMs = options.evalTtlMs ?? 60_000
  const subscriptionTtlMs = options.subscriptionTtlMs ?? DEFAULT_SUBSCRIPTION_TTL_MS
  const parallelMaxWorkersCap = (): number =>
    normalizeSuperAgentMaxWorkers(options.parallelMaxWorkersCap?.())
  const fresh = (): SuperAgentDomainState => ({
    seq: 0,
    triggers: {},
    threads: {},
    tickets: {},
    assignments: {},
    decisions: {},
    inputs: {},
    mandates: {},
    reports: {},
    attentions: {},
    idempotency: {},
    handbacks: [],
    paused: false,
    pausedAt: null,
    executionPolicy: { ...DEFAULT_EXECUTION_POLICY },
    policy: cloneSuperAgentPolicy(DEFAULT_SUPER_AGENT_POLICY),
    evals: {},
    outbox: {},
    workerActions: [],
  })
  const state: SuperAgentDomainState = options.initialState
    ? // 重水化：缺失字段补默认，已有事实原样保留；未知字段透传（前向兼容）。
      { ...fresh(), ...options.initialState }
    : fresh()

  // T20 #90：旧快照的 Eval 记录缺失 disposal 字段时补 null（缺失字段补默认）。
  for (const evalRecord of Object.values(state.evals)) {
    if (evalRecord.disposal === undefined) evalRecord.disposal = null
  }
  // #100：旧快照没有 Worker 指令审计列表时补空数组。
  if (!Array.isArray(state.workerActions)) state.workerActions = []
  // PA-16 / #145：旧工单没有 creator 字段时补 'router'（不伪造历史队友）。
  // 旧工单是迁移前由无名 Worker 建的，归属 Router 符合审计链完整要求。
  for (const ticket of Object.values(state.tickets)) {
    if (ticket.creator === undefined) ticket.creator = 'router'
    // 依赖边是本轮新增字段：旧快照没有依赖，补空数组而不是让调度器读到 undefined。
    if (!Array.isArray(ticket.dependsOn)) ticket.dependsOn = []
    if (ticket.planId === undefined) ticket.planId = null
    if (ticket.planning === undefined) ticket.planning = false
    if (ticket.plan === undefined) ticket.plan = null
    if (ticket.displayText === undefined) ticket.displayText = null
  }
  // 并行上限是可配置的全局安全阀：持久值高于当前上限时按上限收敛，避免设置
  // 调低后旧策略仍按原值调度。收敛只发生在装载时，不推进 seq（不是新事实）。
  if (state.executionPolicy.mode === 'parallel') {
    const cap = parallelMaxWorkersCap()
    if (state.executionPolicy.maxWorkers > cap) {
      state.executionPolicy = { ...state.executionPolicy, maxWorkers: cap }
    }
  }

  const atNow = (at?: string): string => at ?? now().toISOString()

  function nextOrdinal(): number {
    state.seq += 1
    return state.seq
  }

  /** #100：Worker 指令审计只追加；原因为空时落 null，避免空串混入展示。 */
  function recordWorkerAction(
    entry: Omit<SuperAgentWorkerActionAudit, 'reason'> & { reason?: string | null },
  ): void {
    const reason = typeof entry.reason === 'string' && entry.reason.trim() !== '' ? entry.reason.trim() : null
    state.workerActions.push({ ...entry, reason })
  }

  function ensureThread(threadId: string, source: string): SuperAgentThread {
    let thread = state.threads[threadId]
    if (!thread) {
      thread = newThread(threadId, source)
      state.threads[threadId] = thread
    }
    return thread
  }

  function requireTicket(ticketId: string): SuperAgentTicket {
    const ticket = state.tickets[ticketId]
    if (!ticket) throw superAgentError('ticketNotFound', { ticketId })
    return ticket
  }

  function factsOf(ticket: SuperAgentTicket): TicketStageFacts {
    return {
      ticket,
      assignments: ticket.assignmentIds.map((id) => state.assignments[id]),
      inputs: ticket.inputIds.map((id) => state.inputs[id]),
      attentions: Object.values(state.attentions).filter(
        (attention) => attention.ticketId === ticket.ticketId,
      ),
    }
  }

  function stageOf(ticketId: string): SuperAgentTicketStage {
    return deriveTicketStage(factsOf(requireTicket(ticketId)))
  }

  function findByIdempotencyKey(key: string): SuperAgentIdempotencyEntry | undefined {
    return state.idempotency[key]
  }

  /** 已存在相同键时校验载荷；不同则冲突，相同则由调用方返回原结果。 */
  function assertSameFact(existing: SuperAgentIdempotencyEntry, fingerprint: string): void {
    if (existing.fingerprint !== fingerprint) throw superAgentError('conflict', { key: existing.kind })
  }

  return {
    state,
    evalTtlMs,
    subscriptionTtlMs,
    newId,
    atNow,
    nextOrdinal,
    recordWorkerAction,
    ensureThread,
    requireTicket,
    factsOf,
    stageOf,
    findByIdempotencyKey,
    assertSameFact,
    parallelMaxWorkersCap,
  }
}
