/**
 * Worker 派工 / 消息 / 接管 / Attention 应答的副作用应用（从 runtime.ts 拆出）。
 *
 * 只依赖 options 与运行时的三个接缝（命令闸、reply 入列、投递器），
 * 不直接持有 projects 表。
 */
import type { SuperAgentAttentionAnswerCommand, SuperAgentAttentionAnswerResult, SuperAgentDispatchCommand, SuperAgentDispatchResult, SuperAgentTicketActionResult, SuperAgentWorkerMessageResult } from '@/shared/channels/superAgent'
import { AddInputResult, AttachTicketResult } from '../domain'
import type { SuperAgentAttention, SuperAgentOutboxReplyPayload } from '../model'
import { isSuperAgentDomainError, superAgentError } from '../errors'
import { parseSuperAgentWorkerActions, resolveSuperAgentHandbackInputId, ParsedSuperAgentWorkerActions } from '../workerActions'
import { parseSuperAgentReportText } from '../reportParser'
import { parseSuperAgentPlanText, type ParsedSuperAgentPlan } from '../planParser'
import { DESKTOP_OUTBOX_CHANNEL } from '../desktopChannel'
import { SuperAgentReplyChannelShape } from '../replyTarget'
import { extractPrReferences, GITHUB_PR_SOURCE_ID, githubPrThreadId } from '../sources/githubPr'
import { latestAssignmentOf } from '../stage'
import { isSuperAgentHandoffReport } from '../executor'
import { superAgentTicketWorkerSessionId } from '../sessionId'
import type { ProjectState, SuperAgentServiceOptions, SuperAgentWorkerDeliverer, SuperAgentWorkerReportResult } from './types'
import { renderSuperAgentDesktopResultReply, renderSuperAgentResultReply } from './replies'
import {
  renderSuperAgentPlanExpandedEvent,
  renderSuperAgentPlanMissingEvent,
  renderSuperAgentRouterNotify,
  renderSuperAgentStatusRequest,
} from '../prompts'
import type { SuperAgentPlanItem, SuperAgentTicket } from '../model'

export interface WorkerRuntimeDeps {
  options: SuperAgentServiceOptions
  assertCommandsAllowed(project: ProjectState, repoRoot: string): void
  enqueueSuperAgentReply(
    repoRoot: string,
    ticketId: string,
    messageId: string,
    shape: SuperAgentReplyChannelShape,
    build: (project: ProjectState, channel: string) => SuperAgentOutboxReplyPayload | null,
  ): void
  resolveWorkerDeliverer(project: ProjectState): SuperAgentWorkerDeliverer | null
}

export function createWorkerRuntime(deps: WorkerRuntimeDeps) {
  const { options, assertCommandsAllowed, enqueueSuperAgentReply, resolveWorkerDeliverer } = deps

  /**
   * T25 #97：派工/工单消息里的显式 PR 引用（`owner/repo#42`）立即建立
   * follows 订阅 —— 映射 threadId 即闭环，自动绑定留后续。
   */
  function bindExplicitPrFollows(
    project: ProjectState,
    ticketId: string,
    text: string,
  ): void {
    for (const pr of extractPrReferences(text)) {
      project.domain.followThread({
        ticketId,
        threadId: githubPrThreadId(pr),
        source: GITHUB_PR_SOURCE_ID,
      })
    }
  }

  /**
   * 派工落领域 + 投影同步。公开的 `dispatch` 与 Router 建单协议共用同一条路径，
   * Decision/Mandate 与幂等键都由领域生成 —— 模型拿不到授权（设计 §8.4）。
   */
  function applyDispatch(
    repoRoot: string,
    project: ProjectState,
    command: SuperAgentDispatchCommand & {
      model?: string
      resumeTicketId?: string
      creator?: 'router' | 'desktop'
      dependsOn?: string[]
      planId?: string | null
      planning?: boolean
      displayText?: string
      strength?: 'explicit' | 'inferred'
      basis?: 'addressed' | 'followup' | 'admission' | 'bot'
    },
  ): SuperAgentDispatchResult {
    const outcome = project.scheduler.dispatch({
      requestId: command.requestId,
      title: command.title,
      repoRoot,
      text: command.text,
      displayText: command.displayText,
      note: command.note,
      model: command.model,
      resumeTicketId: command.resumeTicketId,
      dependsOn: command.dependsOn,
      planId: command.planId,
      planning: command.planning,
      strength: command.strength,
      basis: command.basis,
      actor: command.actor ?? 'desktop-user',
      contextPaths: command.contextPaths ?? [],
      attachments: command.attachments ?? [],
      // PA-16 / #145：建单来源传递到领域层
      creator: command.creator,
    })
    // T25 #97：显式 PR 引用建立 follows，后续 PR 评审/评论唤醒这张单。
    if (outcome.ticket.state !== 'ended') {
      bindExplicitPrFollows(
        project,
        outcome.ticket.ticketId,
        [command.title, command.text, command.note ?? ''].join('\n'),
      )
    }
    // T06 #76：新建工单是领域事实，派生卡片即时投影
    project.projector.sync()
    project.attentionProjector.sync()
    return {
      ticketId: outcome.ticket.ticketId,
      assignmentId: outcome.assignment.assignmentId,
      decisionId: outcome.decision.decisionId,
      mandateId: outcome.mandate.mandateId,
      queuePosition: outcome.queuePosition,
      duplicate: outcome.duplicate,
    }
  }

  function normalizePlanToken(text: string): string {
    return text.replace(/\s+/g, ' ').trim().toLowerCase().replace(/\/+$/, '')
  }

  /**
   * 计划范围必须能在人的原话里找到授权来源。
   *
   * 这是"计划不是新授权"的代码闸门：Worker 可以拆解人已说过的一组 issue，但不能
   * 凭空把一个新目标塞进工单。真实用法里人给的是一条 issue 列表链接，Worker 再
   * 枚举 `#230` 这样的编号，所以不能要求 scope 整句是原话的子串：
   *  - scope 整句出现 → 通过；
   *  - scope 里的 URL 在原话里出现 → 通过（列表链接就是授权来源）；
   *  - scope 里的编号在原话里出现，或原话里有 issue 列表链接 → 通过（从列表枚举）。
   */
  function planScopeMatchesSource(scope: string, source: string): boolean {
    const normalizedScope = normalizePlanToken(scope)
    const normalizedSource = normalizePlanToken(source)
    if (normalizedScope === '') return false
    if (normalizedSource.includes(normalizedScope)) return true

    const urls = scope.match(/https?:\/\/[^\s)）]+/g) ?? []
    if (urls.some((url) => normalizedSource.includes(normalizePlanToken(url)))) return true

    const numbers = [...scope.matchAll(/#(\d+)/g)].map((match) => match[1])
    if (numbers.length > 0) {
      if (
        numbers.some((number) =>
          new RegExp(`(^|[^0-9])#?${number}([^0-9]|$)`).test(normalizedSource),
        )
      ) {
        return true
      }
      // 人给的是 issue 列表（/issues 或 /issues/12），Worker 从中枚举编号属于同一授权。
      if (/https?:\/\/[^\s]+\/issues(?:\/|\b)/.test(normalizedSource)) return true
    }
    return false
  }

  function planSourceText(project: ProjectState, ticket: SuperAgentTicket): string {
    return project.domain.state.triggers[ticket.origin.triggerId]?.text ?? ''
  }

  /** 建票前先校验全部范围：一条越界就整份计划不展开，避免半截派发。 */
  function assertPlanScopesInSource(
    project: ProjectState,
    ticket: SuperAgentTicket,
    items: SuperAgentPlanItem[],
  ): void {
    const source = planSourceText(project, ticket)
    for (const item of items) {
      if (!planScopeMatchesSource(item.scope, source)) {
        throw superAgentError('planScopeInvalid', { ticketId: ticket.ticketId, ref: item.ref })
      }
    }
  }

  function composePlanGoal(sourceText: string, item: SuperAgentPlanItem): string {
    return [
      '## 人的原话',
      sourceText,
      '',
      '## 本工单范围（依赖计划拆分，不是新需求）',
      item.scope,
      '只执行这个范围内的部分；其他条目由其他工单承担。范围没有描述到的内容不要自行扩大。',
    ].join('\n')
  }

  /**
   * 把分析票的计划展开成工单：按拓扑顺序建单，ref → ticketId 写进 dependsOn。
   *
   * 失败项不拖垮整份计划：能建的照建，失败项记健康并在宿主事件里如实报数。
   * 同一个 planId 的 requestId 稳定，重复 Report 不会重复建单。
   */
  function expandTicketPlan(
    repoRoot: string,
    project: ProjectState,
    ticket: SuperAgentTicket,
    plan: ParsedSuperAgentPlan,
    planId: string,
  ): { created: number; failed: number; total: number } {
    const origin = project.domain.state.triggers[ticket.origin.triggerId]
    const sourceText = origin?.text ?? ''
    const refToTicket = new Map<string, string>()
    const done = new Set<string>()
    const failed = new Set<string>()
    const createdTicketIds: string[] = []

    let progressed = true
    while (progressed) {
      progressed = false
      for (const item of plan.items) {
        if (done.has(item.ref) || failed.has(item.ref)) continue
        const dependsOn: string[] = []
        let blocked = false
        for (const dep of item.dependsOn) {
          const ticketId = refToTicket.get(dep)
          if (ticketId) {
            dependsOn.push(ticketId)
            continue
          }
          // 上游失败：依赖项也不再建，避免建出一张永远等不到依赖的票。
          if (failed.has(dep)) {
            failed.add(item.ref)
            blocked = true
            break
          }
          // 上游还没建（后置声明）：等下一轮扫描。
          blocked = true
          break
        }
        if (blocked) continue

        try {
          const outcome = applyDispatch(repoRoot, project, {
            requestId: `plan:${planId}:${item.ref}`,
            title: item.title,
            text: composePlanGoal(sourceText, item),
            // Worker 面板只展示这一项的任务与范围，不展示整段人的原话与宿主提示词。
            displayText: `${item.title}\n${item.scope}`,
            actor: origin?.actor ?? 'desktop-user',
            creator: 'router',
            // 人已经授权"处理这组 issue"，这里只是把原话拆成可执行单元。
            strength: 'explicit',
            basis: 'followup',
            ...(dependsOn.length > 0 ? { dependsOn } : {}),
            planId,
          })
          refToTicket.set(item.ref, outcome.ticketId)
          createdTicketIds.push(outcome.ticketId)
        } catch (err) {
          failed.add(item.ref)
          project.health.recordFailure('effect:launch', {
            code: isSuperAgentDomainError(err) ? err.code : 'invalidDispatch',
            ticketId: ticket.ticketId,
          })
        }
        done.add(item.ref)
        progressed = true
      }
    }

    for (const item of plan.items) {
      if (!done.has(item.ref)) failed.add(item.ref)
    }

    if (createdTicketIds.length > 0) {
      project.domain.markTicketPlanExpanded({
        ticketId: ticket.ticketId,
        planId,
        ticketIds: createdTicketIds,
      })
    }
    project.projector.sync()
    project.attentionProjector.sync()
    return { created: createdTicketIds.length, failed: failed.size, total: plan.items.length }
  }

  /**
   * 停止工单（T10 #80）：先持久化停止意图，再 abort 在跑的一轮。
   *
   * 命令保持同步 —— 渲染端与 Router 都不等引擎收尾；停止事实已经落库，
   * 引擎没停下来只留健康痕迹，不复活已停的工单。
   */
  function applyTicketStop(
    repoRoot: string,
    project: ProjectState,
    command: { ticketId: string; reason?: string },
  ): SuperAgentTicketActionResult {
    assertCommandsAllowed(project, repoRoot)
    const result = project.domain.ticketStop({
      ticketId: command.ticketId,
      reason: command.reason,
    })
    project.projector.sync()
    project.attentionProjector.sync()
    // #104：Assignment 结束 —— 不再接受新作业冠名，shell 中止、subagent 释放。
    const latest = latestAssignmentOf(
      (project.domain.state.tickets[command.ticketId]?.assignmentIds ?? [])
        .map((assignmentId) => project.domain.state.assignments[assignmentId])
        .filter((assignment) => assignment !== undefined),
    )
    project.backgroundJobs.endAssignment({
      ticketId: command.ticketId,
      assignmentId: latest?.assignmentId ?? null,
    })
    project.pendingBackgroundWake.delete(command.ticketId)
    void project.executor?.stopTicket(command.ticketId).catch(() => {
      project.health.recordFailure('effect:launch', {
        code: 'engineLaunchFailed',
        ticketId: command.ticketId,
      })
    })
    // 被停的票可能正被别的票依赖：依赖状态从 waiting 变成 blocked，队列投影要刷新。
    project.scheduler.resume()
    return {
      repoRoot,
      ticketId: result.ticket.ticketId,
      outcome: 'stopped',
      endedAt: result.ticket.ended?.at ?? '',
    }
  }

  /** attachTicket 的既有输入 → settleWorkerInputDelivery 的对账形状。 */
  function toAttachInputResult(attached: AttachTicketResult): AddInputResult | null {
    const input = attached.input
    if (!input) return null
    return {
      input,
      gated: false,
      delivered: input.status === 'delivered' || input.status === 'read',
      duplicate: attached.duplicate,
    }
  }

  /**
   * Router 的 attach（T21）：把这轮人的原话作为人消息投给一张活着的工单。
   *
   * 走的是「继续追问」同一条路径（domain.ticketMessage + requestId 对账投递），
   * 所以已结束或被闸门锁住的工单会按领域既有语义拒绝。
   */
  function applyRouterAttach(
    repoRoot: string,
    project: ProjectState,
    command: { ticketId: string; requestId: string; text: string; triggerId?: string },
  ): void {
    assertCommandsAllowed(project, repoRoot)
    const ticket = project.domain.state.tickets[command.ticketId]
    if (!ticket) {
      throw superAgentError('ticketNotFound', { ticketId: command.ticketId })
    }
    // attach 的前提是那张单有活着的执行能收这条消息。代次已经 ended/interrupted 时
    // addInput 只会把它落成一条永久 pending 的死信：Worker 收不到，阶段还被这条
    // 没送出去的消息刷成"执行中"，连重试入口一起没了。重跑是 retry 的活，不是这里。
    const latest = latestAssignmentOf(
      ticket.assignmentIds
        .map((id) => project.domain.state.assignments[id])
        .filter((assignment) => assignment !== undefined),
    )
    if (!latest || (latest.state !== 'pending' && latest.state !== 'running')) {
      throw superAgentError('assignmentEnded', {
        ticketId: command.ticketId,
        assignmentId: latest?.assignmentId ?? '',
      })
    }
    // 外部 Source Trigger（评估候选/评论）带 triggerId：走 attachTicket 绑定
    // Trigger + 订阅整条 Thread；桌面消息没有 triggerId，保持 ticketMessage 路径。
    const added: AddInputResult | null = command.triggerId
      ? toAttachInputResult(
          project.domain.attachTicket({
            ticketId: command.ticketId,
            triggerId: command.triggerId,
          }),
        )
      : project.domain.ticketMessage({
          ticketId: command.ticketId,
          requestId: command.requestId,
          text: command.text,
        })
    project.projector.sync()
    project.attentionProjector.sync()
    // 已消费的 Trigger（含建单来源）没有新 Input，补齐订阅即可，不再投递。
    if (!added) return
    // 投递是有界的异步收尾：失败按 Input 状态落定（delivered/pending/uncertain），
    // 不回灌 Router —— 它不能替引擎确认消息到了没有。
    void settleWorkerInputDelivery(
      repoRoot,
      project,
      { ...command, text: added.input.text ?? command.text },
      added,
    ).catch(() => {
      project.health.recordFailure('effect:delivery', {
        code: 'deliveryUnknown',
        ticketId: command.ticketId,
        subjectId: added.input.inputId,
      })
    })
  }

  /**
   * Router 的 retry：让一张 open 但已失败的工单以新一代重跑，复用同一个 Worker 会话。
   *
   * 走 scheduler.retry —— 与 UI 上那个「重试」按钮同一条出口（domain.retryTicket 校验
   * 闸门、generation+1、pump 起新执行；sessionId 按 ticketId 派生，跨代次稳定，引擎自己
   * --resume 原转录）。这个出口原本只长在人手上，Router 拿不到就只能用 attach 假装重跑。
   * 没有 note 字段：新一代的目标仍是人的原话，路由旁注在这里没有可落的位置。
   */
  function applyRouterRetry(
    repoRoot: string,
    project: ProjectState,
    command: { ticketId: string },
  ): void {
    assertCommandsAllowed(project, repoRoot)
    if (!project.domain.state.tickets[command.ticketId]) {
      throw superAgentError('ticketNotFound', { ticketId: command.ticketId })
    }
    // #104：旧 Assignment 结束（释放旧代次后台作业），再开新一代。
    const latest = latestAssignmentOf(
      (project.domain.state.tickets[command.ticketId]?.assignmentIds ?? [])
        .map((assignmentId) => project.domain.state.assignments[assignmentId])
        .filter((assignment) => assignment !== undefined),
    )
    project.backgroundJobs.endAssignment({
      ticketId: command.ticketId,
      assignmentId: latest?.assignmentId ?? null,
    })
    project.pendingBackgroundWake.delete(command.ticketId)
    project.scheduler.retry({ ticketId: command.ticketId })
  }

  /**
   * Router 的 status：让一张收尾缺 Report 的空闲工单补一份状态报告。
   *
   * 与 retry 的区别是「不换代、不杀后台作业」：只往同一 Assignment 投一条只读状态
   * 请求，Worker 醒来后仍用 Report 交代现状。只允许在 latest Report 是 waiting 或
   * protocol-failure 时使用；有活动执行（含 #104 后台等槽）时拒绝，避免打断正在跑的 turn。
   */
  function applyRouterStatusRequest(
    repoRoot: string,
    project: ProjectState,
    command: { ticketId: string; requestId: string },
  ): void {
    assertCommandsAllowed(project, repoRoot)
    const ticket = project.domain.state.tickets[command.ticketId]
    if (!ticket) throw superAgentError('ticketNotFound', { ticketId: command.ticketId })
    if (ticket.state !== 'open') throw superAgentError('ticketEnded', { ticketId: command.ticketId })
    const latest = latestAssignmentOf(
      ticket.assignmentIds
        .map((assignmentId) => project.domain.state.assignments[assignmentId])
        .filter((assignment) => assignment !== undefined),
    )
    if (!latest || latest.state === 'ended' || latest.state === 'interrupted') {
      throw superAgentError('assignmentEnded', { ticketId: command.ticketId })
    }
    if (project.executor?.isRunning(command.ticketId) === true) {
      throw superAgentError('statusNotIdle', { ticketId: command.ticketId })
    }
    const report = latest.report
    const recoverable = report?.kind === 'waiting' || report?.reportId.startsWith('protocol-failure:') === true
    if (!recoverable) throw superAgentError('statusNotIdle', { ticketId: command.ticketId })

    const added = project.domain.addInput({
      ticketId: command.ticketId,
      requestId: command.requestId,
      kind: 'note',
      human: false,
      // protocol-failure 会让阶段进入 person/failed；这条是宿主修复输入，不是人的新授权，
      // 需要穿过人闸把状态请求送到同一个 Worker 会话。
      wake: true,
      text: renderSuperAgentStatusRequest({ assignmentId: latest.assignmentId }),
    })
    project.projector.sync()
    project.attentionProjector.sync()
    void settleWorkerInputDelivery(
      repoRoot,
      project,
      { ...command, text: added.input.text ?? '' },
      added,
    ).catch(() => {
      project.health.recordFailure('effect:delivery', {
        code: 'deliveryUnknown',
        ticketId: command.ticketId,
        subjectId: added.input.inputId,
      })
    })
  }

  /**
   * Router 的 notify：把一条已核实的事实交给工单 Worker，只作上下文，不构成授权。
   * blocked/failed 的工单在等人处理，宿主注记不打断那个闸门。
   */
  function applyRouterNotify(
    repoRoot: string,
    project: ProjectState,
    command: { ticketId: string; requestId: string; text: string },
  ): void {
    assertCommandsAllowed(project, repoRoot)
    const ticket = project.domain.state.tickets[command.ticketId]
    if (!ticket) throw superAgentError('ticketNotFound', { ticketId: command.ticketId })
    if (ticket.state !== 'open') throw superAgentError('ticketEnded', { ticketId: command.ticketId })
    const latest = latestAssignmentOf(
      ticket.assignmentIds
        .map((assignmentId) => project.domain.state.assignments[assignmentId])
        .filter((assignment) => assignment !== undefined),
    )
    if (!latest || latest.state === 'ended' || latest.state === 'interrupted') {
      throw superAgentError('assignmentEnded', { ticketId: command.ticketId })
    }
    const stage = project.domain.stageOf(command.ticketId)
    // 只给正在执行或已暂停等输入的执行传事实：排队/准备中的工单不跳过队列，
    // 所有 person/* 都是等人闸门，宿主注记不能替人开门，也不落成死信。
    if (stage !== 'working' && stage !== 'idle') {
      throw superAgentError('notifyGated', { ticketId: command.ticketId })
    }

    const added = project.domain.addInput({
      ticketId: command.ticketId,
      requestId: command.requestId,
      kind: 'note',
      human: false,
      text: renderSuperAgentRouterNotify(command.text),
    })
    if (added.gated) throw superAgentError('notifyGated', { ticketId: command.ticketId })
    project.projector.sync()
    project.attentionProjector.sync()
    void settleWorkerInputDelivery(
      repoRoot,
      project,
      { ...command, text: added.input.text ?? command.text },
      added,
    ).catch(() => {
      project.health.recordFailure('effect:delivery', {
        code: 'deliveryUnknown',
        ticketId: command.ticketId,
        subjectId: added.input.inputId,
      })
    })
  }

  /**
   * #100：把 Worker 指令逐条落到领域。解析已在进函数前完成（坏指令 = 协议失败）；
   * 这里拒绝的是「指令本身越权/对象不存在」，不推翻同一轮已经有效的 Report。
   */
  function applyWorkerActions(
    project: ProjectState,
    ticketId: string,
    parsed: ParsedSuperAgentWorkerActions,
  ): void {
    if (parsed.actions.length === 0) return
    const state = project.domain.state
    let handbackApplied = false
    let applied = 0
    for (const action of parsed.actions) {
      try {
        if (action.kind === 'handback') {
          const inputId = resolveSuperAgentHandbackInputId(project.domain.state, ticketId, action.triggerId)
          project.domain.handbackInput({ ticketId, inputId, reason: action.reason })
          handbackApplied = true
        } else if (action.kind === 'threadUnrelated') {
          project.domain.markUnrelated({ ticketId, threadId: action.threadId, reason: action.reason })
        } else {
          project.domain.followForContext({ ticketId, threadId: action.threadId })
        }
        applied += 1
      } catch (error) {
        if (!isSuperAgentDomainError(error)) throw error
        project.health.recordFailure('workerAction', { code: error.code, ticketId })
      }
    }
    if (applied > 0) {
      project.projector.sync()
      project.attentionProjector.sync()
    }
    // 交回的人消息回到候选池，由 Eval 重新裁决（off 模式没有 Eval，保持待评估）。
    if (handbackApplied && state.policy.acceptMode !== 'off') project.evalDriver?.pump()
  }

  /**
   * Worker 消息 → Report 事实。Executor 的事件回灌与内部接缝共用；
   * 协议失败抛稳定错误码，由调用方（Executor）按失败收尾并上报健康。
   */
  function applyWorkerReport(
    repoRoot: string,
    project: ProjectState,
    input: { text: string },
  ): SuperAgentWorkerReportResult {
    const parsed = parseSuperAgentReportText(input.text)
    // #100：先把整条消息的指令块解析完再落任何事实 —— 坏指令是协议失败，
    // 不能留下「Report 已生效、动作解析到一半」的半截状态。
    const actions = parseSuperAgentWorkerActions(input.text)
    const assignment = project.domain.state.assignments[parsed.assignmentId]
    if (!assignment) {
      // 伪造/错位：assignmentId 不属于本项目的任何执行，稳定拒绝
      throw superAgentError('assignmentNotFound', { assignmentId: parsed.assignmentId })
    }
    const planningTicket = project.domain.state.tickets[assignment.ticketId]
    // 分析票的计划先解析、先验范围，再落 Report：坏计划整条按协议失败处理，
    // 不能留下"Report 已 ready、计划却没展开"的半截状态。
    const plan =
      planningTicket?.planning === true ? parseSuperAgentPlanText(input.text) : null
    if (plan) {
      if (parsed.kind !== 'ready') {
        throw superAgentError('planInvalid', { field: 'report.kind' })
      }
      assertPlanScopesInSource(project, planningTicket!, plan.items)
    }
    // 分析票 ready 但没有计划块不是协议失败：状态请求、Worker 只补一份收尾报告
    // 都会走到这里。缺计划作为宿主事实回报给 Router，不能把报告本身一起拒掉。
    const result = project.domain.report({
      ticketId: assignment.ticketId,
      assignmentId: parsed.assignmentId,
      reportId: parsed.reportId,
      kind: parsed.kind,
      summary: parsed.summary,
      question: parsed.question,
      askedBy: parsed.askedBy,
      answers: parsed.answers,
      details: parsed.details,
      artifacts: parsed.artifacts,
    })
    if (parsed.progress) {
      project.projector.recordProgress(assignment.ticketId, parsed.progress)
    }
    // #104：一次 turn 已产出 Report → 唤醒轮收尾，不再阻止 hold 释放；
    // 最终（handoff）Report 同时是后台作业 30 分钟上限的起算点。
    if (!result.duplicate) {
      project.pendingBackgroundWake.delete(assignment.ticketId)
      if (isSuperAgentHandoffReport(result.report.kind)) {
        project.backgroundJobs.markTurnEnded(assignment.ticketId, result.report.kind)
      }
    }
    // Report 是领域事实：卡片即时投影（现有卡片原位更新，不重复发气泡）
    project.projector.sync()
    // question/answers 变化驱动 Attention 气泡（T08 #78）
    project.attentionProjector.sync()
    // #101：受控 reply 的 Router 侧产生点 —— result / attention / answer 都经
    // Outbox 外发，不再依赖 Router 自己说话。重复 Report 不重复产生。
    // result 的正文按通道选：桌面一行兜底（精炼汇报归 Router 中继轮），平台渠道带全文。
    if (!result.duplicate) {
      const ticket = project.domain.state.tickets[assignment.ticketId]
      if (ticket) {
        const kind = result.report.kind
        if (kind === 'ready' || kind === 'dropped') {
          enqueueSuperAgentReply(
            repoRoot,
            assignment.ticketId,
            `reply:result:${result.report.reportId}`,
            { replyType: 'result', inReplyTo: null },
            (_project, channel) => ({
              kind: 'reply',
              replyType: 'result',
              text:
                channel === DESKTOP_OUTBOX_CHANNEL
                  ? renderSuperAgentDesktopResultReply(ticket.title, result.report)
                  : renderSuperAgentResultReply(ticket.title, result.report),
              inReplyTo: null,
              attentionId: null,
              reportId: result.report.reportId,
            }),
          )
        }
        if (result.attentionId) {
          const attention = project.domain.state.attentions[result.attentionId]
          if (attention?.status === 'open') {
            enqueueSuperAgentReply(
              repoRoot,
              assignment.ticketId,
              `reply:attention:${attention.attentionId}`,
              { replyType: 'attention', inReplyTo: attention.askedBy },
              () => ({
                kind: 'reply',
                replyType: 'attention',
                text: attention.question,
                inReplyTo: attention.askedBy,
                attentionId: attention.attentionId,
                reportId: result.report.reportId,
              }),
            )
          }
        }
        // answer 只在 Worker 通过 answers 认领人消息之后才外发
        for (const inputId of parsed.answers) {
          enqueueSuperAgentReply(
            repoRoot,
            assignment.ticketId,
            `reply:answer:${inputId}`,
            { replyType: 'answer', inReplyTo: inputId },
            () => ({
              kind: 'reply',
              replyType: 'answer',
              text: `已按你的回答处理：${result.report.summary}`,
              inReplyTo: inputId,
              attentionId: null,
              reportId: result.report.reportId,
            }),
          )
        }
      }
    }
    // #100：再逐条执行 Worker 指令（Report 优先；越权动作拒绝但不毁掉 Report）
    applyWorkerActions(project, assignment.ticketId, actions)

    // P3：分析票的依赖计划落库并展开。重复 Report 由 planId/requestId 幂等兜住。
    if (plan && planningTicket) {
      const planId = `plan:${planningTicket.ticketId}:${parsed.reportId}`
      const recorded = project.domain.recordTicketPlan({
        ticketId: planningTicket.ticketId,
        planId,
        items: plan.items,
      })
      if (recorded.plan.expandedAt === null) {
        const summary = expandTicketPlan(repoRoot, project, planningTicket, plan, planId)
        project.routerRunner?.relay(
          renderSuperAgentPlanExpandedEvent({
            ticketId: planningTicket.ticketId,
            maxWorkers: project.domain.state.executionPolicy.maxWorkers,
            ...summary,
          }),
        )
      }
    } else if (planningTicket?.planning === true && parsed.kind === 'ready' && planningTicket.plan === null) {
      // 分析票收尾没有计划块：报告照常生效，但宿主没有可展开的计划，必须如实告诉
      // Router，避免它继续声称"计划已产出"。
      project.routerRunner?.relay(
        renderSuperAgentPlanMissingEvent({ ticketId: planningTicket.ticketId }),
      )
    }
    return {
      ticketId: assignment.ticketId,
      reportId: result.report.reportId,
      kind: result.report.kind,
      summary: result.report.summary,
      at: result.report.at,
      duplicate: result.duplicate,
      attentionId: result.attentionId,
    }
  }

  /**
   * T23 #94：权限类 Attention 的回答不走 addInput —— 先重新取得 Scheduler 槽位，
   * 再向原 permission request 应答（allow/deny），最后关闭 Attention。
   * 引擎应答失败时退回 hold（Worker 仍卡在权限处），Attention 保持 open 可重试。
   */
  async function answerPermissionAttention(
    project: ProjectState,
    command: SuperAgentAttentionAnswerCommand,
    attention: SuperAgentAttention,
  ): Promise<SuperAgentAttentionAnswerResult> {
    if (attention.status === 'answered') {
      const duplicate = project.domain.answerPermission({ attentionId: attention.attentionId })
      project.attentionProjector.sync()
      return {
        attentionId: attention.attentionId,
        ticketId: attention.ticketId,
        inputId: null,
        status: null,
        delivered: true,
        gated: false,
        duplicate: duplicate.duplicate,
      }
    }
    if (attention.status !== 'open' || !attention.sessionId || !attention.requestId) {
      throw superAgentError('notAttention', { attentionId: attention.attentionId })
    }
    if (!command.decision) throw superAgentError('invalidAnswer', { attentionId: attention.attentionId })
    if (!options.bridge) throw superAgentError('engineLaunchFailed', { ticketId: attention.ticketId })

    const acquired = await project.scheduler.acquireForPermissionAnswer(attention.ticketId)
    if (!acquired) throw superAgentError('slotUnavailable', { ticketId: attention.ticketId })

    try {
      if (command.decision === 'allow') {
        await options.bridge.allowPermission(attention.sessionId, attention.requestId)
      } else {
        await options.bridge.denyPermission(
          attention.sessionId,
          attention.requestId,
          command.text?.trim() || '用户拒绝',
          { interrupt: false },
        )
      }
    } catch (err) {
      // 应答没送出去：Worker 仍在等权限，槽位退回 hold，气泡保持可回答
      project.scheduler.holdForPermission(attention.ticketId)
      throw err
    }

    const answered = project.domain.answerPermission({ attentionId: attention.attentionId })
    project.attentionProjector.sync()
    return {
      attentionId: attention.attentionId,
      ticketId: attention.ticketId,
      inputId: null,
      status: null,
      delivered: true,
      gated: false,
      duplicate: answered.duplicate,
    }
  }

  /**
   * T09/T10 共用：先落库后投递的 requestId 对账 —— 可证明未接受（pending）
   * 才重投；delivered/read 已接受跳过；uncertain 禁止盲目重投并产生 Attention。
   */
  async function settleWorkerInputDelivery(
    repoRoot: string,
    project: ProjectState,
    command: { ticketId: string; requestId: string; text: string },
    added: AddInputResult,
  ): Promise<SuperAgentWorkerMessageResult> {
    const deliverer = resolveWorkerDeliverer(project)
    if (deliverer) {
      // duplicate 路径的 gated 是「未投出」而非「闸门拦截」，按 status 判断即可
      const shouldDeliver = added.duplicate
        ? added.input.status === 'pending'
        : added.delivered && !added.gated
      if (shouldDeliver) {
        const outcome = await deliverer({
          ticketId: command.ticketId,
          inputId: added.input.inputId,
          triggerId: added.input.triggerId,
          requestId: command.requestId,
          repoRoot,
          sessionId: superAgentTicketWorkerSessionId(project.domain.state.tickets[command.ticketId]!),
          text: command.text,
        })
        if (outcome === 'accepted') {
          // 接受事实落盘后才标 delivered（重投成功时从 pending 转回 delivered）
          project.domain.deliverInput({ inputId: added.input.inputId })
          // #104：新 turn 由这条消息开始，后台作业的 30 分钟计时从下一次 turn 结束再起算。
          project.backgroundJobs.markTurnStarted(command.ticketId)
        } else if (outcome === 'notAccepted') {
          // 可证明未接受：已投出的（delivered）退回 pending；重投路径本来就是
          // pending 的保持不动（requeueInput 只接受 delivered → pending）
          if (project.domain.state.inputs[added.input.inputId]?.status === 'delivered') {
            project.domain.requeueInput({ inputId: added.input.inputId })
          }
        } else if (outcome === 'unknown') {
          project.domain.markInputUncertain({
            inputId: added.input.inputId,
            reason: 'deliveryUnknown',
          })
        }
        // Input 状态变化是领域事实：卡片即时投影
        project.projector.sync()
        // uncertain 会产生 delivery Attention：气泡同步投影（T08 #78）
        project.attentionProjector.sync()
      }
    }

    const input = project.domain.state.inputs[added.input.inputId]
    return {
      inputId: input.inputId,
      ticketId: input.ticketId,
      status: input.status,
      delivered: input.status === 'delivered' || input.status === 'read',
      gated: added.gated,
      duplicate: added.duplicate,
    }
  }

  return {
    bindExplicitPrFollows,
    applyDispatch,
    applyTicketStop,
    applyRouterAttach,
    applyRouterRetry,
    applyRouterStatusRequest,
    applyRouterNotify,
    applyWorkerActions,
    applyWorkerReport,
    answerPermissionAttention,
    settleWorkerInputDelivery,
  }
}

export type WorkerRuntime = ReturnType<typeof createWorkerRuntime>

