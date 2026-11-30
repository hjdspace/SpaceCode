/**
 * 项目运行时：项目装载、Source 装配、Effect 接线与投递/收尾辅助（从 service.ts 拆出）。
 *
 * 公共命令方法在 ./commands/* 中，通过本模块返回的运行时对象访问这些辅助。
 */
import { tmpdir } from 'os'
import { join } from 'path'
import type { SuperAgentAttentionAnswerCommand, SuperAgentAttentionAnswerResult, SuperAgentDispatchCommand, SuperAgentDispatchResult, SuperAgentHealthCategory, SuperAgentSnapshot, SuperAgentSourceCandidate, SuperAgentTicketActionResult, SuperAgentWorkerMessageResult, SuperAgentWorkerMirror } from '@/shared/channels/superAgent'
import { createSuperAgentDomain, AddInputResult, AttachTicketResult, SuperAgentDomain } from '../domain'
import type { SuperAgentAttention, SuperAgentOutboxKind, SuperAgentOutboxReplyPayload, SuperAgentTicket } from '../model'
import { SuperAgentDomainError, isSuperAgentDomainError, superAgentError, serializeSuperAgentError } from '../errors'
import { parseSuperAgentWorkerActions, resolveSuperAgentHandbackInputId, ParsedSuperAgentWorkerActions } from '../workerActions'
import { createCheckpointStore } from '../checkpoint'
import { createSuperAgentAttentionProjector } from '../attentionProjector'
import { createSuperAgentHealthTracker, SuperAgentHealthTracker } from '../health'
import { createSuperAgentProgressProjector } from '../progressProjector'
import { parseSuperAgentReportText } from '../reportParser'
import { createSuperAgentReviewReminder } from '../reviewReminder'
import { createSuperAgentScheduler, WorkerLauncher } from '../scheduler'
import { createSuperAgentOutbox } from '../outbox'
import { DESKTOP_OUTBOX_CHANNEL, createSuperAgentDesktopOutboxChannel } from '../desktopChannel'
import { createDefaultExternalOutboxChannels, createSuperAgentOutboxChannelRouter, SuperAgentOutboxChannelRegistration } from '../outboxChannelRouter'
import { FEISHU_OUTBOX_CHANNEL_PREFIX } from '../feishuChannel'
import { GITHUB_OUTBOX_CHANNEL_PREFIX } from '../githubChannel'
import { resolveSuperAgentReplyChannel, SuperAgentReplyChannelShape } from '../replyTarget'
import { openPersistedSuperAgentProject } from '../persistence'
import { runStartupRecovery, StartupRecoveryResult } from '../recovery'
import { projectDirOf, projectKeyOf, ProjectStore } from '../store'
import { buildExternalSources } from '../sources/assembly'
import { parseSuperAgentSourcesConfig, SuperAgentSourcesConfig } from '../sources/config'
import { extractPrReferences, GITHUB_PR_SOURCE_ID, githubPrThreadId } from '../sources/githubPr'
import { createSourceCursorStore } from '../sources/cursorStore'
import { createSourceIngestor, SourceCandidate, SourceIngestor } from '../sources/ingestor'
import { createSourceQuarantine } from '../sources/quarantine'
import type { SuperAgentDomainState } from '../model'
import { latestAssignmentOf, waitsForPerson } from '../stage'
import { createExecFileGitRunner, defaultWorkspaceProbe } from '../workspace'
import { createSuperAgentExecutor, isSuperAgentHandoffReport } from '../executor'
import { createSuperAgentBackgroundJobs, readBackgroundOutputTail, SuperAgentBackgroundJob, SuperAgentBackgroundTimeout } from '../backgroundJobs'
import { createSuperAgentRouterRunner } from '../routerRunner'
import { createSuperAgentEvalDriver } from '../evalDriver'
import { renderSuperAgentRouterEvent, renderSuperAgentRouterStatusContext, renderSuperAgentRouteRejected } from '../prompts'
import { createSuperAgentSessionStatusQuery } from '../sessionStatusQuery'
import { superAgentRouterEngineSessionId, superAgentTicketWorkerSessionId } from '../sessionId'
import type {
  ProjectState,
  SuperAgentServiceOptions,
  SuperAgentShutdownResult,
  SuperAgentWorkerDeliverer,
  SuperAgentWorkerReportResult,
} from './types'
import {
  renderSuperAgentDesktopResultReply,
  renderSuperAgentResultReply,
  superAgentExcerpt,
} from './replies'

const STALE_AFTER_MS = 5_000
/** T11 #81：显式 shutdown 的在途 Effect 有界等待参考值（§9.5，10 秒）。 */
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000
/** T20 #90：unavailable Eval 的处置窗口（§10.4：24 小时内可重新评估或显式忽略）。 */
const EVAL_DISPOSAL_WINDOW_MS = 24 * 60 * 60 * 1000
/** T24 #93：候选登记上限（只读视图，防止长期运行无限增长）。 */
const MAX_SOURCE_CANDIDATES = 50

/** T18 #88：Outbox 各类投递对应的健康类别（effect:<kind>）。 */
const OUTBOX_HEALTH_CATEGORY: Record<SuperAgentOutboxKind, SuperAgentHealthCategory> = {
  launch: 'effect:launch',
  delivery: 'effect:delivery',
  relay: 'effect:relay',
  reply: 'effect:reply',
  reviewReminder: 'effect:reviewReminder',
}

export function createServiceRuntime(options: SuperAgentServiceOptions) {
  const projects = new Map<string, ProjectState>()
  /** T12 #82：策略闸门与检查点候选清单共用的探针；检查点存储按 repoRoot 分键共享。 */
  const probe = options.probe ?? defaultWorkspaceProbe
  const checkpoints = options.checkpoints ?? createCheckpointStore({ run: createExecFileGitRunner() })

  /**
   * T11 #81：shutdown 期间停止接受新命令 —— draining 与 closed 都拒绝；
   * 读路径（state/health/queue/tickets/attentions）不设闸。
   */
  function assertCommandsAllowed(project: ProjectState, repoRoot: string): void {
    if (project.phase !== 'open') {
      throw superAgentError('shuttingDown', { repoRoot })
    }
  }

  /** T20 #90：处置窗口时钟（测试注入接缝）。 */
  const now = options.now ?? (() => new Date())

  /**
   * T20 #90：把领域里 undisposed 的 unavailable Eval 对账进健康报告。
   * 超过 24 小时未处置的自动释放（dismiss 审计）——不再提示、不阻塞 Thread；
   * 窗口内的按主体项上报（evalUnavailable），供面板重新评估/忽略。
   */
  function syncEvalHealth(project: ProjectState): void {
    const nowMs = now().getTime()
    for (const evalRecord of Object.values(project.domain.state.evals)) {
      if (evalRecord.state !== 'unavailable') continue
      const unavailableAtMs = Date.parse(evalRecord.decision?.at ?? evalRecord.createdAt)
      if (Number.isNaN(unavailableAtMs)) continue
      if (nowMs - unavailableAtMs > EVAL_DISPOSAL_WINDOW_MS) {
        project.domain.dismissEval({
          evalId: evalRecord.evalId,
          at: new Date(nowMs).toISOString(),
        })
        project.health.dismiss('eval', evalRecord.evalId)
        continue
      }
      project.health.recordFailure('eval', {
        code: 'evalUnavailable',
        subjectId: evalRecord.evalId,
        at: new Date(unavailableAtMs).toISOString(),
      })
    }
  }

  /** T24 #93：Source 游标/隔离文件与项目状态同目录（无 userDataDir 时退到临时目录）。 */
  function sourceDataDirOf(repoRoot: string): string {
    const root = options.userDataDir ?? join(tmpdir(), 'spacecode-super-agent-sources')
    return projectDirOf(root, projectKeyOf(repoRoot))
  }

  /** T24 #93：把 Ingestor 的候选裁剪成只读视图 DTO（不携带完整领域引用）。 */
  function candidateViewOf(candidate: SourceCandidate): SuperAgentSourceCandidate {
    return {
      triggerId: candidate.trigger.triggerId,
      key: candidate.trigger.key,
      reason: candidate.reason,
      strength: candidate.strength,
      basis: candidate.basis,
      bot: candidate.bot,
      threadIds: [...candidate.trigger.threadIds],
      channel: candidate.trigger.channel,
      text: candidate.trigger.text,
      at: candidate.trigger.at,
    }
  }

  /**
   * T24 #93：按项目级配置装配 Source。
   * 未配置 → null（行为与接入前完全一致）；配置非法/凭据缺失 → 计入健康并
   * 保持不轮询，绝不带空凭据启动；装配成功 → 返回待启动的 Ingestor。
   */
  function buildSourceIngestor(
    repoRoot: string,
    domain: SuperAgentDomain,
    health: SuperAgentHealthTracker,
    store: ProjectStore<SuperAgentDomainState> | null,
    onCandidate: (candidate: SourceCandidate) => void,
  ): SourceIngestor | null {
    const parsed =
      options.sources !== undefined
        ? parseSuperAgentSourcesConfig(options.sources)
        : parseSuperAgentSourcesConfig(store?.project.sources)
    if (parsed.kind === 'absent') return null
    if (parsed.kind === 'invalid') {
      health.recordFailure('source', { code: 'sourceConfigInvalid' })
      return null
    }
    try {
      const factory = options.sourceFactory ?? ((config: SuperAgentSourcesConfig) => buildExternalSources({ config }))
      const sources = factory(parsed.config, { repoRoot })
      if (sources.length === 0) return null
      const dir = sourceDataDirOf(repoRoot)
      return createSourceIngestor({
        domain,
        sources,
        cursorStore: createSourceCursorStore(dir),
        quarantine: createSourceQuarantine(dir),
        pollIntervalMs:
          parsed.config.feishuIm?.pollIntervalMs ?? parsed.config.githubPr?.pollIntervalMs,
        onCandidate,
        onStatus: (status) => {
          const category = `source:${status.sourceId}`
          if (status.consecutiveFailures > 0) {
            health.recordFailure(category, { code: 'sourceReadFailed' })
          } else {
            health.recordSuccess(category)
          }
        },
      })
    } catch (err) {
      // 配置/凭据错误是可见的系统问题；保持不轮询，不静默吞掉。
      const payload = serializeSuperAgentError(err)
      health.recordFailure('source', { code: payload.code })
      return null
    }
  }

  function projectOf(repoRoot: string): ProjectState {
    let project = projects.get(repoRoot)
    if (!project) {
      // T20 #90：处置审计时间戳与处置窗口共用服务时钟（测试注入接缝）。
      const health = createSuperAgentHealthTracker({ repoRoot, now })
      health.subscribe((report) => options.onHealthChanged?.(repoRoot, report))
      // T11 #81：迁移 → 锁 → seq 重放由 Store 完成后按恢复顺序对账；
      // Store 打不开（锁被活进程持有/迁移失败/损坏）抛 projectStoreUnavailable，
      // 不静默降级成无持久化双写。未配置 userDataDir 时保持纯内存。
      let domain: SuperAgentDomain
      let store: ProjectStore<SuperAgentDomainState> | null = null
      let startupRecovery: StartupRecoveryResult | null = null
      if (options.userDataDir) {
        const persisted = openPersistedSuperAgentProject({
          userDataDir: options.userDataDir,
          repoRoot,
          deps: options.storeDeps,
          sources: options.sources,
        })
        store = persisted.store
        domain = persisted.domain
        startupRecovery = runStartupRecovery(domain)
      } else {
        domain = createSuperAgentDomain()
      }
      const projector = createSuperAgentProgressProjector({
        domain,
        repoRoot,
        onTicketUpdated: (event) => {
          options.onTicketUpdated?.(repoRoot, event)
          const current = projects.get(repoRoot)
          if (current) {
            for (const ticket of event.tickets) notifyWorkerUpdated(current, repoRoot, ticket.ticketId)
          }
        },
        onTicketProgress: (progress) => options.onTicketProgress?.(repoRoot, progress),
      })
      const attentionProjector = createSuperAgentAttentionProjector({
        domain,
        repoRoot,
        onAttentionEvent: (event) => options.onAttentionEvent?.(repoRoot, event),
      })
      const scheduler = createSuperAgentScheduler({
        domain,
        repoRoot,
        launcher: resolveLauncher(repoRoot),
        checkpoints,
        onQueueChanged: (snapshot) => options.onQueueChanged?.(repoRoot, snapshot),
        onPreparingChanged: (ticketId, preparing) => projector.setPreparing(ticketId, preparing),
        onDomainChanged: () => {
          projector.sync()
          attentionProjector.sync()
        },
        // #101：accept 建单时的 origin 人消息此刻才落成 Input（授权链要求），
        // 受控 acknowledgement 必须指向它。
        onOriginHumanInput: (ticketId, inputId) => {
          enqueueSuperAgentReply(
            repoRoot,
            ticketId,
            `reply:ack:${inputId}`,
            { replyType: 'acknowledgement', inReplyTo: inputId },
            (project) => {
              const input = project.domain.state.inputs[inputId]
              if (!input) return null
              return {
                kind: 'reply',
                replyType: 'acknowledgement',
                text: `收到：${superAgentExcerpt(input.text)}。已交给 Worker 处理。`,
                inReplyTo: inputId,
                attentionId: null,
                reportId: null,
              }
            },
          )
        },
        onLaunchError: (ticketId, _err) => {
          // launch 失败计入健康（effect:launch），错误信息带 ticketId 便于追溯
          health.recordFailure('effect:launch', {
            code: 'engineLaunchFailed',
            ticketId,
          })
        },
      })
      // T10 #80：review 超时提醒引擎 —— 水位写入领域后同步投影，
      // 卡片的 reviewRemindedAt 变化经既有 ticket.updated 广播到渲染端。
      const reviewReminder = createSuperAgentReviewReminder({
        domain,
        hours: options.reviewReminder?.hours,
        now: options.reviewReminder?.now,
        sweepIntervalMs: options.reviewReminder?.sweepIntervalMs,
        onRemind: () => {
          projector.sync()
        },
      })
      // T18 #88：Outbox runner —— sent 记健康恢复；waiting/dropped 计入对应
      // effect:<kind> 健康项（失败信息带 ticketId 便于追溯）。
      // #101：desktop 通道——reply 作为 IM 气泡推回 Router 会话。用稳定
      // messageId + startTurn:false，重复投递由渲染端按 id 去重，且不额外触发
      // 一轮 Router 对话。role:'assistant' 是这条气泡的归属：它是宿主替 Agent
      // 说给人听的话，落成 user 会被当成人在说话（渲染成用户气泡、重试时重发）。
      const desktopChannel =
        options.outbox?.desktop && options.bridge
          ? createSuperAgentDesktopOutboxChannel({
              push: (message) => {
                const target =
                  projects.get(repoRoot)?.router?.sessionId ??
                  superAgentRouterEngineSessionId(repoRoot)
                options.bridge!.pushUserMessage({
                  sessionId: target,
                  content: message.payload.kind === 'reply' ? message.payload.text : '',
                  title: 'Super Agent',
                  projectPath: repoRoot,
                  sessionType: 'superAgent',
                  messageId: message.messageId,
                  startTurn: false,
                  role: 'assistant',
                })
              },
            })
          : null
      const defaultExternal = options.outbox?.external
        ? createDefaultExternalOutboxChannels()
        : null
      const feishuChannel = options.outbox?.feishu === undefined
        ? (defaultExternal?.feishu ?? null)
        : options.outbox.feishu
      const githubChannel = options.outbox?.github === undefined
        ? (defaultExternal?.github ?? null)
        : options.outbox.github
      const registrations: SuperAgentOutboxChannelRegistration[] = []
      if (desktopChannel) {
        registrations.push({ exact: DESKTOP_OUTBOX_CHANNEL, channel: desktopChannel })
      }
      if (feishuChannel) {
        registrations.push({ prefix: FEISHU_OUTBOX_CHANNEL_PREFIX, channel: feishuChannel })
      }
      if (githubChannel) {
        registrations.push({ prefix: GITHUB_OUTBOX_CHANNEL_PREFIX, channel: githubChannel })
      }
      const routedChannel = registrations.length > 0
        ? createSuperAgentOutboxChannelRouter(registrations)
        : null
      const outboxChannel = options.outbox?.channel ?? routedChannel
      const outbox = outboxChannel
        ? createSuperAgentOutbox({
            domain,
            channel: outboxChannel,
            limits: options.outbox?.limits,
            now: options.outbox?.now,
            sweepIntervalMs: options.outbox?.sweepIntervalMs,
            onSettled: (message) => {
              const category = OUTBOX_HEALTH_CATEGORY[message.kind]
              if (message.status === 'sent') {
                health.recordSuccess(category)
              } else if (message.status === 'dropped') {
                health.recordFailure(category, {
                  code: 'outboxDropped',
                  ticketId: message.ticketId,
                })
              } else if (message.status === 'pending' && message.attempts > 0) {
                health.recordFailure(category, {
                  code: 'outboxWaiting',
                  ticketId: message.ticketId,
                })
              }
            },
          })
        : null
      // T24 #93：Source 接入 —— 未配置则不装配；启用的 Source 在项目落地后启动。
      // 候选只登记事实（有界、只读视图），不在此建单。
      const sourceCandidates: SuperAgentSourceCandidate[] = []
      const sourceIngestor = buildSourceIngestor(repoRoot, domain, health, store, (candidate) => {
        sourceCandidates.push(candidateViewOf(candidate))
        if (sourceCandidates.length > MAX_SOURCE_CANDIDATES) {
          sourceCandidates.splice(0, sourceCandidates.length - MAX_SOURCE_CANDIDATES)
        }
        // #99：候选到达即尝试建批；没有 Router（未接引擎）时由 evalDriver 为 null 忽略。
        projects.get(repoRoot)?.evalDriver?.pump()
      })
      // #104：后台作业注册表 —— 作业事件由 Executor 识别、这里落生命周期。
      // 引擎没有枚举能力（Gateway 答 unknown），所以注册表只认引擎事件证明过的作业。
      const backgroundJobs = createSuperAgentBackgroundJobs({
        now: options.backgroundJobs?.now,
        maxAgeMs: options.backgroundJobs?.maxAgeMs,
        sweepIntervalMs: options.backgroundJobs?.sweepIntervalMs,
        onKill: (job) => {
          const current = project
          if (!options.bridge || !current) return
          void options.bridge.stopEngineTask(job.sessionId, job.jobId).catch(() => {
            current.health.recordFailure('effect:launch', {
              code: 'backgroundJobKillFailed',
              ticketId: job.ticketId,
            })
          })
        },
        onCompleted: (job) => {
          const current = project
          if (!current) return
          // shell 完成 → 新 Input 唤醒；函数体在首个 await 前同步登记 pending 标记，
          // 让紧接着的 onDrained 不提前释放 Executor 的 hold。
          void wakeWorkerForBackgroundCompletion(repoRoot, current, job)
        },
        onTimeout: (event) => {
          const current = project
          if (!current) return
          reportBackgroundTimeout(current, event)
        },
        onDrained: (ticketId) => {
          const current = project
          if (!current) return
          if (current.pendingBackgroundWake.has(ticketId)) return
          current.executor?.releaseBackgroundHold(ticketId)
        },
      })
      project = {
        seq: 0,
        router: null,
        health,
        domain,
        scheduler,
        projector,
        attentionProjector,
        observedWorkers: new Set(),
        takeover: null,
        reviewReminder,
        backgroundJobs,
        pendingBackgroundWake: new Set(),
        outbox,
        store,
        phase: 'open',
        startupRecovery,
        checkpoints,
        executor: null,
        routerRunner: null,
        evalDriver: null,
        sourceIngestor,
        sourceCandidates,
      }
      projects.set(repoRoot, project)
      wireRuntime(project, repoRoot)
      // T24 #93：Source 轮询跨项目独立；未配置时 sourceIngestor 为 null，不启动。
      sourceIngestor?.start()
      // 持久化 scheduled effect：项目一落地即开始周期扫描（含一次即时重建扫描）
      reviewReminder.start()
      // #104：后台作业周期扫描（30 分钟上限）随项目启动。
      backgroundJobs.start()
      // T18 #88：Outbox 落地即续做 —— pending 消息重启后立即恢复投递
      outbox?.start()
      // T11 #81：恢复续跑 —— 持久化项目启动即补跑队列（busy 恢复代次与
      // 重启前已排队的 pending），并把恢复后的卡片/注意力现状推给已连接面板。
      if (startupRecovery) {
        project.scheduler.resume()
        project.projector.sync()
        project.attentionProjector.sync()
      }
    }
    return project
  }

  /**
   * 调度器的 launcher 接缝。
   *
   * 注入的 fake 优先（领域用例）；否则只有配了引擎接缝才给一个「延迟取 Executor」
   * 的 launcher —— Executor 反过来要用 scheduler，只能在 project 落地之后才存在，
   * 而 launcher 在 scheduler 构造时就得传进去。两者都没配 → null：工单如实排队，
   * 不假装启动。
   */
  function resolveLauncher(repoRoot: string): WorkerLauncher | null {
    if (options.launcher !== undefined) return options.launcher ?? null
    if (!options.bridge) return null
    return {
      launch: (request) => {
        const executor = projects.get(repoRoot)?.executor
        if (!executor) {
          return Promise.reject(superAgentError('engineLaunchFailed', { repoRoot }))
        }
        return executor.launch(request)
      },
    }
  }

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
    command: SuperAgentDispatchCommand & { model?: string; resumeTicketId?: string },
  ): SuperAgentDispatchResult {
    const outcome = project.scheduler.dispatch({
      requestId: command.requestId,
      title: command.title,
      repoRoot,
      text: command.text,
      note: command.note,
      model: command.model,
      resumeTicketId: command.resumeTicketId,
      actor: command.actor ?? 'desktop-user',
      contextPaths: command.contextPaths ?? [],
      attachments: command.attachments ?? [],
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
   * Router 投影落地（幂等）。
   *
   * 会话 id 由项目根稳定派生（设计 §5.3）：重启后仍是同一条 Router 会话，
   * 引擎按已有 transcript --resume，IM 历史不会每次从零开始。
   */
  function ensureRouterProjection(
    project: ProjectState,
    repoRoot: string,
  ): { sessionId: string; running: boolean } {
    if (!project.router) {
      project.router = {
        sessionId: superAgentRouterEngineSessionId(repoRoot),
        running: project.routerRunner?.isRunning() ?? false,
      }
      project.seq += 1
    }
    return project.router
  }

  /**
   * Router 轮次状态收敛：把 Runner 的真值写回 router 投影再广播。
   *
   * 投影只反映 Router 自己，不动领域 seq —— 卡片断档重拉看的是领域水位，
   * 与 typing 状态无关，把两者混在一起会让每次闲聊都触发全量重拉。
   */
  function notifyRouterStatus(project: ProjectState, repoRoot: string): void {
    if (!project.router) return
    project.router.running = project.routerRunner?.isRunning() ?? false
    options.onRouterStatusChanged?.(repoRoot, { ...project.router })
  }

  /**
   * 运行时接线（设计 §4.2、§7.1）。
   *
   * Executor 与 RouterRunner 反过来都要用 project 的 domain/scheduler/projector，
   * 只能在 project 落地后创建 —— 在此之前 launcher/workerDeliverer 是 null，
   * 工单保持排队而不假装启动。注入接缝（options.launcher / options.workerDeliverer /
   * options.bridge）保留给测试：给了就不再用真实引擎通路。
   */
  function wireRuntime(project: ProjectState, repoRoot: string): void {
    const bridge = options.bridge
    // 没有引擎接缝 = 没有运行时可接（领域用例、未接线的环境）：launcher 保持
    // null，工单如实排队；Router 会话也不会被拉起。
    if (!bridge) return

    // 注入了 fake launcher 的用例不建真实 Executor（它的事件订阅会白挂着）；
    // 只有走引擎接缝时才需要。
    if (options.launcher === undefined) {
      project.executor = createSuperAgentExecutor({
        bridge,
        resolveGeneration: (assignmentId) =>
          project.domain.state.assignments[assignmentId]?.generation ?? 1,
        titleOf: (ticketId) => project.domain.state.tickets[ticketId]?.title ?? ticketId,
        modelOf: (ticketId) => project.domain.state.tickets[ticketId]?.execution.model,
        assignmentIdOf: (ticketId) => {
          const ids = project.domain.state.tickets[ticketId]?.assignmentIds
          return ids?.[ids.length - 1]
        },
        humanInputIds: (ticketId) =>
          (project.domain.state.tickets[ticketId]?.inputIds ?? [])
            .filter((id) => project.domain.state.inputs[id]?.human === true),
        hooks: {
          onStatusChanged: (ticketId) => notifyWorkerUpdated(project, repoRoot, ticketId),
          ingest: (text) => {
            const report = applyWorkerReport(repoRoot, project, { text })
            return {
              final: isSuperAgentHandoffReport(report.kind),
              kind: report.kind,
              summary: report.summary,
              ticketId: report.ticketId,
            }
          },
          onProtocolFailure: (context) => {
            // 协议失败按设计 §7.4 落一份 failed Report（原文只进日志，不进领域），
            // reportId 绑定 assignmentId：同一执行的重复失败被幂等确认，不刷屏。
            try {
              project.domain.report({
                ticketId: context.ticketId,
                assignmentId: context.assignmentId,
                reportId: `protocol-failure:${context.assignmentId}`,
                kind: 'failed',
                summary: '本轮结束没有有效的最终 Report（汇报协议失败）',
              })
            } catch {
              // 执行已结束等非法迁移：只留健康，不伪造事实
            }
            project.health.recordFailure('effect:launch', {
              // #100：Worker 指令块解析失败时按稳定错误码上报，不统一写成 reportInvalid。
              code: context.code ?? 'reportInvalid',
              ticketId: context.ticketId,
            })
            project.projector.sync()
            project.attentionProjector.sync()
            project.routerRunner?.relay(renderSuperAgentRouterEvent({
              ticketId: context.ticketId,
              title: project.domain.state.tickets[context.ticketId]?.title ?? context.ticketId,
              kind: 'failed',
              summary: '本轮结束没有有效的最终 Report（汇报协议失败），请打开 Worker 查看详情。',
            }))
          },
          onInterrupted: (context) => {
            project.health.recordFailure('effect:launch', {
              code: 'engineLaunchFailed',
              ticketId: context.ticketId,
            })
          },
          relay: (info) => {
            const ticket = project.domain.state.tickets[info.ticketId]
            project.routerRunner?.relay(
              renderSuperAgentRouterEvent({
                ticketId: info.ticketId,
                title: ticket?.title ?? info.ticketId,
                kind: info.kind,
                summary: info.summary,
              }),
            )
          },
          onPermissionRequest: (context) => {
            try {
              project.domain.requestPermission({
                ticketId: context.ticketId,
                assignmentId: context.assignmentId,
                sessionId: context.sessionId,
                requestId: context.requestId,
                question: context.question,
              })
            } catch {
              // 工单已结束/执行已换代：不补建 Attention，进程由 stop 路径收尾
            }
            // 等权限不占逻辑槽位（进程现场仍由 Executor 持有），下一张可以开跑；
            // 回答时会经 Scheduler 重新取槽再应答。
            project.scheduler.holdForPermission(context.ticketId)
            project.attentionProjector.sync()
          },
          onPermissionCancelled: (context) => {
            project.domain.withdrawPermission({
              sessionId: context.sessionId,
              requestId: context.requestId,
            })
            // 若请求是被引擎侧自动裁决（而非中止/退出），Worker 会继续跑：
            // 重新占住槽位，避免「已释放但实际在跑」的调度账错位。
            void project.scheduler.acquireForPermissionAnswer(context.ticketId)
            project.attentionProjector.sync()
          },
          // #104：引擎事件 → 后台作业注册表（注册/完成；未知工单由注册表忽略）。
          onBackgroundJob: (context) => {
            project.backgroundJobs.apply(context)
          },
          // #104：turn 结束仍占槽的后台作业 → Executor 保留活动状态；收尾时再 handoff。
          hasBackgroundWork: (ticketId) => project.backgroundJobs.hasBackgroundWork(ticketId),
          onBackgroundHandoff: (ticketId) => {
            project.scheduler.handoff(ticketId, { turnEnded: true, backgroundWork: false })
          },
        },
      })
    }

    const statusQuery = createSuperAgentSessionStatusQuery({
      repoRoot,
      domain: project.domain,
      cards: () => project.projector.cards(),
      queue: () => project.scheduler.queue(),
      progress: (ticketId) => project.projector.peekProgress(ticketId),
    })

    const routerRunner = createSuperAgentRouterRunner({
      repoRoot,
      sessionId: superAgentRouterEngineSessionId(repoRoot),
      bridge,
      hooks: {
        dispatch: (input) =>
          applyDispatch(repoRoot, project, {
            requestId: input.requestId,
            title: input.title,
            text: input.text,
            note: input.note ?? undefined,
            model: input.model,
            resumeTicketId: input.resumeTicketId,
            actor: 'router',
          }),
        attach: (input) => applyRouterAttach(repoRoot, project, input),
        retry: (input) => applyRouterRetry(repoRoot, project, { ticketId: input.ticketId }),
        stop: (input) =>
          // reason 用旁注：人在快照上看到的是卡片，被停的原因留在工单事实里。
          applyTicketStop(repoRoot, project, {
            ticketId: input.ticketId,
            reason: input.note ?? undefined,
          }),
        onStatusChanged: () => notifyRouterStatus(project, repoRoot),
        onFailure: (code) => project.health.recordFailure('effect:relay', { code }),
        // 路由指令被拒时只累计健康计数的话，人听到的仍是 Router 按承诺编好的那句话。
        // 把"这条没执行、为什么"作为事实送回会话尾部，让它有机会如实交代；
        // 计数已经由 onFailure 做过，这里不再重复计入，避免同一失败敲两下阶梯。
        // 中继轮（本轮没有人的原话）不回灌，否则一条被拒的中继会引出下一条中继。
        onRouteRejected: (rejection) => {
          if (!rejection.humanTurn) return
          project.routerRunner?.relay(renderSuperAgentRouteRejected(rejection))
        },
        sourceRequests: (requestId) => {
          const sources = Object.values(project.domain.state.triggers)
            .filter((trigger) => trigger.source === 'desktop-router' && trigger.human)
            .sort((a, b) => a.ordinal - b.ordinal)
          const current = sources.findIndex((trigger) => trigger.meta.requestId === requestId)
          if (current < 0) return []
          return sources.slice(Math.max(0, current - 19), current + 1).map((trigger) => ({
            requestId: String(trigger.meta.requestId),
            text: trigger.text,
          }))
        },
        // 每轮把人正问的"有哪些活在跑"的答案送到模型面前（§8.1）。读路径先同步
        // 一次投影，卡片水位与领域事实不一致时自愈，而不是注入一份过期快照。
        statusContext: () => {
          project.projector.sync()
          return renderSuperAgentRouterStatusContext(statusQuery.statusQuery())
        },
      },
    })

    project.routerRunner = routerRunner

    // #99：Eval 闭环 —— 候选按 Thread 建批，经 Router 评估后落 Decision。
    // 领域事实变化复用既有投影/调度路径；协议失败与 unavailable 进 'eval' 健康项，
    // 新一轮成功裁决时清掉该项的连续失败。
    project.evalDriver = createSuperAgentEvalDriver({
      domain: project.domain,
      repoRoot,
      router: { evaluate: (turn) => routerRunner.evaluate(turn) },
      onChanged: () => {
        project.projector.sync()
        project.attentionProjector.sync()
        syncEvalHealth(project)
        project.scheduler.resume()
      },
      onFailure: (code, evalId) => {
        project.health.recordFailure('eval', { code, subjectId: evalId || null })
      },
      onDecided: () => project.health.recordSuccess('eval'),
    })
    project.evalDriver.start()
    // 恢复既有 pending 候选（重启后不依赖下一条 Source 事件才开评估）。
    project.evalDriver.pump()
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

  function notifyWorkerUpdated(project: ProjectState, repoRoot: string, ticketId: string): void {
    const ticket = project.domain.state.tickets[ticketId]
    if (ticket) options.onWorkerUpdated?.(repoRoot, workerMirrorOf(repoRoot, project, ticketId, ticket))
  }

  /** Worker 只读镜像快照：稳定 sessionId + running + 按 generation 升序的代次分段。 */
  function workerMirrorOf(
    repoRoot: string,
    project: ProjectState,
    ticketId: string,
    ticket: SuperAgentTicket,
  ): SuperAgentWorkerMirror {
    const state = project.domain.state
    const segments = ticket.assignmentIds
      .map((id) => state.assignments[id])
      .filter((assignment) => assignment !== undefined)
      .sort((a, b) => a.generation - b.generation)
      .map((assignment) => ({
        assignmentId: assignment.assignmentId,
        generation: assignment.generation,
        state: assignment.state,
        endedReason: assignment.endedReason,
        createdAt: assignment.createdAt,
        startedAt: assignment.startedAt,
        endedAt: assignment.endedAt,
        reportKind: assignment.report?.kind ?? null,
        reportSummary: assignment.report?.summary ?? null,
      }))
    return {
      repoRoot,
      ticketId,
      title: ticket.title,
      // 引擎会话 id（UUIDv5 派生，见 sessionId.ts）：渲染端按它登记只读会话，
      // 事件与 transcript 都挂在同一个 id 上；可读标签 superagent-worker-<ticket>
      // 不能直接交给 CLI。
      sessionId: superAgentTicketWorkerSessionId(ticket),
      running: project.executor?.isRunning(ticketId) ?? false,
      ticketState: project.projector.cards().find((card) => card.ticketId === ticketId)?.state ?? 'queued',
      takenOver: project.takeover?.ticketId === ticketId,
      segments,
    }
  }

  /**
   * #104：后台 shell 作业完成 → 转成该工单的新 Input，经既有投递/闸门路径唤醒。
   *
   * 只在外层 `working`/`idle` 阶段唤醒：review/answer 归人，后台结果只留审计；
   * 迟到完成（Assignment 已结束）在注册表层已被忽略，不会走到这里。
   */
  async function wakeWorkerForBackgroundCompletion(
    repoRoot: string,
    project: ProjectState,
    job: SuperAgentBackgroundJob,
  ): Promise<void> {
    const ticket = project.domain.state.tickets[job.ticketId]
    if (!ticket || ticket.state !== 'open') return
    const latest = latestAssignmentOf(
      ticket.assignmentIds
        .map((assignmentId) => project.domain.state.assignments[assignmentId])
        .filter((assignment) => assignment !== undefined),
    )
    if (!latest || latest.state !== 'running') return
    const stage = project.domain.stageOf(job.ticketId)
    if (stage !== 'working' && stage !== 'idle') return

    const requestId = `background:${job.jobId}`
    const outputTail = job.outputTail ?? readBackgroundOutputTail(job.outputPath)
    const text = [
      '[后台作业完成]',
      `作业 ${job.jobId}（${job.kind === 'shell' ? '后台 shell' : 'subagent'}）已结束。`,
      outputTail
        ? `最后输出摘录：${outputTail}`
        : '没有可用的输出摘录；如需细节请用引擎的作业输出工具查看。',
      '请据此继续本工单；需要汇报时仍按 super-agent:report 围栏输出。',
    ].join('\n')
    let added: AddInputResult
    try {
      added = project.domain.addInput({
        ticketId: job.ticketId,
        requestId,
        kind: 'note',
        human: false,
        text,
      })
    } catch {
      // 工单已结束/闸门锁死：不唤醒，也不猜投递成功。
      return
    }
    project.projector.sync()
    project.attentionProjector.sync()
    if (!added.delivered && !added.duplicate) return

    // 首个 await 之前同步登记：紧接着的 onDrained 不能提前释放 Executor 的 hold。
    project.pendingBackgroundWake.add(job.ticketId)
    const result = await settleWorkerInputDelivery(
      repoRoot,
      project,
      { ticketId: job.ticketId, requestId, text },
      added,
    )
    if (!result.delivered) {
      // 没投出去就没有新 turn 会来收尾，立刻释放 hold 并把槽位还回去。
      project.pendingBackgroundWake.delete(job.ticketId)
      project.executor?.releaseBackgroundHold(job.ticketId)
    }
  }

  /**
   * #104：30 分钟上限的落账 —— 中止 shell 作业、释放 subagent，并让工单报 waiting。
   * 只有「等后台工作」的 waiting 报告会被改写成超时说明；review/blocked 归人，不动。
   */
  function reportBackgroundTimeout(project: ProjectState, event: SuperAgentBackgroundTimeout): void {
    project.health.recordFailure('effect:launch', {
      code: 'backgroundJobTimeout',
      ticketId: event.ticketId,
    })
    const ticket = project.domain.state.tickets[event.ticketId]
    if (!ticket || ticket.state !== 'open') {
      project.pendingBackgroundWake.delete(event.ticketId)
      return
    }
    const latest = latestAssignmentOf(
      ticket.assignmentIds
        .map((assignmentId) => project.domain.state.assignments[assignmentId])
        .filter((assignment) => assignment !== undefined),
    )
    if (!latest || latest.state !== 'running') {
      project.pendingBackgroundWake.delete(event.ticketId)
      project.executor?.releaseBackgroundHold(event.ticketId)
      return
    }
    if (!latest.report || latest.report.kind !== 'waiting') {
      // 报告不是 waiting（review/blocked 等）时超时只做审计，不把人手上的工单拉走。
      project.pendingBackgroundWake.delete(event.ticketId)
      project.executor?.releaseBackgroundHold(event.ticketId)
      return
    }
    const summary = renderBackgroundTimeoutSummary(event)
    try {
      project.domain.report({
        ticketId: event.ticketId,
        assignmentId: latest.assignmentId,
        reportId: `background-timeout:${latest.assignmentId}:${event.at}`,
        kind: 'waiting',
        summary,
      })
    } catch {
      // 报告竞争失败（例如同一刻被别的出口改过）：审计已留，不硬覆盖。
    }
    project.pendingBackgroundWake.delete(event.ticketId)
    project.projector.sync()
    project.attentionProjector.sync()
    project.routerRunner?.relay(
      renderSuperAgentRouterEvent({
        ticketId: event.ticketId,
        title: ticket.title,
        kind: 'waiting',
        summary,
      }),
    )
    project.executor?.releaseBackgroundHold(event.ticketId)
  }

  function renderBackgroundTimeoutSummary(event: SuperAgentBackgroundTimeout): string {
    const lines = ['后台作业超过 30 分钟上限。']
    if (event.killed.length > 0) {
      lines.push(`已中止 shell 作业 ${event.killed.length} 个：`)
      for (const job of event.killed) {
        const tail = job.outputTail ?? readBackgroundOutputTail(job.outputPath)
        lines.push(`- ${job.jobId}${tail ? `：最后输出 ${tail}` : '：未获得输出摘录'}`)
      }
    }
    if (event.released.length > 0) {
      lines.push(
        `已释放归属、允许自行收尾的 subagent：${event.released.map((job) => job.jobId).join(', ')}。`,
      )
    }
    lines.push('请检查上述作业结果后继续或结束本工单。')
    return lines.join('\n')
  }

  /**
   * 投递接缝：注入的 fake 优先（测试），否则用本项目的 Executor。
   * 两者都没有（Executor 尚未接线）才返回 null —— 输入只落库不假投。
   */
  function resolveWorkerDeliverer(
    project: ProjectState,
  ): SuperAgentWorkerDeliverer | null {
    if (options.workerDeliverer !== undefined) return options.workerDeliverer ?? null
    return project.executor?.deliver ?? null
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

  /** T09 #79：接管/交还广播 —— 各面板据此同步，避免多面板互抢。 */
  function notifyTakeoverChanged(repoRoot: string, project: ProjectState): void {
    options.onTakeoverChanged?.(repoRoot, {
      repoRoot,
      takeover: project.takeover
        ? { repoRoot, ticketId: project.takeover.ticketId, at: project.takeover.at }
        : null,
    })
  }

  function snapshotOf(repoRoot: string, project: ProjectState): SuperAgentSnapshot {
    // T10 #80：仍在待验收且已超时提醒过的工单数（按工单去重，不按提醒次数计）。
    const reminded = Object.values(project.domain.state.tickets).filter(
      (ticket) =>
        ticket.state === 'open' &&
        ticket.reviewRemindedAt !== null &&
        project.domain.stageOf(ticket.ticketId) === 'person/review',
    ).length
    return {
      repoRoot,
      seq: project.seq,
      asOf: Date.now(),
      staleAfterMs: STALE_AFTER_MS,
      router: project.router ? { ...project.router } : null,
      // T08 #78：按工单去重的待处理 Attention 数（徽章/顶部计数联动）。
      attention: { unanswered: project.attentionProjector.pendingTickets() },
      review: { reminded },
    }
  }

  /**
   * T11 #81：解除暂停后补投挂起的 pending 输入（暂停期间到达的人消息不丢）。
   * 只投当前闸门已开、最新代次 pending/running 的工单；notAccepted 保持
   * pending（下次路径重投），unknown 转 uncertain + Attention，禁止盲目重投。
   */
  async function drainPendingInputs(
    repoRoot: string,
    project: ProjectState,
  ): Promise<void> {
    const deliverer = resolveWorkerDeliverer(project)
    if (!deliverer) return
    const state = project.domain.state
    for (const ticket of Object.values(state.tickets)) {
      if (ticket.state !== 'open') continue
      const latest = state.assignments[ticket.assignmentIds[ticket.assignmentIds.length - 1]]
      if (!latest || (latest.state !== 'pending' && latest.state !== 'running')) continue
      const facts = {
        ticket,
        assignments: ticket.assignmentIds
          .map((id) => state.assignments[id])
          .filter((assignment) => assignment !== undefined),
        inputs: ticket.inputIds
          .map((id) => state.inputs[id])
          .filter((input) => input !== undefined),
        attentions: Object.values(state.attentions).filter(
          (attention) => attention.ticketId === ticket.ticketId,
        ),
      }
      // blocked/failed 闸门未开的人消息不投：等人工解除后再走常规路径
      if (waitsForPerson(facts)) continue
      for (const inputId of [...ticket.inputIds]) {
        const input = state.inputs[inputId]
        if (
          !input ||
          input.status !== 'pending' ||
          input.context ||
          input.text === null ||
          input.requestId === null
        )
          continue
        const outcome = await deliverer({
          ticketId: ticket.ticketId,
          inputId,
          triggerId: input.triggerId,
          requestId: input.requestId,
          repoRoot,
          sessionId: superAgentTicketWorkerSessionId(ticket),
          text: input.text,
        })
        if (outcome === 'accepted') {
          project.domain.deliverInput({ inputId })
        } else if (outcome === 'unknown') {
          project.domain.markInputUncertain({ inputId, reason: 'deliveryUnknown' })
        }
      }
    }
    project.projector.sync()
    project.attentionProjector.sync()
  }

  /** T11 #81：显式 shutdown 顺序（停止接受命令 → 有界等待 → 关 Store 释放锁）。 */
  async function shutdownProject(repoRoot: string): Promise<SuperAgentShutdownResult> {
    // shutdown 不创建项目：从未打开过的 repoRoot 直接视为已落定（幂等）
    const project = projects.get(repoRoot)
    if (!project || project.phase !== 'open') {
      return { repoRoot, settledWithinBound: true }
    }
    // 1. 停止接受新命令：draining 起所有写命令被拒绝（workerReport 例外至落定）
    project.phase = 'draining'
    // 2. 停止周期扫描类 scheduled effect
    project.reviewReminder.stop()
    project.backgroundJobs.stop()
    project.evalDriver?.stop()
    if (project.outbox) project.outbox.stop()
    // T24 #93：Source 轮询同样是周期 effect —— 显式 shutdown 立即停止；
    // 已保存的游标保证下次打开从断点续读，不重放已消费事件。
    project.sourceIngestor?.stop()
    project.sourceIngestor = null
    const bound = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS
    // 3. 有界等待在途 launch 落定；超时直接结束（下次启动生成恢复代次）
    const schedulerSettled = await project.scheduler.settle(bound)
    // T18 #88：Outbox 在途 Channel 派发同样有界等待回写
    const outboxSettled = project.outbox ? await project.outbox.settle(bound) : true
    const settledWithinBound = schedulerSettled && outboxSettled
    // 4. 关闭完成：停运行时订阅（在途 launch 已由 scheduler.settle 收口），
    //    关 Store 释放项目锁
    project.phase = 'closed'
    project.routerRunner?.dispose()
    project.executor?.dispose()
    project.routerRunner = null
    project.executor = null
    project.evalDriver = null
    project.store?.close()
    return { repoRoot, settledWithinBound }
  }

  /**
   * #101：受控 reply 的入列点。授权链 / 竞态拒绝不阻断主流程（记
   * effect:reply 健康项，便于看板发现异常）。
   *
   * #103：channel 按 reply 目标解析（设计 §6.4）—— ack/answer/attention 回到
   * 人消息所在会话，result 回到工单发起会话；未启用的通道直接跳过，不误发。
   *
   * 通道先于正文确定：同一个 result 在桌面只该是一行兜底（精炼汇报是 Router 的活），
   * 在飞书/GitHub 却是唯一出口（必须带完整正文）—— 所以正文口径由 build 按通道选。
   */
  function enqueueSuperAgentReply(
    repoRoot: string,
    ticketId: string,
    messageId: string,
    shape: SuperAgentReplyChannelShape,
    build: (project: ProjectState, channel: string) => SuperAgentOutboxReplyPayload | null,
  ): void {
    const project = projects.get(repoRoot)
    if (!project?.outbox) return
    if (project.domain.state.outbox[messageId]) return
    const ticket = project.domain.state.tickets[ticketId]
    if (!ticket) return
    const channel = resolveSuperAgentReplyChannel({
      ticket,
      payload: shape,
      state: project.domain.state,
    })
    if (!replyChannelEnabled(channel)) return
    const payload = build(project, channel)
    if (!payload) return
    try {
      project.domain.enqueueOutboxMessage({
        messageId,
        ticketId,
        channel,
        payload,
      })
      project.outbox.pump()
    } catch (err) {
      if (!(err instanceof SuperAgentDomainError)) throw err
      project.health.recordFailure('effect:reply', { code: err.code, ticketId })
    }
  }

  function replyChannelEnabled(channel: string): boolean {
    if (options.outbox?.channel) return true
    if (channel === DESKTOP_OUTBOX_CHANNEL) return options.outbox?.desktop === true
    if (channel.startsWith(FEISHU_OUTBOX_CHANNEL_PREFIX)) {
      return options.outbox?.feishu === undefined
        ? options.outbox?.external === true
        : options.outbox.feishu !== null
    }
    if (channel.startsWith(GITHUB_OUTBOX_CHANNEL_PREFIX)) {
      return options.outbox?.github === undefined
        ? options.outbox?.external === true
        : options.outbox.github !== null
    }
    return false
  }

  return {
    projects,
    probe,
    projectOf,
    assertCommandsAllowed,
    syncEvalHealth,
    ensureRouterProjection,
    snapshotOf,
    applyDispatch,
    applyWorkerReport,
    workerMirrorOf,
    settleWorkerInputDelivery,
    answerPermissionAttention,
    applyTicketStop,
    shutdownProject,
    drainPendingInputs,
    notifyTakeoverChanged,
    bindExplicitPrFollows,
  }
}

export type ServiceRuntime = ReturnType<typeof createServiceRuntime>
