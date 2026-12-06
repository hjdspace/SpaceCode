/**
 * Workflow Run store（PA-23 #152）：Renderer 侧工作流运行状态管理。
 *
 * 通过 IPC 调用 team 域命令：
 * - 异步命令（start/stop/retry/approve）走 `commandAsync`
 * - 同步命令（list/detail）走 `command`
 *
 * 非桌面桥接返回 unavailable 信封，store 把 error 写入 lastError 供视图本地化提示。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '@/services/electronAPI'
import type {
  TeamErrorPayload,
  WorkflowRunSummary,
} from '@/shared/channels/team'

export const useWorkflowRunStore = defineStore('workflowRun', () => {
  /** 当前查看的运行详情。 */
  const currentRun = ref<WorkflowRunSummary | null>(null)
  /** 运行历史列表。 */
  const runs = ref<WorkflowRunSummary[]>([])
  /** 当前选中的运行 ID（用于历史列表高亮）。 */
  const selectedRunId = ref<string | null>(null)
  /** 最近一次操作的错误载荷；null = 无错误。 */
  const lastError = ref<TeamErrorPayload | null>(null)
  /** 是否正在执行异步操作。 */
  const loading = ref(false)

  /** 启动工作流运行。 */
  async function startRun(workflowId: string): Promise<boolean> {
    if (!workflowId) return false
    loading.value = true
    lastError.value = null
    try {
      const result = await api.team.commandAsync({
        type: 'team.workflow.run',
        workflowId,
      })
      if (result.ok) {
        currentRun.value = result.value as WorkflowRunSummary
        return true
      }
      lastError.value = result.error
      return false
    } catch (err) {
      console.warn('[workflowRun] startRun failed:', err)
      lastError.value = {
        code: 'unknown',
        category: 'unknown',
        i18nKey: 'team.errors.unknown',
        params: {},
        known: false,
      }
      return false
    } finally {
      loading.value = false
    }
  }

  /** 停止工作流运行。 */
  async function stopRun(runId: string): Promise<boolean> {
    loading.value = true
    lastError.value = null
    try {
      const result = await api.team.commandAsync({
        type: 'team.workflow.run.stop',
        runId,
      })
      if (result.ok) {
        currentRun.value = result.value as WorkflowRunSummary
        return true
      }
      lastError.value = result.error
      return false
    } catch (err) {
      console.warn('[workflowRun] stopRun failed:', err)
      lastError.value = {
        code: 'unknown',
        category: 'unknown',
        i18nKey: 'team.errors.unknown',
        params: {},
        known: false,
      }
      return false
    } finally {
      loading.value = false
    }
  }

  /** 重试工作流运行。 */
  async function retryRun(runId: string): Promise<boolean> {
    loading.value = true
    lastError.value = null
    try {
      const result = await api.team.commandAsync({
        type: 'team.workflow.run.retry',
        runId,
      })
      if (result.ok) {
        currentRun.value = result.value as WorkflowRunSummary
        return true
      }
      lastError.value = result.error
      return false
    } catch (err) {
      console.warn('[workflowRun] retryRun failed:', err)
      lastError.value = {
        code: 'unknown',
        category: 'unknown',
        i18nKey: 'team.errors.unknown',
        params: {},
        known: false,
      }
      return false
    } finally {
      loading.value = false
    }
  }

  /** 回答审批步骤。 */
  async function approveRun(
    runId: string,
    response: 'approved' | 'rejected',
    note?: string,
  ): Promise<boolean> {
    loading.value = true
    lastError.value = null
    try {
      const result = await api.team.commandAsync({
        type: 'team.workflow.run.approve',
        runId,
        response,
        note,
      })
      if (result.ok) {
        currentRun.value = result.value as WorkflowRunSummary
        return true
      }
      lastError.value = result.error
      return false
    } catch (err) {
      console.warn('[workflowRun] approveRun failed:', err)
      lastError.value = {
        code: 'unknown',
        category: 'unknown',
        i18nKey: 'team.errors.unknown',
        params: {},
        known: false,
      }
      return false
    } finally {
      loading.value = false
    }
  }

  /** 加载运行历史列表。 */
  async function loadHistory(workflowId?: string): Promise<void> {
    try {
      const result = await api.team.command({
        type: 'team.workflow.run.list',
        workflowId,
      })
      if (result.ok) {
        runs.value = result.value as WorkflowRunSummary[]
      }
    } catch (err) {
      console.warn('[workflowRun] loadHistory failed:', err)
    }
  }

  /** 加载单个运行详情。 */
  async function loadDetail(runId: string): Promise<void> {
    try {
      const result = await api.team.command({
        type: 'team.workflow.run.detail',
        runId,
      })
      if (result.ok) {
        currentRun.value = result.value as WorkflowRunSummary
        selectedRunId.value = runId
      }
    } catch (err) {
      console.warn('[workflowRun] loadDetail failed:', err)
    }
  }

  /** 清除错误状态。 */
  function clearError(): void {
    lastError.value = null
  }

  /** 选中某个运行（用于历史列表高亮）。 */
  function selectRun(runId: string | null): void {
    selectedRunId.value = runId
  }

  return {
    currentRun,
    runs,
    selectedRunId,
    lastError,
    loading,
    startRun,
    stopRun,
    retryRun,
    approveRun,
    loadHistory,
    loadDetail,
    clearError,
    selectRun,
  }
})
