/**
 * 健康记账、停机、暂停 / 恢复、策略与检查点命令（从 service.ts 的返回对象拆出）。
 */
import { resolveExecutionPolicy } from '../../domain'
import { superAgentError, serializeSuperAgentError } from '../../errors'
import { parsePorcelainEntry, type SuperAgentCheckpointStore } from '../../checkpoint'
import { cloneSuperAgentPolicy } from '../../policy'
import type { SuperAgentService, SuperAgentShutdownResult } from '../types'
import type { ServiceRuntime } from '../runtime'

function checkpointDirtyOf(
  cp: ReturnType<SuperAgentCheckpointStore['latest']> | null,
): Set<string> {
  return new Set((cp?.entries ?? []).map((entry) => entry.replace(/\\/g, '/')))
}

export function createSystemCommands(
  rt: ServiceRuntime,
): Pick<
  SuperAgentService,
  | 'recordHealthSuccess'
  | 'recordHealthFailure'
  | 'noteError'
  | 'shutdown'
  | 'shutdownAll'
  | 'pause'
  | 'resume'
  | 'authorizationPolicy'
  | 'authorizationPolicySet'
  | 'executionPolicy'
  | 'setExecutionPolicy'
  | 'checkpoint'
  | 'checkpointRollback'
> {
  const { projectOf, assertCommandsAllowed, shutdownProject, drainPendingInputs, projects, probe, parallelMaxWorkersCap } = rt

  return {
    recordHealthSuccess(repoRoot, category) {
      projectOf(repoRoot).health.recordSuccess(category)
    },

    recordHealthFailure(repoRoot, category, detail) {
      projectOf(repoRoot).health.recordFailure(category, detail)
    },

    noteError(repoRoot, err) {
      const payload = serializeSuperAgentError(err)
      if (!payload.known) {
        projectOf(repoRoot).health.recordFailure('unknownError', { code: payload.code })
      }
      return payload
    },

    async shutdown(repoRoot) {
      return shutdownProject(repoRoot)
    },

    async shutdownAll() {
      const results: SuperAgentShutdownResult[] = []
      for (const repoRoot of [...projects.keys()]) {
        results.push(await shutdownProject(repoRoot))
      }
      return results
    },

    pause(repoRoot) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      project.domain.pauseProject()
      return true
    },

    async resume(repoRoot) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      project.domain.resumeProject()
      // 暂停期间到达的人消息不丢：补投挂起输入后续跑队列
      await drainPendingInputs(repoRoot, project)
      project.scheduler.resume()
      // 暂停期间不开始新 Eval；恢复后把积压候选重新建批。
      project.evalDriver?.pump()
      return true
    },

    authorizationPolicy(repoRoot) {
      const project = projectOf(repoRoot)
      return {
        repoRoot,
        // 深拷贝：视图跨 IPC/测试边界，调用方不得借引用改到领域状态
        policy: cloneSuperAgentPolicy(project.domain.state.policy),
      }
    },

    async authorizationPolicySet(repoRoot, command) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      const result = project.domain.setPolicy({
        acceptMode: command.acceptMode,
        rules: command.rules,
        admissions: command.admissions,
      })
      if (result.changed) {
        // 新版本会丢弃/重排运行中 Eval：同步卡片与 Attention 投影，
        // 让 UI 立刻看到领域 seq 与工单事实一致，而不是等下一次事件。
        project.projector.sync()
        project.attentionProjector.sync()
        // 旧版本 Eval 已丢弃、Trigger 已回队：按新 Policy 立即重开评估。
        project.evalDriver?.pump()
      }
      return {
        repoRoot,
        policy: cloneSuperAgentPolicy(result.policy),
        changed: result.changed,
        discardedEvalIds: [...result.discardedEvalIds],
      }
    },

    executionPolicy(repoRoot) {
      const project = projectOf(repoRoot)
      const policy = project.domain.state.executionPolicy
      return {
        repoRoot,
        policy: {
          mode: policy.mode,
          // 视图按当前设置上限收敛，避免设置调低后仍显示旧的高并发值
          maxWorkers:
            policy.mode === 'parallel'
              ? Math.min(policy.maxWorkers, parallelMaxWorkersCap())
              : policy.maxWorkers,
          worktree: policy.worktree,
        },
      }
    },

    async setExecutionPolicy(repoRoot, command) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      // 结构校验先行：上限/派生与 domain 单一出处（resolveExecutionPolicy）
      const next = resolveExecutionPolicy(
        { mode: command.mode, maxWorkers: command.maxWorkers },
        parallelMaxWorkersCap(),
      )
      const current = project.domain.state.executionPolicy
      const changed =
        current.mode !== next.mode ||
        current.maxWorkers !== next.maxWorkers ||
        current.worktree !== next.worktree
      if (changed) {
        // 运行中不热切换：有 Worker 占槽时拒绝策略变更
        if (project.scheduler.hasActiveWorkers()) {
          throw superAgentError('policyChangeBlocked', {
            repoRoot,
            mode: next.mode,
            maxWorkers: next.maxWorkers,
          })
        }
        if (next.mode === 'parallel') {
          // 并行开启需 UI 二次确认显式携带
          if (command.confirmed !== true) {
            throw superAgentError('policyConfirmRequired', { repoRoot })
          }
          // 并行要求 per-ticket worktree：不是 git 仓库时拒绝开启
          const workspace = await probe.probe(repoRoot)
          if (!workspace.head) {
            throw superAgentError('worktreeUnavailable', { repoRoot })
          }
        }
        // 落持久领域事实（幂等；相同策略不推进 seq），再即时生效（pump + 队列广播）
        project.domain.setExecutionPolicy({ mode: command.mode, maxWorkers: command.maxWorkers })
        project.scheduler.applyPolicy()
      }
      return {
        repoRoot,
        policy: {
          mode: next.mode,
          maxWorkers: next.maxWorkers,
          worktree: next.worktree,
        },
      }
    },

    async checkpoint(repoRoot) {
      const project = projectOf(repoRoot)
      const cp = project.checkpoints.latest(repoRoot)
      const workspace = await probe.probe(repoRoot)
      // 回退候选 = 当前脏文件中「检查点时还干净」的部分（检查点前已脏的是用户自己的
      // 改动）；工作区不可用（非 git 仓库）时无可靠脏清单
      const changedFiles = workspace.head
        ? workspace.statusText
            .split('\n')
            .map((line) => parsePorcelainEntry(line))
            .filter(
              (entry): entry is string =>
                entry !== null &&
                !checkpointDirtyOf(cp).has(entry.replace(/\\/g, '/')),
            )
        : []
      return {
        repoRoot,
        checkpoint: cp ? { savedAt: cp.savedAt, head: cp.head, entries: cp.entries } : null,
        changedFiles,
      }
    },

    async checkpointRollback(repoRoot, command) {
      const project = projectOf(repoRoot)
      assertCommandsAllowed(project, repoRoot)
      if (
        !Array.isArray(command.files) ||
        command.files.some((file) => typeof file !== 'string')
      ) {
        throw superAgentError('checkpointInvalidFile', { repoRoot })
      }
      const result = await project.checkpoints.rollbackFiles(repoRoot, command.files)
      // 回退是工作区变化：投影与队列刷新（快照内含 dirty 标志）
      project.projector.sync()
      project.scheduler.applyPolicy()
      return result
    },
  }
}
