/**
 * Super Agent 单写者领域状态机（T03 #73）—— 公共入口。
 *
 * 实现按领域拆到同级命令簇模块：tickets / attentions / inputs / lifecycle /
 * evaluation / subscriptions / outbox / report，共享 core。本文件只做装配与
 * 原样 re-export，保持 `./domain` 的对外导入面不变。
 *
 * 一个 Domain 实例独占一份 `SuperAgentDomainState`，所有变更只能经公开命令进入；
 * 命令只追加领域事实，阶段由 ../stage.ts 派生。持久化与 IPC 由后续票接入，
 * 本模块不读写磁盘。
 *
 * 幂等：事件键 / UI requestId / Report 的 assignmentId+reportId / Outbox messageId。
 * 重复事实返回原结果；同一键但载荷不同属于冲突（除 Source 事件键，它由 Source
 * 负责重放语义，重复投递一律返回原 Trigger）。
 */
import { createDomainCore } from './core'
import { createTicketCommands } from './tickets'
import { createAttentionCommands } from './attentions'
import { createInputCommands } from './inputs'
import { createLifecycleCommands } from './lifecycle'
import { createEvalCommands, type EvalCommands } from './evaluation'
import { createSubscriptionCommands } from './subscriptions'
import { createOutboxCommands } from './outbox'
import { createPlanCommands } from './plans'
import { createReportCommands } from './report'
import type { SuperAgentDomain, SuperAgentDomainOptions } from './types'

export * from './types'
export { DEFAULT_EXECUTION_POLICY, SUPER_AGENT_OUTBOX_BACKOFF_BASE_MS, SUPER_AGENT_OUTBOX_BACKOFF_CAP_MS } from './constants'
export { resolveExecutionPolicy } from './core'
export { idempotencyKey } from '../idempotency'
export { DEFAULT_SUPER_AGENT_POLICY, gateTrigger } from '../policy'

export function createSuperAgentDomain(options: SuperAgentDomainOptions = {}): SuperAgentDomain {
  const core = createDomainCore(options)
  const tickets = createTicketCommands(core)
  const attentions = createAttentionCommands(core, tickets)
  const inputs = createInputCommands(core)
  // eval 命令簇同时被 lifecycle / subscriptions 反向调用；用 getter 延迟取，
  // 装配完成后才可能真正触发，避免构造期循环。
  const late: { evals?: EvalCommands } = {}
  const getEvals = (): EvalCommands => late.evals as EvalCommands
  const lifecycle = createLifecycleCommands(core, tickets, getEvals)
  const subscriptions = createSubscriptionCommands(core, tickets, lifecycle, getEvals)
  const evals = createEvalCommands(core, tickets, lifecycle, subscriptions)
  late.evals = evals
  const outbox = createOutboxCommands(core)
  const plans = createPlanCommands(core)
  const report = createReportCommands(core, lifecycle)

  return {
    state: core.state,
    intakeTrigger: tickets.intakeTrigger,
    createTicket: tickets.createTicket,
    dispatch: tickets.dispatch,
    startAssignment: tickets.startAssignment,
    launchAssignment: tickets.launchAssignment,
    endAssignment: tickets.endAssignment,
    addInput: tickets.addInput,
    answerAttention: attentions.answerAttention,
    requestPermission: attentions.requestPermission,
    answerPermission: attentions.answerPermission,
    withdrawPermission: attentions.withdrawPermission,
    requeueInput: inputs.requeueInput,
    deliverInput: inputs.deliverInput,
    markInputUncertain: inputs.markInputUncertain,
    failDelivery: inputs.failDelivery,
    report: report.report,
    recordTicketPlan: plans.recordTicketPlan,
    markTicketPlanExpanded: plans.markTicketPlanExpanded,
    endTicket: lifecycle.endTicket,
    ticketAccept: lifecycle.ticketAccept,
    ticketStop: lifecycle.ticketStop,
    ticketMessage: lifecycle.ticketMessage,
    retryTicket: lifecycle.retryTicket,
    recoverTicket: lifecycle.recoverTicket,
    markInputRead: lifecycle.markInputRead,
    pauseProject: lifecycle.pauseProject,
    resumeProject: lifecycle.resumeProject,
    markReviewReminded: lifecycle.markReviewReminded,
    setExecutionPolicy: lifecycle.setExecutionPolicy,
    setPolicy: evals.setPolicy,
    filterTrigger: evals.filterTrigger,
    startEval: evals.startEval,
    deliverEval: evals.deliverEval,
    expireEval: evals.expireEval,
    reevaluateEval: evals.reevaluateEval,
    dismissEval: evals.dismissEval,
    submitEvalDecision: evals.submitEvalDecision,
    revalidateTicket: evals.revalidateTicket,
    followupOwners: subscriptions.followupOwners,
    fastPathConsumed: subscriptions.fastPathConsumed,
    handbackInput: subscriptions.handbackInput,
    markUnrelated: subscriptions.markUnrelated,
    followForContext: subscriptions.followForContext,
    attachTicket: subscriptions.attachTicket,
    wakeTicket: subscriptions.wakeTicket,
    pruneExpiredSubscriptions: subscriptions.pruneExpiredSubscriptions,
    followThread: subscriptions.followThread,
    followsDone: subscriptions.followsDone,
    enqueueOutboxMessage: outbox.enqueueOutboxMessage,
    settleOutboxMessage: outbox.settleOutboxMessage,
    stageOf: core.stageOf,
  }
}
