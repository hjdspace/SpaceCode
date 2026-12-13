/**
 * Workflow Run store（PA-23 #152, PA-24 #153, PA-25 #154）：Renderer 侧工作流运行、定时配置与事件触发管理。
 *
 * 通过 IPC 调用 team 域命令：
 * - 异步命令（start/stop/retry/approve）走 `commandAsync`
 * - 同步命令（list/detail/schedule CRUD/trigger CRUD）走 `command`
 *
 * 非桌面桥接返回 unavailable 信封，store 把 error 写入 lastError 供视图本地化提示。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '@/services/electronAPI'
import type {
  TeamErrorPayload,
  WorkflowRunSummary,
  WorkflowScheduleSummary,
  WorkflowMissedPolicy,
  WorkflowTriggerSummary,
  WorkflowTriggerSource,
  WorkflowWebhookSecretResult,
  WorkflowWebhookSummary,
} from '@/shared/channels/team'

function unknownError(): TeamErrorPayload {
  return {
    code: 'unknown',
    category: 'unknown',
    i18nKey: 'team.errors.unknown',
    params: {},
    known: false,
  }
}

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
  async function startRun(workflowId: string, payload?: string): Promise<boolean> {
    if (!workflowId) return false
    loading.value = true
    lastError.value = null
    try {
      const result = await api.team.commandAsync({
        type: 'team.workflow.run',
        workflowId,
        ...(payload ? { payload } : {}),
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

  // ── Schedule（PA-24 #153） ──────────────────────────────────────────────

  /** 当前工作流的定时配置（null = 未配置或未加载）。 */
  const schedule = ref<WorkflowScheduleSummary | null>(null)
  /** schedule 操作的错误载荷。 */
  const scheduleError = ref<TeamErrorPayload | null>(null)
  /** schedule 操作进行中。 */
  const scheduleLoading = ref(false)

  /** 读取工作流定时配置；不存在时 schedule 置 null（不报错）。 */
  async function loadSchedule(workflowId: string): Promise<void> {
    if (!workflowId) return
    scheduleError.value = null
    try {
      const result = await api.team.command({
        type: 'team.workflow.schedule.detail',
        workflowId,
      })
      if (result.ok) {
        schedule.value = result.value as WorkflowScheduleSummary
      } else {
        // workflowScheduleNotFound → 未配置定时，schedule 置 null
        if (result.error.code === 'workflowScheduleNotFound') {
          schedule.value = null
        } else {
          scheduleError.value = result.error
        }
      }
    } catch (err) {
      console.warn('[workflowRun] loadSchedule failed:', err)
    }
  }

  /** 设置（创建或更新）工作流定时配置。 */
  async function setSchedule(
    workflowId: string,
    cron: string,
    timezone?: string,
    missedPolicy?: WorkflowMissedPolicy,
  ): Promise<boolean> {
    if (!workflowId) return false
    scheduleLoading.value = true
    scheduleError.value = null
    try {
      const result = await api.team.command({
        type: 'team.workflow.schedule.set',
        workflowId,
        cron,
        timezone,
        missedPolicy,
      })
      if (result.ok) {
        schedule.value = result.value as WorkflowScheduleSummary
        return true
      }
      scheduleError.value = result.error
      return false
    } catch (err) {
      console.warn('[workflowRun] setSchedule failed:', err)
      scheduleError.value = {
        code: 'unknown',
        category: 'unknown',
        i18nKey: 'team.errors.unknown',
        params: {},
        known: false,
      }
      return false
    } finally {
      scheduleLoading.value = false
    }
  }

  /** 删除工作流定时配置。 */
  async function removeSchedule(workflowId: string): Promise<boolean> {
    if (!workflowId) return false
    scheduleLoading.value = true
    scheduleError.value = null
    try {
      const result = await api.team.command({
        type: 'team.workflow.schedule.remove',
        workflowId,
      })
      if (result.ok) {
        schedule.value = null
        return true
      }
      scheduleError.value = result.error
      return false
    } catch (err) {
      console.warn('[workflowRun] removeSchedule failed:', err)
      scheduleError.value = {
        code: 'unknown',
        category: 'unknown',
        i18nKey: 'team.errors.unknown',
        params: {},
        known: false,
      }
      return false
    } finally {
      scheduleLoading.value = false
    }
  }

  /** 启停工作流定时配置。 */
  async function setScheduleEnabled(
    workflowId: string,
    enabled: boolean,
  ): Promise<boolean> {
    if (!workflowId) return false
    scheduleLoading.value = true
    scheduleError.value = null
    try {
      const result = await api.team.command({
        type: 'team.workflow.schedule.setState',
        workflowId,
        enabled,
      })
      if (result.ok) {
        schedule.value = result.value as WorkflowScheduleSummary
        return true
      }
      scheduleError.value = result.error
      return false
    } catch (err) {
      console.warn('[workflowRun] setScheduleEnabled failed:', err)
      scheduleError.value = {
        code: 'unknown',
        category: 'unknown',
        i18nKey: 'team.errors.unknown',
        params: {},
        known: false,
      }
      return false
    } finally {
      scheduleLoading.value = false
    }
  }

  /** 清除 schedule 错误状态。 */
  function clearScheduleError(): void {
    scheduleError.value = null
  }

  // ── Trigger（PA-25 #154） ──────────────────────────────────────────────

  /** 当前工作流的事件触发规则列表（空数组 = 未配置或未加载）。 */
  const triggers = ref<WorkflowTriggerSummary[]>([])
  /** trigger 操作的错误载荷。 */
  const triggerError = ref<TeamErrorPayload | null>(null)
  /** trigger 操作进行中。 */
  const triggerLoading = ref(false)

  /** 加载工作流的所有事件触发规则。 */
  async function loadTriggers(workflowId: string): Promise<void> {
    if (!workflowId) return
    triggerError.value = null
    try {
      const result = await api.team.command({
        type: 'team.workflow.trigger.list',
        workflowId,
      })
      if (result.ok) {
        triggers.value = result.value as WorkflowTriggerSummary[]
      } else {
        triggerError.value = result.error
      }
    } catch (err) {
      console.warn('[workflowRun] loadTriggers failed:', err)
    }
  }

  /** 设置（创建或更新）工作流事件触发规则。 */
  async function setTrigger(
    workflowId: string,
    source: WorkflowTriggerSource,
    options?: {
      channelPattern?: string
      externalSource?: string
      pathPattern?: string
      maxDepth?: number
    },
  ): Promise<boolean> {
    if (!workflowId) return false
    triggerLoading.value = true
    triggerError.value = null
    try {
      const result = await api.team.command({
        type: 'team.workflow.trigger.set',
        workflowId,
        source,
        channelPattern: options?.channelPattern,
        externalSource: options?.externalSource,
        pathPattern: options?.pathPattern,
        maxDepth: options?.maxDepth,
      })
      if (result.ok) {
        const updated = result.value as WorkflowTriggerSummary
        // 替换或追加
        const idx = triggers.value.findIndex((t) => t.source === source)
        if (idx >= 0) {
          triggers.value[idx] = updated
        } else {
          triggers.value.push(updated)
        }
        return true
      }
      triggerError.value = result.error
      return false
    } catch (err) {
      console.warn('[workflowRun] setTrigger failed:', err)
      triggerError.value = {
        code: 'unknown',
        category: 'unknown',
        i18nKey: 'team.errors.unknown',
        params: {},
        known: false,
      }
      return false
    } finally {
      triggerLoading.value = false
    }
  }

  /** 删除工作流事件触发规则。 */
  async function removeTrigger(
    workflowId: string,
    source: WorkflowTriggerSource,
  ): Promise<boolean> {
    if (!workflowId) return false
    triggerLoading.value = true
    triggerError.value = null
    try {
      const result = await api.team.command({
        type: 'team.workflow.trigger.remove',
        workflowId,
        source,
      })
      if (result.ok) {
        triggers.value = triggers.value.filter((t) => t.source !== source)
        return true
      }
      triggerError.value = result.error
      return false
    } catch (err) {
      console.warn('[workflowRun] removeTrigger failed:', err)
      triggerError.value = {
        code: 'unknown',
        category: 'unknown',
        i18nKey: 'team.errors.unknown',
        params: {},
        known: false,
      }
      return false
    } finally {
      triggerLoading.value = false
    }
  }

  /** 启停工作流事件触发规则。 */
  async function setTriggerEnabled(
    workflowId: string,
    source: WorkflowTriggerSource,
    enabled: boolean,
  ): Promise<boolean> {
    if (!workflowId) return false
    triggerLoading.value = true
    triggerError.value = null
    try {
      const result = await api.team.command({
        type: 'team.workflow.trigger.setState',
        workflowId,
        source,
        enabled,
      })
      if (result.ok) {
        const updated = result.value as WorkflowTriggerSummary
        const idx = triggers.value.findIndex((t) => t.source === source)
        if (idx >= 0) {
          triggers.value[idx] = updated
        }
        return true
      }
      triggerError.value = result.error
      return false
    } catch (err) {
      console.warn('[workflowRun] setTriggerEnabled failed:', err)
      triggerError.value = {
        code: 'unknown',
        category: 'unknown',
        i18nKey: 'team.errors.unknown',
        params: {},
        known: false,
      }
      return false
    } finally {
      triggerLoading.value = false
    }
  }

  /** 清除 trigger 错误状态。 */
  function clearTriggerError(): void {
    triggerError.value = null
  }

  // ── Webhook（#169） ────────────────────────────────────────────────────

  /** 当前工作流的 webhook 路由（null = 未配置或未加载）。 */
  const webhook = ref<WorkflowWebhookSummary | null>(null)
  /** 一次性展示的 secret：只在创建 / 轮换后存在，关闭即清空。 */
  const webhookSecret = ref<string | null>(null)
  /** webhook 操作的错误载荷。 */
  const webhookError = ref<TeamErrorPayload | null>(null)
  /** webhook 操作进行中。 */
  const webhookLoading = ref(false)

  /** 读取 webhook 路由；未配置时置 null（不报错）。 */
  async function loadWebhook(workflowId: string): Promise<void> {
    if (!workflowId) return
    webhookError.value = null
    try {
      const result = await api.team.command({
        type: 'team.workflow.webhook.detail',
        workflowId,
      })
      if (result.ok) {
        webhook.value = result.value as WorkflowWebhookSummary
      } else if (result.error.code === 'workflowWebhookNotFound') {
        webhook.value = null
      } else {
        webhookError.value = result.error
      }
    } catch (err) {
      console.warn('[workflowRun] loadWebhook failed:', err)
    }
  }

  /** 创建 / 轮换共用一条链路：都只回一次 secret，成功后放进一次性展示槽。 */
  async function requestWebhookSecret(
    type: 'team.workflow.webhook.create' | 'team.workflow.webhook.rotate',
    workflowId: string,
  ): Promise<boolean> {
    if (!workflowId) return false
    webhookLoading.value = true
    webhookError.value = null
    try {
      const result = await api.team.command({ type, workflowId })
      if (result.ok) {
        const value = result.value as WorkflowWebhookSecretResult
        webhook.value = value.webhook
        webhookSecret.value = value.secret
        return true
      }
      webhookError.value = result.error
      return false
    } catch (err) {
      console.warn(`[workflowRun] ${type} failed:`, err)
      webhookError.value = unknownError()
      return false
    } finally {
      webhookLoading.value = false
    }
  }

  /** 生成路由；secret 只在这里拿到一次。 */
  async function createWebhook(workflowId: string): Promise<boolean> {
    return requestWebhookSecret('team.workflow.webhook.create', workflowId)
  }

  /** 轮换 secret：旧 secret 立即失效，新 secret 只展示一次。 */
  async function rotateWebhook(workflowId: string): Promise<boolean> {
    return requestWebhookSecret('team.workflow.webhook.rotate', workflowId)
  }

  /** 撤销路由：旧 URL 永久 404。 */
  async function removeWebhook(workflowId: string): Promise<boolean> {
    if (!workflowId) return false
    webhookLoading.value = true
    webhookError.value = null
    try {
      const result = await api.team.command({
        type: 'team.workflow.webhook.remove',
        workflowId,
      })
      if (result.ok) {
        webhook.value = null
        webhookSecret.value = null
        return true
      }
      webhookError.value = result.error
      return false
    } catch (err) {
      console.warn('[workflowRun] removeWebhook failed:', err)
      webhookError.value = unknownError()
      return false
    } finally {
      webhookLoading.value = false
    }
  }

  /** 关闭一次性 secret 展示。 */
  function clearWebhookSecret(): void {
    webhookSecret.value = null
  }

  /** 清除 webhook 错误状态。 */
  function clearWebhookError(): void {
    webhookError.value = null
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
    schedule,
    scheduleError,
    scheduleLoading,
    triggers,
    triggerError,
    triggerLoading,
    webhook,
    webhookSecret,
    webhookError,
    webhookLoading,
    startRun,
    stopRun,
    retryRun,
    approveRun,
    loadHistory,
    loadDetail,
    loadSchedule,
    setSchedule,
    removeSchedule,
    setScheduleEnabled,
    loadTriggers,
    setTrigger,
    removeTrigger,
    setTriggerEnabled,
    loadWebhook,
    createWebhook,
    rotateWebhook,
    removeWebhook,
    clearWebhookSecret,
    clearWebhookError,
    clearError,
    clearScheduleError,
    clearTriggerError,
    selectRun,
  }
})
