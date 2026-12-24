/**
 * 分析票的依赖计划（P3）：落库与展开标记。
 *
 * 计划不是新授权：它只把人的原话拆成可独立执行的条目，范围必须能在人的原话里
 * 找到。领域侧只校验结构（唯一 ref、无环、有界），"范围是否属于人说的话"由
 * 宿主在展开前校验（见 service/planExpansion.ts）。
 */
import { superAgentError } from '../errors'
import { canonical, type DomainCore } from './core'
import type { SuperAgentPlanItem, SuperAgentTicketPlan } from '../model'
import type {
  MarkTicketPlanExpandedInput,
  MarkTicketPlanExpandedResult,
  RecordTicketPlanInput,
  RecordTicketPlanResult,
} from './types'

export const MAX_PLAN_ITEMS = 20
const MAX_PLAN_TITLE_CHARS = 60
const MAX_PLAN_SCOPE_CHARS = 500

function assertPlanItems(items: SuperAgentPlanItem[]): void {
  if (!Array.isArray(items) || items.length === 0 || items.length > MAX_PLAN_ITEMS) {
    throw superAgentError('planInvalid', { field: 'items' })
  }
  const refs = new Set<string>()
  for (const item of items) {
    if (typeof item.ref !== 'string' || item.ref.trim() === '' || refs.has(item.ref)) {
      throw superAgentError('planInvalid', { field: 'items.ref' })
    }
    if (typeof item.title !== 'string' || item.title.trim() === '') {
      throw superAgentError('planInvalid', { field: 'items.title' })
    }
    if (item.title.length > MAX_PLAN_TITLE_CHARS) {
      throw superAgentError('planInvalid', { field: 'items.title.length' })
    }
    if (typeof item.scope !== 'string' || item.scope.trim() === '') {
      throw superAgentError('planInvalid', { field: 'items.scope' })
    }
    if (item.scope.length > MAX_PLAN_SCOPE_CHARS) {
      throw superAgentError('planInvalid', { field: 'items.scope.length' })
    }
    refs.add(item.ref)
  }

  for (const item of items) {
    if (!Array.isArray(item.dependsOn)) {
      throw superAgentError('planInvalid', { field: 'items.dependsOn' })
    }
    for (const dep of item.dependsOn) {
      if (dep === item.ref || !refs.has(dep)) {
        throw superAgentError('planInvalid', { field: 'items.dependsOn' })
      }
    }
  }

  // 环检测：计划必须先是一张 DAG，宿主才敢按拓扑展开。
  const byRef = new Map(items.map((item) => [item.ref, item]))
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (ref: string): void => {
    if (visited.has(ref)) return
    if (visiting.has(ref)) throw superAgentError('planInvalid', { field: 'items.dependsOn' })
    visiting.add(ref)
    for (const dep of byRef.get(ref)?.dependsOn ?? []) visit(dep)
    visiting.delete(ref)
    visited.add(ref)
  }
  for (const item of items) visit(item.ref)
}

export function createPlanCommands(core: DomainCore) {
  const { atNow, requireTicket, nextOrdinal } = core

  function recordTicketPlan(input: RecordTicketPlanInput): RecordTicketPlanResult {
    const ticket = requireTicket(input.ticketId)
    if (ticket.state === 'ended') throw superAgentError('ticketEnded', { ticketId: ticket.ticketId })
    if (!ticket.planning) throw superAgentError('planInvalid', { field: 'planning' })
    assertPlanItems(input.items)

    const existing = ticket.plan
    if (existing) {
      if (existing.planId === input.planId) {
        if (canonical(existing.items) !== canonical(input.items)) {
          throw superAgentError('conflict', { key: 'plan' })
        }
        return { plan: existing, duplicate: true }
      }
      // 已展开的计划是审计事实，不能被另一份计划顶替。
      if (existing.expandedAt !== null) {
        throw superAgentError('planAlreadyExpanded', { ticketId: ticket.ticketId })
      }
    }

    const plan: SuperAgentTicketPlan = {
      planId: input.planId,
      createdAt: atNow(input.at),
      items: input.items.map((item) => ({
        ref: item.ref,
        title: item.title,
        scope: item.scope,
        dependsOn: [...item.dependsOn],
      })),
      expandedAt: null,
      expandedTicketIds: [],
    }
    ticket.plan = plan
    // 计划落库是领域事实：推进 seq，让投影/快照水位感知变化。
    nextOrdinal()
    return { plan, duplicate: false }
  }

  function markTicketPlanExpanded(
    input: MarkTicketPlanExpandedInput,
  ): MarkTicketPlanExpandedResult {
    const ticket = requireTicket(input.ticketId)
    const plan = ticket.plan
    if (!plan || plan.planId !== input.planId) {
      throw superAgentError('planInvalid', { field: 'planId' })
    }
    if (plan.expandedAt !== null) return { plan, duplicate: true }
    plan.expandedAt = atNow(input.at)
    plan.expandedTicketIds = [...new Set(input.ticketIds)]
    nextOrdinal()
    return { plan, duplicate: false }
  }

  return { recordTicketPlan, markTicketPlanExpanded }
}

export type PlanCommands = ReturnType<typeof createPlanCommands>
