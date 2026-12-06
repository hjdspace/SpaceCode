/**
 * Workflow 执行器（PA-22 #151）。
 *
 * 职责：
 * - 顺序推进步骤：一步完成后再启动下一步
 * - 上一步产出以「摘要 + 只读引用」传给下一步，不直接拼接全文
 * - 审批步骤无限等待，停在原地并通知人
 * - Run 使用启动时的定义快照；运行中编辑定义不影响在跑的 Run
 * - 支持停止与重试
 *
 * 接缝设计：
 * - `runStep` hook 是执行 teammate 步骤的注入点（生产由引擎桥接实现，测试注入假）
 * - 执行器只读写 workflow_runs / workflow_run_steps 表，不直接接触 Ticket/Assignment
 *   （Ticket/Assignment 映射由上层 service 在 start 时建立关联）
 *
 * 不做：
 * - 运行 UI（PA-23）
 * - 定时/事件触发（PA-24/25）
 * - 新建第二套调度器
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import {
  type WorkflowRunStepSummary,
  type WorkflowRunSummary,
} from '@/shared/channels/team'
import { teamError } from './errors'
import {
  getWorkflowRunRow,
  updateWorkflowRunStateRow,
  updateWorkflowRunStepRow,
} from './workflowRuns'

// ── 类型 ──────────────────────────────────────────────────────────────────

/** teammate 步骤的执行结果。 */
export interface StepRunResult {
  status: 'completed' | 'failed'
  /** 产出摘要（传给下一步）。 */
  outputSummary?: string
  /** 产出引用（路径或 URI，供后续步骤按需读取）。 */
  outputRef?: string
  /** 失败原因。 */
  failReason?: string
}

/** 执行器 hooks：注入点。 */
export interface WorkflowExecutorHooks {
  /**
   * 执行一个 teammate 步骤。
   * 返回完成（含摘要与引用）或失败（含原因）。
   * 生产由引擎桥接实现；测试注入假。
   */
  runStep(params: {
    runId: string
    stepPosition: number
    teammateId: string
    instruction: string
    /** 上一步的产出摘要（null = 第一步或上一步是审批）。 */
    previousSummary: string | null
    /** 上一步的产出引用（null = 第一步或上一步是审批）。 */
    previousRef: string | null
  }): Promise<StepRunResult>
}

export interface WorkflowExecutorOptions {
  db: DatabaseType
  now?: () => Date
  hooks: WorkflowExecutorHooks
}

// ── 执行器 ──────────────────────────────────────────────────────────────────

export interface WorkflowExecutor {
  /**
   * 启动一次 Run：从 currentStep 开始顺序推进。
   * 遇到 approval 步骤时暂停（state → awaiting_approval）。
   * 遇到 teammate 步骤失败时停止（state → failed）。
   * 全部完成后 state → completed。
   */
  start(runId: string): Promise<void>
  /**
   * 回答审批步骤。
   * approved → 继续推进后续步骤。
   * rejected → 停止（state → stopped），剩余步骤标记 skipped。
   */
  approve(runId: string, response: 'approved' | 'rejected', note?: string): Promise<void>
  /**
   * 停止 Run：标记为 stopped，当前步骤标记为 skipped。
   * 正在运行的 teammate 步骤由 hooks 的 runStep promise 自然终止。
   */
  stop(runId: string, reason?: string): Promise<void>
  /**
   * 重试 Run：从第一个非 completed 步骤重新开始。
   * 只对 failed / stopped 状态的 Run 有效。
   */
  retry(runId: string): Promise<void>
}

export function createWorkflowExecutor(options: WorkflowExecutorOptions): WorkflowExecutor {
  const { db, hooks } = options
  const now = options.now ?? (() => new Date())
  const at = () => now().toISOString()

  /**
   * 找到第一个未完成的步骤（pending / failed / skipped / awaiting_approval / rejected）。
   * 全部 completed/approved 时返回 null。
   */
  function findFirstIncompleteStep(run: WorkflowRunSummary): WorkflowRunStepSummary | null {
    return run.steps.find((step) => {
      return step.state !== 'completed' && step.state !== 'approved'
    }) ?? null
  }

  /**
   * 找到上一个有产出的步骤（completed teammate 步骤），
   * 用于给当前步骤传递摘要与引用。
   */
  function findPreviousOutput(
    run: WorkflowRunSummary,
    currentPosition: number,
  ): { summary: string | null; ref: string | null } {
    for (let i = currentPosition - 1; i >= 0; i--) {
      const step = run.steps[i]
      if (step.state === 'completed' && step.outputSummary !== null) {
        return { summary: step.outputSummary, ref: step.outputRef }
      }
      // approved 步骤没有产出摘要，跳过
    }
    return { summary: null, ref: null }
  }

  /**
   * 推进 Run：从指定步骤位置开始执行。
   * 遇到 approval → 暂停返回。
   * 遇到 teammate → 调用 hooks.runStep，根据结果更新步骤。
   * 全部完成 → 标记 Run completed。
   */
  async function advance(runId: string): Promise<void> {
    let run = getWorkflowRunRow(db, runId)
    if (!run) throw teamError('workflowRunNotFound', { runId })

    // Run 已停止或已完成时不再推进
    if (run.state === 'stopped' || run.state === 'completed') return

    const incompleteStep = findFirstIncompleteStep(run)
    if (!incompleteStep) {
      // 所有步骤已完成
      updateWorkflowRunStateRow(db, {
        runId,
        state: 'completed',
        endedAt: at(),
        at: at(),
      })
      return
    }

    const position = incompleteStep.position

    // approval 步骤：暂停等待
    if (incompleteStep.kind === 'approval') {
      // 把步骤标记为 awaiting_approval
      updateWorkflowRunStepRow(db, {
        stepId: incompleteStep.id,
        state: 'awaiting_approval',
        startedAt: at(),
        at: at(),
      })
      // Run 标记为 awaiting_approval
      updateWorkflowRunStateRow(db, {
        runId,
        state: 'awaiting_approval',
        currentStep: position,
        at: at(),
      })
      return
    }

    // teammate 步骤：执行
    // 先标记步骤和 Run 为 running
    updateWorkflowRunStepRow(db, {
      stepId: incompleteStep.id,
      state: 'running',
      startedAt: at(),
      at: at(),
    })
    updateWorkflowRunStateRow(db, {
      runId,
      state: 'running',
      currentStep: position,
      at: at(),
    })

    // 找上一步的产出摘要与引用
    const prev = findPreviousOutput(run, position)

    let result: StepRunResult
    try {
      result = await hooks.runStep({
        runId,
        stepPosition: position,
        teammateId: incompleteStep.teammateId!,
        instruction: incompleteStep.instruction,
        previousSummary: prev.summary,
        previousRef: prev.ref,
      })
    } catch (err) {
      result = {
        status: 'failed',
        failReason: err instanceof Error ? err.message : String(err),
      }
    }

    // 重新读取 run 以检查是否被 stop
    run = getWorkflowRunRow(db, runId)
    if (!run) return
    if (run.state === 'stopped') return

    if (result.status === 'completed') {
      updateWorkflowRunStepRow(db, {
        stepId: incompleteStep.id,
        state: 'completed',
        outputSummary: result.outputSummary ?? null,
        outputRef: result.outputRef ?? null,
        endedAt: at(),
        at: at(),
      })
      // 继续推进下一步
      await advance(runId)
    } else {
      updateWorkflowRunStepRow(db, {
        stepId: incompleteStep.id,
        state: 'failed',
        failReason: result.failReason ?? 'unknown',
        endedAt: at(),
        at: at(),
      })
      updateWorkflowRunStateRow(db, {
        runId,
        state: 'failed',
        endedAt: at(),
        failReason: result.failReason ?? 'unknown',
        at: at(),
      })
    }
  }

  return {
    async start(runId: string): Promise<void> {
      const run = getWorkflowRunRow(db, runId)
      if (!run) throw teamError('workflowRunNotFound', { runId })
      if (run.state === 'running' || run.state === 'awaiting_approval') {
        throw teamError('workflowRunning', { runId })
      }
      // 标记 Run 为 running
      updateWorkflowRunStateRow(db, {
        runId,
        state: 'running',
        at: at(),
      })
      await advance(runId)
    },

    async approve(runId: string, response: 'approved' | 'rejected', note?: string): Promise<void> {
      const run = getWorkflowRunRow(db, runId)
      if (!run) throw teamError('workflowRunNotFound', { runId })
      if (run.state !== 'awaiting_approval') {
        throw teamError('invalidWorkflowRunState', { runId, state: run.state })
      }

      // 找到当前 awaiting_approval 的步骤
      const approvalStep = run.steps.find((s) => s.state === 'awaiting_approval')
      if (!approvalStep) {
        throw teamError('invalidWorkflowRunState', { runId, state: run.state })
      }

      if (response === 'approved') {
        updateWorkflowRunStepRow(db, {
          stepId: approvalStep.id,
          state: 'approved',
          approvalResponse: note ?? null,
          endedAt: at(),
          at: at(),
        })
        // 继续推进
        await advance(runId)
      } else {
        updateWorkflowRunStepRow(db, {
          stepId: approvalStep.id,
          state: 'rejected',
          approvalResponse: note ?? null,
          endedAt: at(),
          at: at(),
        })
        // 标记剩余步骤为 skipped
        for (const step of run.steps) {
          if (step.position > approvalStep.position && step.state === 'pending') {
            updateWorkflowRunStepRow(db, {
              stepId: step.id,
              state: 'skipped',
              at: at(),
            })
          }
        }
        updateWorkflowRunStateRow(db, {
          runId,
          state: 'stopped',
          endedAt: at(),
          failReason: 'approval rejected',
          at: at(),
        })
      }
    },

    async stop(runId: string, reason?: string): Promise<void> {
      const run = getWorkflowRunRow(db, runId)
      if (!run) throw teamError('workflowRunNotFound', { runId })
      if (run.state === 'completed' || run.state === 'stopped' || run.state === 'failed') {
        throw teamError('runNotStoppable', { runId })
      }

      // 标记当前运行中的步骤为 skipped
      for (const step of run.steps) {
        if (step.state === 'running' || step.state === 'awaiting_approval') {
          updateWorkflowRunStepRow(db, {
            stepId: step.id,
            state: 'skipped',
            endedAt: at(),
            failReason: 'run stopped',
            at: at(),
          })
        }
      }

      updateWorkflowRunStateRow(db, {
        runId,
        state: 'stopped',
        endedAt: at(),
        failReason: reason ?? 'stopped by user',
        at: at(),
      })
    },

    async retry(runId: string): Promise<void> {
      const run = getWorkflowRunRow(db, runId)
      if (!run) throw teamError('workflowRunNotFound', { runId })
      if (run.state !== 'failed' && run.state !== 'stopped') {
        throw teamError('workflowRunNotRetryable', { runId })
      }

      // 重置第一个非 completed/approved 步骤为 pending
      const firstIncomplete = findFirstIncompleteStep(run)
      if (!firstIncomplete) {
        // 已经全部完成，不能重试
        throw teamError('workflowRunNotRetryable', { runId })
      }

      // 重置该步骤及其之后所有步骤为 pending
      for (const step of run.steps) {
        if (step.position >= firstIncomplete.position) {
          updateWorkflowRunStepRow(db, {
            stepId: step.id,
            state: 'pending',
            outputSummary: null,
            outputRef: null,
            assignmentId: null,
            approvalResponse: null,
            startedAt: null,
            endedAt: null,
            failReason: null,
            at: at(),
          })
        }
      }

      // 重置 Run 状态
      updateWorkflowRunStateRow(db, {
        runId,
        state: 'running',
        currentStep: firstIncomplete.position,
        endedAt: null,
        failReason: null,
        at: at(),
      })

      await advance(runId)
    },
  }
}
