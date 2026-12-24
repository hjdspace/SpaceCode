/**
 * 派工、Worker 镜像 / 接管、Attention 与工单动作命令（从 service.ts 的返回对象拆出）。
 */
import { superAgentError } from '../../errors'
import type { SuperAgentService } from '../types'
import type { ServiceRuntime } from '../runtime'

export function createWorkerCommands(
  rt: ServiceRuntime,
): Pick<
  SuperAgentService,
  | 'dispatch'
  | 'queue'
  | 'tickets'
  | 'workerReport'
  | 'workerBind'
  | 'workerUnbind'
  | 'workerTakeover'
  | 'workerRelease'
  | 'workerMessage'
  | 'attentions'
  | 'attentionAnswer'
  | 'ticketAccept'
  | 'ticketStop'
  | 'ticketMessage'
  | 'ticketRetry'
  | 'sweepReviewReminders'
  | 'outboxEnqueue'
  | 'outboxQueue'
  | 'sweepOutbox'
> {
  const {
    projectOf,
    assertCommandsAllowed,
    applyDispatch,
    applyWorkerReport,
    workerMirrorOf,
    settleWorkerInputDelivery,
    answerPermissionAttention,
    applyTicketStop,
    notifyTakeoverChanged,
    bindExplicitPrFollows,
  } = rt

  return {
    dispatch(repoRoot, command) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      return applyDispatch(repoRoot, project, command)
    },

    queue(repoRoot) {
      return projectOf(repoRoot).scheduler.queue()
    },

    tickets(repoRoot) {
      const project = projectOf(repoRoot)
      // 读路径先同步一次：若存在未投影的领域变化（如后台 launch 回调竞态），
      // 借此自愈并保证 seq 水位与卡片一致
      project.projector.sync()
      return {
        repoRoot,
        seq: project.domain.state.seq,
        tickets: project.projector.cards(),
      }
    },

    workerReport(repoRoot, input) {
      const project = projectOf(repoRoot)
      // T11 #81：draining 期间仍接受 workerReport（在途 Effect 落定的自然路径），
      // closed（Store 已关）后拒绝，避免对已关 Store 的写入
      if (project.phase === 'closed') {
        throw superAgentError('shuttingDown', { repoRoot })
      }
      return applyWorkerReport(repoRoot, project, input)
    },

    workerBind(repoRoot, ticketId) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      const ticket = project.domain.state.tickets[ticketId]
      if (!ticket) {
        throw superAgentError('ticketNotFound', { ticketId })
      }
      project.observedWorkers.add(ticketId)
      return workerMirrorOf(repoRoot, project, ticketId, ticket)
    },

    workerUnbind(repoRoot, ticketId) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      // 幂等：观察不存在也返回成功；领域状态不受影响，后台推进继续
      project.observedWorkers.delete(ticketId)
      // 关闭镜像标签一并释放接管：面板没了，不残留接管态（T09 #79）
      if (project.takeover?.ticketId === ticketId) {
        project.takeover = null
        notifyTakeoverChanged(repoRoot, project)
      }
      return true
    },

    workerTakeover(repoRoot, ticketId) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      const ticket = project.domain.state.tickets[ticketId]
      if (!ticket) {
        throw superAgentError('ticketNotFound', { ticketId })
      }
      if (project.takeover && project.takeover.ticketId !== ticketId) {
        // 同一项目同时至多一个接管：多面板不互抢
        throw superAgentError('takeoverConflict', {
          ticketId,
          activeTicketId: project.takeover.ticketId,
        })
      }
      if (!project.takeover) {
        // 只切面板态：不动领域、不动队列、不触发调度
        project.takeover = { ticketId, at: new Date().toISOString() }
        notifyTakeoverChanged(repoRoot, project)
      }
      return { repoRoot, ticketId, at: project.takeover.at }
    },

    workerRelease(repoRoot, ticketId) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      if (project.takeover?.ticketId === ticketId) {
        project.takeover = null
        notifyTakeoverChanged(repoRoot, project)
      }
      // 幂等：未接管/重复交还都成功，交还不残留接管态
      return true
    },

    async workerMessage(repoRoot, command) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      if (project.takeover?.ticketId !== command.ticketId) {
        throw superAgentError('takeoverRequired', { ticketId: command.ticketId })
      }
      if (typeof command.text !== 'string' || command.text.trim() === '') {
        throw superAgentError('invalidWorkerMessage', { ticketId: command.ticketId })
      }
      const ticket = project.domain.state.tickets[command.ticketId]
      if (!ticket) {
        throw superAgentError('ticketNotFound', { ticketId: command.ticketId })
      }

      // 先落库：requestId 幂等，重复提交返回原 Input（对账依据）
      const added = project.domain.addInput({
        ticketId: command.ticketId,
        requestId: command.requestId,
        kind: 'text',
        human: true,
        text: command.text,
        note: command.note ?? null,
      })

      // 再投递：与 ticketMessage 共用 requestId 对账（settleWorkerInputDelivery）
      return settleWorkerInputDelivery(repoRoot, project, command, added)
    },

    attentions(repoRoot) {
      const project = projectOf(repoRoot)
      // 读路径先同步一次：与 tickets 一致的自愈语义，保证看板不落后于领域事实
      project.attentionProjector.sync()
      return project.attentionProjector.board()
    },

    async attentionAnswer(repoRoot, command) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      const attention = project.domain.state.attentions[command.attentionId]
      if (attention?.kind === 'permission') {
        return answerPermissionAttention(project, command, attention)
      }
      if (command.decision) throw superAgentError('invalidAnswer', { attentionId: command.attentionId })
      if (typeof command.text !== 'string') {
        throw superAgentError('invalidAnswer', { attentionId: command.attentionId })
      }
      // 回答经 domain.ts 既有接缝（answerAttention → addInput）落库并投递；
      // 协议失败抛稳定错误码（notAttention/notQuestion/invalidAnswer），由 IPC 层序列化
      const answered = project.domain.answerAttention({
        attentionId: command.attentionId,
        requestId: command.requestId,
        text: command.text,
      })
      // 回答已追加到 open Attention 的 answers：气泡视图刷新（asked）
      project.attentionProjector.sync()
      return {
        attentionId: command.attentionId,
        ticketId: answered.attention.ticketId,
        inputId: answered.input.inputId,
        status: answered.input.status,
        delivered: answered.delivered,
        gated: answered.gated,
        duplicate: answered.duplicate,
      }
    },

    ticketAccept(repoRoot, command) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      const result = project.domain.ticketAccept({ ticketId: command.ticketId })
      // 工单结束是领域事实：卡片（→ completed）与 Attention（撤回）即时投影
      project.projector.sync()
      project.attentionProjector.sync()
      // 依赖这张票的工单可能因此变成可调度：补跑一次泵送。
      project.scheduler.resume()
      return {
        repoRoot,
        ticketId: result.ticket.ticketId,
        outcome: 'completed',
        endedAt: result.ticket.ended?.at ?? '',
      }
    },

    ticketStop(repoRoot, command) {
      return applyTicketStop(repoRoot, projectOf(repoRoot), command)
    },

    async ticketMessage(repoRoot, command) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      const ticket = project.domain.state.tickets[command.ticketId]
      if (!ticket) {
        throw superAgentError('ticketNotFound', { ticketId: command.ticketId })
      }
      // 先落库（空文本由领域抛 invalidTicketMessage）：复用原 Assignment 回到 working
      const added = project.domain.ticketMessage({
        ticketId: command.ticketId,
        requestId: command.requestId,
        text: command.text,
      })
      // T25 #97：继续追问里显式引用的 PR 同样建立 follows 订阅。
      bindExplicitPrFollows(project, command.ticketId, command.text)
      // 再投递：与 workerMessage 共用 requestId 对账（settleWorkerInputDelivery）
      return settleWorkerInputDelivery(repoRoot, project, command, added)
    },

    ticketRetry(repoRoot, command) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      // scheduler.retry：domain.retryTicket 校验闸门后新建 generation+1，
      // 并经 onDomainChanged 回调投影同步 + 队列广播
      return project.scheduler.retry({ ticketId: command.ticketId })
    },

    sweepReviewReminders(repoRoot) {
      return projectOf(repoRoot).reviewReminder.sweep()
    },

    outboxEnqueue(repoRoot, command) {
      const project = projectOf(repoRoot)
      const { message, duplicate } = project.domain.enqueueOutboxMessage(command)
      // 入列成功立即泵送；channel 未配置（runner 为 null）时仅落库待后续做
      project.outbox?.pump()
      return { messageId: message.messageId, status: message.status, duplicate }
    },

    outboxQueue(repoRoot) {
      return Object.values(projectOf(repoRoot).domain.state.outbox).sort(
        (a, b) => a.ordinal - b.ordinal,
      )
    },

    sweepOutbox(repoRoot) {
      return projectOf(repoRoot).outbox?.pump() ?? 0
    },
  }
}
