/**
 * 工单依赖边（P1）：把 `ticket.dependsOn` 翻译成调度器能用的三态。
 *
 * 依赖满足的口径：
 *  - 依赖票 `ended(completed/merged/closed)` —— 已完成；
 *  - 依赖票最新 Report 为 `ready` —— 工作产物已交付、等人验收，后续工单可以开始。
 *    `ready` 不是"已完成"，但在共享工作区/串行链里它已经具备被依赖的条件。
 *  - 依赖票 `blocked/failed` 或 `ended(stopped/dropped)` —— 挡住本票，等人工处置。
 *
 * 一旦有依赖被挡住，本票不再自动起跑；不让"依赖失败"被当成"依赖完成"继续往下跑。
 */
import type { SuperAgentDomainState, SuperAgentTicket } from './model'
import { latestAssignmentOf } from './stage'

export type SuperAgentDependencyStatus = 'satisfied' | 'waiting' | 'blocked'

export interface SuperAgentDependencyState {
  status: SuperAgentDependencyStatus
  /** 尚未完成、仍在排队或执行的依赖票。 */
  waitingOn: string[]
  /** 已失败/停止/丢弃、需要人工处理的依赖票。 */
  blockedBy: string[]
}

const SATISFIED_OUTCOMES = new Set(['completed', 'merged', 'closed'])
const BLOCKED_REPORT_KINDS = new Set(['blocked', 'failed'])

export function dependencyStateOf(
  state: SuperAgentDomainState,
  ticket: SuperAgentTicket,
): SuperAgentDependencyState {
  const waitingOn: string[] = []
  const blockedBy: string[] = []

  for (const depId of ticket.dependsOn ?? []) {
    const dependency = state.tickets[depId]
    // 悬空依赖（工单被删/快照损坏）按挡住处理：宁可停下等人，也不假装满足。
    if (!dependency) {
      blockedBy.push(depId)
      continue
    }
    if (dependency.state === 'ended') {
      const outcome = dependency.ended?.outcome ?? 'completed'
      if (!SATISFIED_OUTCOMES.has(outcome)) blockedBy.push(depId)
      continue
    }
    const latest = latestAssignmentOf(
      dependency.assignmentIds.map((id) => state.assignments[id]),
    )
    const kind = latest?.report?.kind
    if (kind === 'ready') continue
    if (kind !== undefined && BLOCKED_REPORT_KINDS.has(kind)) {
      blockedBy.push(depId)
      continue
    }
    waitingOn.push(depId)
  }

  if (blockedBy.length > 0) return { status: 'blocked', waitingOn, blockedBy }
  if (waitingOn.length > 0) return { status: 'waiting', waitingOn, blockedBy }
  return { status: 'satisfied', waitingOn, blockedBy }
}

export function dependenciesSatisfied(
  state: SuperAgentDomainState,
  ticket: SuperAgentTicket,
): boolean {
  return dependencyStateOf(state, ticket).status === 'satisfied'
}
