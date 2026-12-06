/**
 * Workflow 定时触发调度器（PA-24 #153）。
 *
 * 职责：
 * - 按分钟采样：检查所有 enabled 的 schedule，到点则触发 Run
 * - 重叠防护：该 workflow 已有 running/awaiting_approval 的 Run 时不叠加
 * - 错过策略：skip（跳过、记录 missed）/ run-once（补跑一次）
 * - Run 使用启动时的定义快照（与手动 start 一致）
 * - 记录 trigger=schedule
 *
 * 接缝设计：
 * - tick(now) 是唯一入口，测试注入假时钟
 * - service.executeAsync({ type: 'team.workflow.run' }) 复用已有执行器
 * - cron 解析复用 cronParser
 *
 * 不做：
 * - 事件触发（PA-25）
 * - 复杂日历规则
 * - 多时区团队
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import { cronMatches } from '../cron/cronParser'
import { listEnabledScheduleRows, updateScheduleFiredRow, type WorkflowScheduleRow } from './workflowSchedule'
import { listWorkflowRunRows } from './workflowRuns'
import { getWorkflowRow } from './workflows'
import { normalizeWorkflowSteps } from './workflows'
import { createWorkflowRunRow } from './workflowRuns'
import type { WorkflowRunState } from '@/shared/channels/team'

/** 运行中状态：这些状态的 Run 存在时，不叠加新 Run */
const RUNNING_STATES: WorkflowRunState[] = ['running', 'awaiting_approval']

export interface WorkflowSchedulerOptions {
  db: DatabaseType
  /** TeamService 实例，用于触发 Run */
  service: {
    executeAsync(command: unknown): Promise<unknown>
    execute(command: unknown): unknown
  }
  /** 时钟注入点（测试用假时钟） */
  now: () => Date
  /** Run ID 生成器（测试注入稳定 ID） */
  newRunId: () => string
}

export interface WorkflowScheduler {
  /**
   * 采样一次：检查所有 enabled schedule，到点的触发 Run。
   * @param now 当前时间（由调用方传入，便于假时钟测试）
   */
  tick(now: Date): Promise<void>
}

export function createWorkflowScheduler(options: WorkflowSchedulerOptions): WorkflowScheduler {
  const { db, service, now: getNow, newRunId } = options

  /**
   * 检查 workflow 是否有正在运行的 Run。
   */
  function hasRunningRun(teamId: string, workflowId: string): boolean {
    const runs = listWorkflowRunRows(db, teamId, workflowId)
    return runs.some((r) => RUNNING_STATES.includes(r.state))
  }

  /**
   * 计算从 lastFiredAt 到 now 之间错过了多少个 cron 周期。
   * 返回 missed count 与下一个应该触发的时刻。
   */
  function countMissed(
    cron: string,
    lastFiredAt: string | null,
    currentTick: Date,
  ): { count: number; nextDue: Date | null } {
    if (!lastFiredAt) return { count: 0, nextDue: null }

    const lastFired = new Date(lastFiredAt)
    // 从 lastFired 的下一分钟开始扫描
    const cursor = new Date(lastFired)
    cursor.setSeconds(0, 0)
    cursor.setMinutes(cursor.getMinutes() + 1)

    let count = 0
    const tickMs = currentTick.getTime()

    // 扫描 lastFired 下一分钟到 currentTick（含）之间的所有 cron 命中
    while (cursor.getTime() <= tickMs) {
      if (cronMatches(cron, cursor)) {
        count++
      }
      cursor.setMinutes(cursor.getMinutes() + 1)

      // 安全限制：不超过 1000 次循环
      if (count > 1000) break
    }

    // nextDue: 当前 tick 这一分钟是否到点
    const nextDue = cronMatches(cron, currentTick) ? currentTick : null
    return { count, nextDue }
  }

  /**
   * 触发一次 Workflow Run（复用 service 的执行路径）。
   * 与 startWorkflowRunCommand 一致：冻结定义快照 → 创建 Run → 执行器推进。
   * @param missedUpdate 可选的错过记录（missedCount / missedUntil）
   */
  async function triggerRun(
    schedule: WorkflowScheduleRow,
    triggerTime: Date,
    missedUpdate?: { missedCount: number; missedUntil: string },
  ): Promise<void> {
    const workflow = getWorkflowRow(db, schedule.workflow_id)
    if (!workflow) return // workflow 已删除
    if (workflow.state !== 'active') return // workflow 已暂停

    const teamId = workflow.teamId

    // 重叠防护
    if (hasRunningRun(teamId, schedule.workflow_id)) return

    // 冻结定义快照（与 service.startWorkflowRunCommand 一致）
    const snapshotJson = JSON.stringify({
      id: workflow.id,
      name: workflow.name,
      steps: workflow.steps.map((s) => ({
        position: s.position,
        kind: s.kind,
        teammateId: s.teammateId,
        modelOverride: s.modelOverride,
        providerOverride: s.providerOverride,
        instruction: s.instruction,
      })),
    })

    // 从快照恢复步骤
    const snapshot = JSON.parse(snapshotJson) as {
      steps: Array<{
        kind: 'teammate' | 'approval'
        teammateId: string | null
        modelOverride: string | null
        providerOverride: string | null
        instruction: string
      }>
    }
    const steps = normalizeWorkflowSteps(snapshot.steps)

    const runId = newRunId()
    const at = triggerTime.toISOString()

    // 创建 Run 记录
    createWorkflowRunRow(db, {
      id: runId,
      teamId,
      workflowId: schedule.workflow_id,
      snapshotJson,
      steps,
      at,
    })

    // 更新 schedule 的触发记录（在执行前更新，确保即使执行挂起也不会重复触发）
    updateScheduleFiredRow(db, {
      scheduleId: schedule.id,
      lastFiredAt: at,
      lastTrigger: 'schedule',
      ...(missedUpdate
        ? { missedCount: missedUpdate.missedCount, missedUntil: missedUpdate.missedUntil }
        : {}),
      at: getNow().toISOString(),
    })

    // 通过 service.executeAsync 触发执行器推进（不等待完成，避免长运行步骤阻塞调度循环）
    void service.executeAsync({
      type: 'team.workflow.run.scheduled',
      workflowId: schedule.workflow_id,
      runId,
      trigger: 'schedule',
    }).catch(() => {
      // 执行失败不阻断调度循环；Run 记录已落库，用户可在 UI 看到 failed 状态
    })
  }

  return {
    async tick(currentTick: Date): Promise<void> {
      const schedules = listEnabledScheduleRows(db)
      if (schedules.length === 0) return

      for (const schedule of schedules) {
        // 检查到点
        if (!cronMatches(schedule.cron, currentTick)) continue

        // 检查是否已在本分钟触发过（lastFiredAt 与 currentTick 同一分钟）
        if (schedule.last_fired_at) {
          const lastFired = new Date(schedule.last_fired_at)
          if (
            lastFired.getFullYear() === currentTick.getFullYear() &&
            lastFired.getMonth() === currentTick.getMonth() &&
            lastFired.getDate() === currentTick.getDate() &&
            lastFired.getHours() === currentTick.getHours() &&
            lastFired.getMinutes() === currentTick.getMinutes()
          ) {
            continue // 本分钟已触发
          }
        }

        // 计算错过次数
        const { count: missedCount } = countMissed(
          schedule.cron,
          schedule.last_fired_at,
          currentTick,
        )

        if (missedCount > 0) {
          // missedCount 包含当前到点的这一轮；missed = missedCount - 1（排除当前正在触发的）
          const actualMissed = missedCount - 1
          if (schedule.missed_policy === 'skip') {
            // skip 策略：不补跑之前的 missed，只触发当前到点的 Run；记录 missed count
            await triggerRun(schedule, currentTick, {
              missedCount: actualMissed,
              missedUntil: currentTick.toISOString(),
            })
            continue
          } else {
            // run-once 策略：补跑一次（即当前这一轮触发）；missed count 同样排除自身
            await triggerRun(schedule, currentTick, {
              missedCount: actualMissed,
              missedUntil: currentTick.toISOString(),
            })
            continue
          }
        }

        // 无错过：正常触发
        await triggerRun(schedule, currentTick)
      }
    },
  }
}
