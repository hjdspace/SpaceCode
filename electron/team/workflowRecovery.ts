/**
 * Workflow Run 启动恢复（#163）。
 *
 * 进程崩溃/重启后，库里的 `running` 只是「上次进程最后写下的状态」，
 * 执行器早已不在。若不收口，这些僵尸 Run 会永久占住「同一工作流只允许
 * 一个 running」的重叠守卫，后续手动/定时/事件触发全部被静默跳过。
 *
 * 语义：
 * - `running` → `failed`（fail_reason 标明进程重启中断），其 running 步骤 → failed；
 * - `awaiting_approval` 不动：审批答案是纯数据库操作，重启后仍可原地回答，
 *   继续推进后续步骤（执行器无内存态）。
 */
import type { Database as DatabaseType } from 'better-sqlite3'

/** 中断原因：稳定文案，UI 直接展示，不作为 i18n key 翻译。 */
export const WORKFLOW_RUN_INTERRUPTED_REASON = 'interrupted by app restart'

export interface WorkflowRunRecoveryResult {
  /** 被收口的 Run id。 */
  interrupted: string[]
}

/**
 * 把上次进程遗留的 running Run 收口为 failed。
 * 幂等：没有 running 的 Run 时什么都不写。
 */
export function recoverRunningWorkflowRuns(
  db: DatabaseType,
  at: string,
): WorkflowRunRecoveryResult {
  const rows = db
    .prepare("SELECT id FROM workflow_runs WHERE state = 'running'")
    .all() as Array<{ id: string }>
  if (rows.length === 0) return { interrupted: [] }

  const markSteps = db.prepare(
    `UPDATE workflow_run_steps
        SET state = 'failed', fail_reason = ?, ended_at = ?, updated_at = ?
      WHERE run_id = ? AND state = 'running'`,
  )
  const markRun = db.prepare(
    `UPDATE workflow_runs
        SET state = 'failed', fail_reason = ?, ended_at = ?, updated_at = ?
      WHERE id = ? AND state = 'running'`,
  )

  for (const row of rows) {
    markSteps.run(WORKFLOW_RUN_INTERRUPTED_REASON, at, at, row.id)
    markRun.run(WORKFLOW_RUN_INTERRUPTED_REASON, at, at, row.id)
  }

  return { interrupted: rows.map((row) => row.id) }
}
