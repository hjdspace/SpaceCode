/**
 * Router 会话与健康 / Source 视图命令（从 service.ts 的返回对象拆出）。
 */
import { SuperAgentDomainError, superAgentError } from '../../errors'
import type { SuperAgentService } from '../types'
import type { ServiceRuntime } from '../runtime'

export function createRouterCommands(
  rt: ServiceRuntime,
): Pick<
  SuperAgentService,
  | 'state'
  | 'routerBind'
  | 'routerMessage'
  | 'routerAbort'
  | 'health'
  | 'sources'
  | 'evalReevaluate'
  | 'problemDismiss'
  | 'healthRetry'
> {
  const { projectOf, assertCommandsAllowed, ensureRouterProjection, snapshotOf, syncEvalHealth } = rt

  return {
    state(repoRoot) {
      return snapshotOf(repoRoot, projectOf(repoRoot))
    },

    routerBind(repoRoot) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      const router = ensureRouterProjection(project, repoRoot)
      return {
        sessionId: router.sessionId,
        running: project.routerRunner?.isRunning() ?? false,
        snapshot: snapshotOf(repoRoot, project),
      }
    },

    async routerMessage(repoRoot, command) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      const runner = project.routerRunner
      if (!runner) {
        throw superAgentError('engineLaunchFailed', { repoRoot })
      }
      if (typeof command.text !== 'string' || command.text.trim() === '') {
        throw superAgentError('invalidRouterMessage', { repoRoot })
      }
      // 先落地投影再起轮：running 广播挂在投影上，投影不在就没人收 typing 状态
      const router = ensureRouterProjection(project, repoRoot)
      project.domain.intakeTrigger({
        key: `desktop-router:${command.requestId}`,
        source: 'desktop-router',
        threadIds: [],
        actor: 'desktop-user',
        human: true,
        addressed: 'direct',
        text: command.text,
        meta: { requestId: command.requestId },
      })
      await runner.message({
        requestId: command.requestId,
        text: command.text,
        displayText: command.displayText,
        images: command.images,
        model: command.model,
      })
      return {
        sessionId: router.sessionId,
        running: runner.isRunning(),
      }
    },

    async routerAbort(repoRoot) {
      const project = projectOf(repoRoot)
      // 只中止 Router 这一轮：Worker 不受影响（设计 §10.2）
      await project.routerRunner?.abortTurn()
      return true
    },

    health(repoRoot) {
      const project = projectOf(repoRoot)
      // T20 #90：读报告前先对账 unavailable Eval（24h 窗口），保证面板看到
      // 的 eval 主体项与领域事实一致。
      syncEvalHealth(project)
      return project.health.report()
    },

    sources(repoRoot) {
      const project = projectOf(repoRoot)
      // T24 #93：只读视图 —— 运行状态 + 候选登记 + 隔离报告。
      // 未配置/已 shutdown 时 ingestor 为 null，视图如实为空。
      return {
        repoRoot,
        sources: project.sourceIngestor?.status() ?? [],
        candidates: project.sourceCandidates.map((candidate) => ({
          ...candidate,
          threadIds: [...candidate.threadIds],
        })),
        quarantine: project.sourceIngestor?.quarantineReport() ?? [],
      }
    },

    evalReevaluate(repoRoot, command) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      // 先对账处置窗口：超过 24 小时的 unavailable 已被自动释放，
      // 重新评估会被拒绝（evalNotUnavailable），符合「24 小时内可重新评估」。
      syncEvalHealth(project)
      const result = project.domain.reevaluateEval({ evalId: command.evalId })
      // 健康主体项随之解除，落 reevaluated 审计。
      project.health.resolve('eval', command.evalId)
      // Trigger 已回队：立即按新批次重新评估，不等下一条 Source 事件。
      project.evalDriver?.pump()
      return {
        evalId: result.eval.evalId,
        requeuedTriggerIds: result.requeuedTriggerIds,
      }
    },

    problemDismiss(repoRoot, command) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      const subjectId = command.subjectId ?? null
      if (command.category === 'eval' && subjectId !== null) {
        syncEvalHealth(project)
        try {
          // 显式忽略：领域侧释放扣住的 Trigger（不阻塞 Thread），落处置审计。
          project.domain.dismissEval({ evalId: subjectId })
        } catch (err) {
          // 已被处置（如 24 小时自动释放）：幂等忽略，健康条目照常清除。
          if (!(err instanceof SuperAgentDomainError && err.code === 'evalNotUnavailable')) {
            throw err
          }
        }
      }
      project.health.dismiss(command.category, subjectId)
      return project.health.report()
    },

    healthRetry(repoRoot, command) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      // 与 health()/problemDismiss 一致：先对账 unavailable Eval，再处置，
      // 返回的报告即面板最新状态（状态回显）。
      syncEvalHealth(project)
      project.health.retry(command.category, command.subjectId ?? null)
      return project.health.report()
    },
  }
}
