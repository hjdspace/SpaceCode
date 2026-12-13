<template>
  <div class="workflow-run-view" data-testid="workflow-run-view">
    <!-- 空状态 -->
    <div v-if="!store.currentRun" class="run-empty">
      <p>{{ t('team.workflowRunEmpty') }}</p>
    </div>

    <!-- 运行详情 -->
    <template v-else>
      <!-- 运行头部 -->
      <div class="run-header">
        <div class="run-header-info">
          <h3 class="run-title" dir="auto">{{ workflowName }}</h3>
          <span class="run-status-badge" :class="`badge-${store.currentRun.state}`">
            {{ runStatusLabel }}
          </span>
        </div>
        <div class="run-header-actions">
          <!-- 停止按钮 -->
          <button
            v-if="canStop"
            class="run-action-btn stop"
            :disabled="store.loading"
            data-testid="run-stop"
            @click="handleStop"
          >
            <Square :size="12" aria-hidden="true" />
            <span>{{ t('team.workflowRunStop') }}</span>
          </button>
          <!-- 重试按钮 -->
          <button
            v-if="canRetry"
            class="run-action-btn retry"
            :disabled="store.loading"
            data-testid="run-retry"
            @click="handleRetry"
          >
            <RotateCcw :size="12" aria-hidden="true" />
            <span>{{ t('team.workflowRunRetry') }}</span>
          </button>
        </div>
      </div>

      <!-- 运行元信息 -->
      <div class="run-meta">
        <span v-if="store.currentRun.startedAt" class="run-meta-item">
          <Clock :size="11" aria-hidden="true" />
          <span>{{ t('team.workflowRunStartedAt') }}: {{ formatTime(store.currentRun.startedAt) }}</span>
        </span>
        <span v-if="store.currentRun.endedAt" class="run-meta-item">
          <span>{{ t('team.workflowRunEndedAt') }}: {{ formatTime(store.currentRun.endedAt) }}</span>
        </span>
        <span v-if="totalDuration" class="run-meta-item">
          <span>{{ t('team.workflowRunDuration') }}: {{ totalDuration }}</span>
        </span>
        <!-- #169：非手动触发要能看出触发来源；webhook 显示投递 ID -->
        <span
          v-if="store.currentRun.trigger !== 'manual'"
          class="run-meta-item run-trigger"
          data-testid="run-trigger"
        >
          <component :is="runTriggerIcon(store.currentRun.trigger)" :size="11" aria-hidden="true" />
          <span>{{ triggerLabel(store.currentRun.trigger) }}</span>
          <code
            v-if="store.currentRun.trigger === 'webhook' && store.currentRun.triggerRef"
            class="run-trigger-ref"
          >{{ store.currentRun.triggerRef }}</code>
        </span>
        <span v-if="store.currentRun.failReason" class="run-meta-item run-fail-reason">
          <AlertCircle :size="11" aria-hidden="true" />
          <span>{{ store.currentRun.failReason }}</span>
        </span>
      </div>

      <!-- 错误提示 -->
      <div v-if="store.lastError" class="run-error" data-testid="run-error">
        <AlertCircle :size="14" aria-hidden="true" />
        <span>{{ t(store.lastError.i18nKey) }}</span>
        <button class="run-error-dismiss" @click="store.clearError()">
          <X :size="12" aria-hidden="true" />
        </button>
      </div>

      <!-- 进度条 -->
      <div class="run-progress" data-testid="run-progress">
        <div class="run-progress-bar">
          <div class="run-progress-fill" :style="{ width: progressPercent + '%' }" />
        </div>
        <span class="run-progress-text">
          {{ completedSteps }} / {{ progressTotal }}
        </span>
      </div>

      <div v-if="graphNodes.length" class="run-graph-nodes" data-testid="run-graph-nodes">
        <div v-for="node in graphNodes" :key="node.nodeId" class="run-graph-node">
          <div class="run-graph-node-heading">
            <span class="run-graph-node-kind">{{ node.kind }}</span>
            <span class="run-graph-node-title">{{ node.title }}</span>
            <span class="run-graph-node-state" :class="`badge-${node.state}`">{{ node.state }}</span>
          </div>
          <p v-if="node.outputSummary" class="run-graph-node-output">{{ node.outputSummary }}</p>
          <p v-if="node.failReason" class="run-graph-node-error">{{ node.failReason }}</p>
          <div v-if="node.state === 'awaiting_approval'" class="run-graph-node-approval">
            <span>{{ node.question }}</span>
            <button :disabled="store.loading" @click="handleApprove('approved')">{{ t('team.workflowRunApprove') }}</button>
            <button :disabled="store.loading" @click="handleApprove('rejected')">{{ t('team.workflowRunReject') }}</button>
          </div>
        </div>
      </div>

      <!-- 步骤列表 -->
      <div v-if="!graphNodes.length" class="run-step-list" data-testid="run-step-list">
        <WorkflowRunStepItem
          v-for="step in store.currentRun.steps"
          :key="step.id"
          :step="step"
          :loading="store.loading"
          @approve="handleApprove"
        />
      </div>
    </template>

    <!-- 历史列表 -->
    <div v-if="store.runs.length > 0" class="run-history" data-testid="run-history">
      <h4 class="run-history-title">{{ t('team.workflowRunHistory') }}</h4>
      <div class="run-history-list">
        <button
          v-for="run in store.runs"
          :key="run.id"
          class="run-history-item"
          :class="{ active: run.id === store.selectedRunId }"
          data-testid="run-history-item"
          @click="handleSelectHistory(run.id)"
        >
          <span class="run-history-status" :class="`badge-${run.state}`">
            <component :is="runStateIcon(run.state)" :size="11" aria-hidden="true" />
          </span>
          <span class="run-history-time">{{ formatTime(run.startedAt) }}</span>
          <span class="run-history-state">{{ runStateLabel(run.state) }}</span>
          <span
            v-if="run.trigger !== 'manual'"
            class="run-history-trigger"
            data-testid="run-history-trigger"
          >{{ triggerLabel(run.trigger) }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 工作流运行视图（PA-23 #152）。
 *
 * 展示运行详情、步骤进度、审批操作与历史列表。
 * 参考 OpenBot RoutineRunHistory 的进度展示模式：
 * - 顶部头部：工作流名称 + 运行状态 + 停止/重试按钮
 * - 进度条：完成步骤数 / 总步骤数
 * - 步骤列表：每步的状态、耗时、产出摘要与引用
 * - 历史列表：按时间倒序排列
 */
import { computed, onMounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  AlertCircle,
  CalendarClock,
  Check,
  CirclePause,
  Clock,
  Play,
  RotateCcw,
  Square,
  TriangleAlert,
  Webhook,
  X,
  Zap,
} from 'lucide-vue-next'
import { useWorkflowRunStore } from '@/stores/workflowRun'
import WorkflowRunStepItem from './WorkflowRunStepItem.vue'
import type { WorkflowGraphNode, WorkflowRunState, WorkflowRunTrigger } from '@/shared/channels/team'

const props = defineProps<{
  /** 工作流 ID，用于加载历史。 */
  workflowId?: string
  /** 初始运行 ID，用于直接打开某个运行详情。 */
  runId?: string
}>()

const { t } = useI18n()
const store = useWorkflowRunStore()

const workflowName = computed(() => {
  if (!store.currentRun) return ''
  try {
    const snapshot = JSON.parse(store.currentRun.snapshotJson) as { name?: string }
    return snapshot.name ?? t('team.workflowRunUntitled')
  } catch {
    return t('team.workflowRunUntitled')
  }
})

const runStatusLabel = computed(() => {
  if (!store.currentRun) return ''
  return runStateLabel(store.currentRun.state)
})

const graphNodes = computed(() => {
  if (!store.currentRun?.graphNodes.length) return []
  try {
    const snapshot = JSON.parse(store.currentRun.snapshotJson) as { graph?: { nodes?: WorkflowGraphNode[] } }
    const definitions = new Map((snapshot.graph?.nodes ?? []).map((node) => [node.id, node]))
    return store.currentRun.graphNodes.map((runNode) => {
      const definition = definitions.get(runNode.nodeId)
      const fields = definition?.fields ?? {}
      return {
        ...runNode,
        title: String(fields.title ?? fields.name ?? fields.text ?? fields.task ?? fields.prompt ?? fields.question ?? runNode.nodeId),
        question: String(fields.question ?? ''),
      }
    })
  } catch {
    return []
  }
})

const canStop = computed(() => {
  if (!store.currentRun) return false
  const state = store.currentRun.state
  return state === 'running' || state === 'awaiting_approval'
})

const canRetry = computed(() => {
  if (!store.currentRun) return false
  const state = store.currentRun.state
  return state === 'failed' || state === 'stopped'
})

const completedSteps = computed(() => {
  if (!store.currentRun) return 0
  if (store.currentRun.graphNodes.length) {
    return store.currentRun.graphNodes.filter((node) => node.state === 'completed' || node.state === 'approved').length
  }
  return store.currentRun.steps.filter(
    (s) => s.state === 'completed' || s.state === 'approved',
  ).length
})

const progressTotal = computed(() => store.currentRun?.graphNodes.length || store.currentRun?.steps.length || 0)

const progressPercent = computed(() => {
  if (!progressTotal.value) return 0
  return Math.round((completedSteps.value / progressTotal.value) * 100)
})

const totalDuration = computed(() => {
  if (!store.currentRun?.startedAt) return null
  const end = store.currentRun.endedAt
    ? new Date(store.currentRun.endedAt).getTime()
    : Date.now()
  const ms = end - new Date(store.currentRun.startedAt).getTime()
  if (ms < 0) return null
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const min = Math.floor(ms / 60_000)
  const sec = Math.floor((ms % 60_000) / 1000)
  return `${min}m ${sec}s`
})

function runStateLabel(state: WorkflowRunState): string {
  const map: Record<WorkflowRunState, string> = {
    pending: t('team.workflowRunStatePending'),
    running: t('team.workflowRunStateRunning'),
    awaiting_approval: t('team.workflowRunStateAwaitingApproval'),
    completed: t('team.workflowRunStateCompleted'),
    stopped: t('team.workflowRunStateStopped'),
    failed: t('team.workflowRunStateFailed'),
  }
  return map[state] ?? state
}

function runStateIcon(state: WorkflowRunState) {
  const map: Record<WorkflowRunState, typeof Check> = {
    pending: Clock,
    running: Play,
    awaiting_approval: TriangleAlert,
    completed: Check,
    stopped: CirclePause,
    failed: X,
  }
  return map[state] ?? Clock
}

function formatTime(iso: string): string {
  try {
    const date = new Date(iso)
    return date.toLocaleString()
  } catch {
    return iso
  }
}

/** 运行触发来源标签（#169）。 */
function triggerLabel(trigger: WorkflowRunTrigger): string {
  const map: Record<WorkflowRunTrigger, string> = {
    manual: t('team.workflowRunTriggerManual'),
    schedule: t('team.workflowRunTriggerSchedule'),
    event: t('team.workflowRunTriggerEvent'),
    webhook: t('team.workflowRunTriggerWebhook'),
  }
  return map[trigger]
}

/** 触发来源图标：定时 / 事件 / webhook 各用各的，避免都画成 webhook。 */
function runTriggerIcon(trigger: WorkflowRunTrigger) {
  const map: Record<WorkflowRunTrigger, typeof Clock> = {
    manual: Clock,
    schedule: CalendarClock,
    event: Zap,
    webhook: Webhook,
  }
  return map[trigger]
}

async function handleStop(): Promise<void> {
  if (!store.currentRun) return
  await store.stopRun(store.currentRun.id)
  if (props.workflowId) await store.loadHistory(props.workflowId)
}

async function handleRetry(): Promise<void> {
  if (!store.currentRun) return
  await store.retryRun(store.currentRun.id)
  if (props.workflowId) await store.loadHistory(props.workflowId)
}

async function handleApprove(response: 'approved' | 'rejected', note?: string): Promise<void> {
  if (!store.currentRun) return
  await store.approveRun(store.currentRun.id, response, note)
  if (props.workflowId) await store.loadHistory(props.workflowId)
}

async function handleSelectHistory(runId: string): Promise<void> {
  await store.loadDetail(runId)
}

// 加载数据
async function loadData(): Promise<void> {
  if (props.runId) {
    await store.loadDetail(props.runId)
  }
  if (props.workflowId) {
    await store.loadHistory(props.workflowId)
  }
}

// 投影变化时刷新当前运行
watch(
  () => store.currentRun?.id,
  (runId) => {
    if (runId && props.workflowId) {
      void store.loadHistory(props.workflowId)
    }
  },
)

onMounted(() => {
  void loadData()
})
</script>

<style scoped lang="scss">
.workflow-run-view {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px 0;
}

.run-empty {
  text-align: center;
  padding: 40px 16px;
  color: var(--text-muted);
  font-size: 13px;
}

.run-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}

.run-header-info {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.run-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0;
}

.run-status-badge {
  font-size: 10.5px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: var(--radius-full);
  text-transform: uppercase;
  letter-spacing: 0.02em;
}

.badge-pending { background: color-mix(in srgb, var(--text-muted) 15%, transparent); color: var(--text-muted); }
.badge-running { background: color-mix(in srgb, var(--accent-primary) 15%, transparent); color: var(--accent-primary); }
.badge-awaiting_approval { background: color-mix(in srgb, #f59e0b 15%, transparent); color: #f59e0b; }
.badge-completed { background: color-mix(in srgb, #22c55e 12%, transparent); color: #22c55e; }
.badge-stopped { background: color-mix(in srgb, var(--text-muted) 10%, transparent); color: var(--text-muted); }
.badge-failed { background: color-mix(in srgb, #ef4444 12%, transparent); color: #ef4444; }

.run-header-actions {
  display: flex;
  gap: 6px;
}

.run-action-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  font-weight: 500;
  padding: 4px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  cursor: pointer;
  transition: background 0.15s;
  background: var(--surface-glass);
  color: var(--text-secondary);

  &:hover:not(:disabled) {
    background: color-mix(in srgb, var(--text-muted) 8%, var(--surface-glass));
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.run-action-btn.stop {
  color: #ef4444;
  border-color: color-mix(in srgb, #ef4444 30%, transparent);

  &:hover:not(:disabled) {
    background: color-mix(in srgb, #ef4444 10%, transparent);
  }
}

.run-action-btn.retry {
  color: var(--accent-primary);
  border-color: color-mix(in srgb, var(--accent-primary) 30%, transparent);

  &:hover:not(:disabled) {
    background: color-mix(in srgb, var(--accent-primary) 10%, transparent);
  }
}

.run-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  font-size: 11px;
  color: var(--text-muted);
}

.run-meta-item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.run-fail-reason {
  color: #ef4444;
}

// #169：webhook 投递 ID 用等宽小字，和状态文字区分开。
.run-trigger-ref {
  font-family: var(--font-mono, monospace);
  font-size: 10.5px;
  padding: 0 4px;
  border-radius: var(--radius-sm);
  background: var(--surface-glass);
  color: var(--text-secondary);
}

.run-error {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, #ef4444 8%, transparent);
  color: #ef4444;
  font-size: 12px;
}

.run-error-dismiss {
  margin-left: auto;
  background: none;
  border: none;
  cursor: pointer;
  color: inherit;
  padding: 0;
  display: inline-flex;
  align-items: center;
}

.run-progress {
  display: flex;
  align-items: center;
  gap: 8px;
}

.run-progress-bar {
  flex: 1;
  height: 4px;
  border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--text-muted) 12%, transparent);
  overflow: hidden;
}

.run-progress-fill {
  height: 100%;
  border-radius: var(--radius-full);
  background: var(--accent-primary);
  transition: width 0.3s ease;
}

.run-progress-text {
  font-size: 11px;
  color: var(--text-muted);
  flex-shrink: 0;
}

.run-step-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.run-graph-nodes {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.run-graph-node {
  padding: 10px 12px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--surface-glass);
}

.run-graph-node-heading {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.run-graph-node-kind,
.run-graph-node-state {
  flex-shrink: 0;
  font-size: 10px;
  color: var(--text-muted);
}

.run-graph-node-title {
  overflow: hidden;
  color: var(--text-primary);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.run-graph-node-state {
  margin-left: auto;
  text-transform: uppercase;
}

.run-graph-node-output,
.run-graph-node-error {
  margin: 8px 0 0;
  color: var(--text-secondary);
  font-size: 11px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.run-graph-node-error {
  color: #ef4444;
}

.run-graph-node-approval {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
  color: var(--text-secondary);
  font-size: 11px;

  button {
    padding: 4px 8px;
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-primary);
    cursor: pointer;
  }
}

.run-history {
  margin-top: 8px;
  padding-top: 12px;
  border-top: 1px solid var(--border-subtle);
}

.run-history-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
  margin: 0 0 8px 0;
}

.run-history-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 240px;
  overflow-y: auto;
  @include scrollbar-overlay;
}

.run-history-item {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  background: none;
  cursor: pointer;
  font-size: 11.5px;
  color: var(--text-secondary);
  text-align: left;
  width: 100%;
  transition: background 0.15s;

  &:hover {
    background: color-mix(in srgb, var(--text-muted) 6%, transparent);
  }

  &.active {
    background: color-mix(in srgb, var(--accent-primary) 8%, transparent);
    border-color: color-mix(in srgb, var(--accent-primary) 20%, transparent);
  }
}

.run-history-status {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.run-history-time {
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  color: var(--text-muted);
}

.run-history-state {
  margin-left: auto;
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.02em;
}

// #169：历史列表里区分定时 / 事件 / webhook 触发。
.run-history-trigger {
  font-size: 10px;
  padding: 1px 5px;
  border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--accent-primary) 12%, transparent);
  color: var(--accent-primary);
  white-space: nowrap;
}
</style>
