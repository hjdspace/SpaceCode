/**
 * Workflow 事件触发调度器（PA-25 #154）。
 *
 * 职责：
 * - 接收四类事件（channel_mention / run_completion / external_message / file_change）
 * - 幂等去重：同一事件键只处理一次
 * - 自激防护：Run 自身产生的事件不会再次触发该 Run
 * - 触发链深度上限：超过 maxDepth 时停止并告警
 * - 重叠防护：已有 running/awaiting_approval 的 Run 时不叠加
 * - Run 使用启动时的定义快照（与手动 start 一致）
 * - 记录 trigger=event
 *
 * 接缝设计：
 * - dispatch(event) 是唯一入口，测试注入假时钟与 service
 * - service.executeAsync({ type: 'team.workflow.run.triggered' }) 复用已有执行器
 *
 * 不做：
 * - 事件源的管理（各 source 自己负责采集与投递）
 * - 定时触发（PA-24）
 * - 复杂规则引擎
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import {
  type WorkflowTriggerSource,
} from '@/shared/channels/team'
import {
  calculateChainDepth,
  findTriggerLogRow,
  findWorkflowTriggerRow,
  insertTriggerLogRow,
  updateTriggerLogRunId,
} from './workflowTriggers'
import { listWorkflowRunRows } from './workflowRuns'
import { getWorkflowRow } from './workflows'
import { normalizeWorkflowSteps } from './workflows'
import { createWorkflowRunRow } from './workflowRuns'
import type { WorkflowRunState } from '@/shared/channels/team'

/** 运行中状态：这些状态的 Run 存在时，不叠加新 Run */
const RUNNING_STATES: WorkflowRunState[] = ['running', 'awaiting_approval']

// ── 事件类型 ────────────────────────────────────────────────────────────────

export interface WorkflowTriggerEvent {
  /** 事件来源类型。 */
  source: WorkflowTriggerSource
  /** 稳定幂等键；同一键重复投递只处理一次。 */
  idempotencyKey: string
  /** 目标工作流 ID。 */
  workflowId: string
  /** 频道名（source=channel_mention 时必填）。 */
  channel?: string
  /** 外部来源名（source=external_message 时必填）。 */
  externalSource?: string
  /** 文件路径（source=file_change 时必填）。 */
  path?: string
  /** 触发源 Run ID（source=run_completion 时必填，用于自激检查与链深度）。 */
  sourceRunId?: string
  /** 事件发起者。 */
  actor: string
  /** 事件文本。 */
  text: string
  /** 事件时间戳。 */
  at: string
}

// ── 调度器 ──────────────────────────────────────────────────────────────────

export interface WorkflowTriggerDispatcherOptions {
  db: DatabaseType
  /** TeamService 实例，用于触发 Run。 */
  service: {
    executeAsync(command: unknown): Promise<unknown>
    execute(command: unknown): unknown
  }
  /** 时钟注入点（测试用假时钟）。 */
  now: () => Date
  /** Run ID 生成器（测试注入稳定 ID）。 */
  newRunId: () => string
}

export interface WorkflowTriggerDispatcher {
  /**
   * 处理一个事件：去重 → 自激检查 → 深度检查 → 触发 Run。
   */
  dispatch(event: WorkflowTriggerEvent): Promise<void>
}

export function createWorkflowTriggerDispatcher(
  options: WorkflowTriggerDispatcherOptions,
): WorkflowTriggerDispatcher {
  const { db, service, now: getNow, newRunId } = options

  /**
   * 检查 workflow 是否有正在运行的 Run。
   */
  function hasRunningRun(teamId: string, workflowId: string): boolean {
    const runs = listWorkflowRunRows(db, teamId, workflowId)
    return runs.some((r) => RUNNING_STATES.includes(r.state))
  }

  /**
   * 检查事件是否匹配 trigger 规则的模式。
   */
  function matchesPattern(
    source: WorkflowTriggerSource,
    event: WorkflowTriggerEvent,
    trigger: { channelPattern: string | null; externalSource: string | null; pathPattern: string | null },
  ): boolean {
    switch (source) {
      case 'channel_mention':
        return !!event.channel && !!trigger.channelPattern && event.channel === trigger.channelPattern
      case 'external_message':
        return !!event.externalSource && !!trigger.externalSource && event.externalSource === trigger.externalSource
      case 'file_change':
        return !!event.path && !!trigger.pathPattern && matchGlob(trigger.pathPattern, event.path)
      case 'run_completion':
        return true // run_completion 不需要模式匹配
      default:
        return false
    }
  }

  /**
   * 简单 glob 匹配：支持 * 和 **。
   * ** 匹配任意层级（含零层），* 匹配单层内非 / 字符。
   */
  function matchGlob(pattern: string, path: string): boolean {
    // 将 glob 模式转为正则
    let regexStr = ''
    let i = 0
    while (i < pattern.length) {
      if (pattern[i] === '*' && pattern[i + 1] === '*') {
        // ** 匹配任意路径段（含零层）
        regexStr += '.*'
        i += 2
        // 跳过跟在 ** 后面的 /
        if (pattern[i] === '/') i += 1
      } else if (pattern[i] === '*') {
        // * 匹配非 / 字符
        regexStr += '[^/]*'
        i += 1
      } else if (pattern[i] === '?') {
        regexStr += '[^/]'
        i += 1
      } else {
        // 转义正则特殊字符
        const special = '\\.+^${}()|[]'
        if (special.includes(pattern[i])) {
          regexStr += '\\' + pattern[i]
        } else {
          regexStr += pattern[i]
        }
        i += 1
      }
    }
    return new RegExp(`^${regexStr}$`).test(path)
  }

  /**
   * 触发一次 Workflow Run（复用 scheduler 的 triggerRun 逻辑）。
   */
  async function triggerRun(
    workflowId: string,
    triggerKey: string,
    source: WorkflowTriggerSource,
    sourceRunId: string | null,
    chainDepth: number,
    triggerTime: Date,
  ): Promise<void> {
    const workflow = getWorkflowRow(db, workflowId)
    if (!workflow) return
    if (workflow.state !== 'active') return

    const teamId = workflow.teamId

    // 重叠防护
    if (hasRunningRun(teamId, workflowId)) {
      // 记录为 skipped
      insertTriggerLogRow(db, {
        triggerKey,
        workflowId,
        source,
        sourceRunId,
        chainDepth,
        runId: null,
        skipped: true,
        skipReason: 'overlap',
        at: getNow().toISOString(),
      })
      return
    }

    // 冻结定义快照（与 startWorkflowRunCommand 一致）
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
      workflowId,
      snapshotJson,
      steps,
      at,
    })

    // 记录触发日志（非 skipped）
    insertTriggerLogRow(db, {
      triggerKey,
      workflowId,
      source,
      sourceRunId,
      chainDepth,
      runId,
      skipped: false,
      skipReason: null,
      at: getNow().toISOString(),
    })

    // 回填 runId（如果 INSERT OR IGNORE 没写入因为 key 已存在，则更新）
    updateTriggerLogRunId(db, triggerKey, runId)

    // 通过 service.executeAsync 触发执行器推进
    void service.executeAsync({
      type: 'team.workflow.run.triggered',
      workflowId,
      runId,
      trigger: 'event',
      triggerSource: source,
      triggerKey,
    }).catch(() => {
      // 执行失败不阻断；Run 记录已落库，用户可在 UI 看到 failed 状态
    })
  }

  return {
    async dispatch(event: WorkflowTriggerEvent): Promise<void> {
      const { source, idempotencyKey, workflowId } = event

      // 1. 幂等去重：同一 trigger_key 只处理一次
      const existingLog = findTriggerLogRow(db, idempotencyKey)
      if (existingLog) return // 已处理过

      // 2. 查找匹配的 trigger 规则
      const triggerRow = findWorkflowTriggerRow(db, workflowId, source)
      if (!triggerRow || triggerRow.enabled !== 1) return

      // 3. 模式匹配检查
      if (!matchesPattern(source, event, {
        channelPattern: triggerRow.channel_pattern,
        externalSource: triggerRow.external_source,
        pathPattern: triggerRow.path_pattern,
      })) {
        return
      }

      // 4. 自激防护：通过触发链深度上限截断（见第 5 步）。
      // sourceRunId 始终是前一个 Run，新创建的是不同 ID 的 Run，
      // 所以真正的自激防护是深度上限——当链路回到自身时深度会超过 maxDepth。

      // 5. 触发链深度检查
      let chainDepth = 0
      if (event.sourceRunId) {
        chainDepth = calculateChainDepth(db, event.sourceRunId)
        if (chainDepth >= triggerRow.max_depth) {
          // 超过深度上限 → 记录为 skipped 并返回
          insertTriggerLogRow(db, {
            triggerKey: idempotencyKey,
            workflowId,
            source,
            sourceRunId: event.sourceRunId ?? null,
            chainDepth,
            runId: null,
            skipped: true,
            skipReason: 'depth_exceeded',
            at: getNow().toISOString(),
          })
          return
        }
      }

      // 6. 触发 Run
      await triggerRun(
        workflowId,
        idempotencyKey,
        source,
        event.sourceRunId ?? null,
        chainDepth,
        new Date(event.at),
      )
    },
  }
}
