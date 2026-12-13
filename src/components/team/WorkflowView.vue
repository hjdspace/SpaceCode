<template>
  <div class="workflow-view" data-testid="workflow-view">
    <!-- 左栏：工作流列表 -->
    <aside class="workflow-list">
      <header class="list-header">
        <span class="list-title">{{ t('team.workflowSection') }}</span>
        <button
          class="new-btn"
          type="button"
          :title="t('team.workflowCreate')"
          :aria-label="t('team.workflowCreate')"
          data-testid="workflow-new-btn"
          @click="startCreate"
        >
          <Plus :size="14" />
        </button>
      </header>

      <div class="list-scroll">
        <button
          v-for="workflow in store.workflows"
          :key="workflow.id"
          class="list-item"
          :class="{ active: workflow.id === store.selectedId }"
          :data-testid="`workflow-item-${workflow.id}`"
          @click="selectWorkflow(workflow.id)"
        >
          <span class="list-item-name" dir="auto">{{ workflow.name }}</span>
          <span class="list-item-state" :class="`state-${workflow.state}`">
            {{ workflow.state === 'active' ? t('team.workflowStateActive') : t('team.workflowStatePaused') }}
          </span>
        </button>
        <p v-if="store.workflows.length === 0" class="list-empty">{{ t('team.workflowEmpty') }}</p>
      </div>
    </aside>

    <!-- 右栏：详情 / 编辑器 -->
    <section class="workflow-detail">
      <template v-if="creating || editing">
        <WorkflowDefinitionEditor
          :workflow="editing ? store.selected : null"
          @saved="handleSaved"
          @cancel="closeEditor"
        />
      </template>

      <template v-else-if="store.selected">
        <header class="detail-header">
          <div class="detail-title-row">
            <h2 class="detail-title" dir="auto">{{ store.selected.name }}</h2>
            <span class="detail-state" :class="`state-${store.selected.state}`">
              {{ store.selected.state === 'active' ? t('team.workflowStateActive') : t('team.workflowStatePaused') }}
            </span>
          </div>
          <div class="detail-actions">
            <button
              class="action-btn primary"
              type="button"
              :disabled="!canRun"
              data-testid="workflow-run-btn"
              @click="handleRun"
            >
              <Play :size="12" aria-hidden="true" />
              <span>{{ t('team.workflowRunNow') }}</span>
            </button>
            <button class="action-btn" type="button" data-testid="workflow-edit-btn" @click="startEdit">
              <Pencil :size="12" aria-hidden="true" />
              <span>{{ t('team.workflowEdit') }}</span>
            </button>
            <button class="action-btn" type="button" data-testid="workflow-state-btn" @click="toggleState">
              <component :is="store.selected.state === 'active' ? Pause : Play" :size="12" aria-hidden="true" />
              <span>{{ store.selected.state === 'active' ? t('team.workflowPause') : t('team.workflowResume') }}</span>
            </button>
            <button class="action-btn danger" type="button" data-testid="workflow-delete-btn" @click="handleDelete">
              <Trash2 :size="12" aria-hidden="true" />
              <span>{{ t('team.workflowDelete') }}</span>
            </button>
          </div>
        </header>

        <!-- 子页签：步骤 / 运行 / 定时 / 触发 -->
        <nav class="detail-tabs" role="tablist">
          <button
            v-for="tab in tabs"
            :key="tab.id"
            class="detail-tab"
            :class="{ active: activeTab === tab.id }"
            role="tab"
            :data-testid="`workflow-tab-${tab.id}`"
            @click="activeTab = tab.id"
          >
            {{ tab.label }}
          </button>
        </nav>

        <div class="detail-body">
          <!-- 步骤定义 -->
          <div v-if="activeTab === 'steps'" class="steps-preview" data-testid="workflow-steps-preview">
            <div
              v-for="step in store.selected.steps"
              :key="step.id"
              class="preview-step"
              :class="`kind-${step.kind}`"
            >
              <span class="preview-index">{{ step.position + 1 }}</span>
              <span class="preview-kind">
                {{ step.kind === 'approval' ? t('team.workflowStepKindApproval') : t('team.workflowStepKindTeammate') }}
              </span>
              <span v-if="step.kind === 'teammate'" class="preview-teammate">
                {{ teammateName(step.teammateId) }}
              </span>
              <p class="preview-instruction" dir="auto">{{ step.instruction }}</p>
            </div>
          </div>

          <!-- 运行详情与历史 -->
          <WorkflowRunView
            v-else-if="activeTab === 'run'"
            :key="store.selected.id"
            :workflow-id="store.selected.id"
            :run-id="runStore.currentRun?.id"
          />

          <!-- 定时触发 -->
          <WorkflowSchedulePanel
            v-else-if="activeTab === 'schedule'"
            :key="`schedule-${store.selected.id}`"
            :workflow-id="store.selected.id"
          />

          <!-- 事件触发 -->
          <WorkflowTriggerPanel
            v-else-if="activeTab === 'trigger'"
            :key="`trigger-${store.selected.id}`"
            :workflow-id="store.selected.id"
          />

          <!-- Webhook 触发（#169） -->
          <WorkflowWebhookPanel
            v-else-if="activeTab === 'webhook'"
            :key="`webhook-${store.selected.id}`"
            :workflow-id="store.selected.id"
          />
        </div>
      </template>

      <!-- 空状态 -->
      <div v-else class="detail-empty">
        <p>{{ t('team.workflowSelectHint') }}</p>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
/**
 * 工作流页签（#163）。
 *
 * 结构对齐 OpenBot 的 workflows 页面：列表 → 运行详情 → 步骤卡片。
 * 只有「线性步骤编辑器」这一种创建入口，不做画布。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Pause, Pencil, Play, Plus, Trash2 } from 'lucide-vue-next'
import { useTeamStore } from '@/stores/team'
import { useTeamWorkflowStore } from '@/stores/teamWorkflow'
import { useWorkflowRunStore } from '@/stores/workflowRun'
import WorkflowDefinitionEditor from './WorkflowDefinitionEditor.vue'
import WorkflowRunView from './WorkflowRunView.vue'
import WorkflowSchedulePanel from './WorkflowSchedulePanel.vue'
import WorkflowTriggerPanel from './WorkflowTriggerPanel.vue'
import WorkflowWebhookPanel from './WorkflowWebhookPanel.vue'
import type { WorkflowSummary } from '@/shared/channels/team'

type DetailTab = 'steps' | 'run' | 'schedule' | 'trigger' | 'webhook'

const { t } = useI18n()
const teamStore = useTeamStore()
const store = useTeamWorkflowStore()
const runStore = useWorkflowRunStore()

const creating = ref(false)
const editing = ref(false)
const activeTab = ref<DetailTab>('run')

const tabs = computed(() => [
  { id: 'steps' as const, label: t('team.workflowSteps') },
  { id: 'run' as const, label: t('team.workflowTabRun') },
  { id: 'schedule' as const, label: t('team.workflowTabSchedule') },
  { id: 'trigger' as const, label: t('team.workflowTabTrigger') },
  { id: 'webhook' as const, label: t('team.workflowTabWebhook') },
])

const canRun = computed(() =>
  store.selected !== null
  && store.selected.state === 'active'
  && !runStore.loading
  && !hasActiveRun.value)

/** 最新一条 Run 仍处于运行/待审批时，运行按钮不可用（同一工作流只允许一个活跃 Run）。 */
const hasActiveRun = computed(() => {
  const selected = store.selected
  if (!selected) return false
  // 优先看详情里的 Run：审批/停止后详情已更新，而历史列表可能还是旧状态。
  const current = runStore.currentRun
  if (current && current.workflowId === selected.id) return isActiveRunState(current.state)
  const latest = runStore.runs.find((run) => run.workflowId === selected.id)
  return latest ? isActiveRunState(latest.state) : false
})

function isActiveRunState(state: string): boolean {
  return state === 'running' || state === 'awaiting_approval' || state === 'pending'
}

function teammateName(teammateId: string | null): string {
  if (!teammateId) return '—'
  return teamStore.teammateById(teammateId)?.name ?? teammateId
}

async function selectWorkflow(workflowId: string): Promise<void> {
  if (creating.value || editing.value) closeEditor()
  store.select(workflowId)
  runStore.selectRun(null)
  await runStore.loadHistory(workflowId)
  const latest = runStore.runs[0]
  if (latest) await runStore.loadDetail(latest.id)
  activeTab.value = 'run'
}

function startCreate(): void {
  creating.value = true
  editing.value = false
  store.clearError()
}

function startEdit(): void {
  if (!store.selected) return
  creating.value = false
  editing.value = true
  store.clearError()
}

function closeEditor(): void {
  creating.value = false
  editing.value = false
}

async function handleSaved(workflow: WorkflowSummary): Promise<void> {
  closeEditor()
  store.select(workflow.id)
  await runStore.loadHistory(workflow.id)
  activeTab.value = 'run'
}

async function toggleState(): Promise<void> {
  const workflow = store.selected
  if (!workflow) return
  await store.setState(workflow.id, workflow.state === 'active' ? 'paused' : 'active')
}

async function handleDelete(): Promise<void> {
  const workflow = store.selected
  if (!workflow) return
  const confirmed = window.confirm(t('team.workflowDeleteConfirm', { name: workflow.name }))
  if (!confirmed) return
  const removed = await store.remove(workflow.id)
  if (removed) {
    runStore.selectRun(null)
    runStore.runs = []
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 手动运行：start IPC 会一直等到 Run 收口（完成/待审批），
 * 轮询让运行中的 Run 在 IPC 返回前就能出现在详情里并可停止。
 */
async function handleRun(): Promise<void> {
  const workflow = store.selected
  if (!workflow || !canRun.value) return
  activeTab.value = 'run'
  runStore.selectRun(null)
  let polling = true
  const startPromise = runStore.startRun(workflow.id)
  void (async () => {
    while (polling) {
      await sleep(1200)
      if (!polling) return
      await runStore.loadHistory(workflow.id)
      const latest = runStore.runs.find((run) => run.workflowId === workflow.id)
      if (!latest) continue
      await runStore.loadDetail(latest.id)
      if (latest.state === 'completed' || latest.state === 'failed' || latest.state === 'stopped') {
        polling = false
      }
    }
  })()
  const started = await startPromise
  polling = false
  await runStore.loadHistory(workflow.id)
  if (started && runStore.currentRun) {
    await runStore.loadDetail(runStore.currentRun.id)
  } else {
    const latest = runStore.runs.find((run) => run.workflowId === workflow.id)
    if (latest) await runStore.loadDetail(latest.id)
  }
}

watch(() => store.selectedId, (workflowId) => {
  if (workflowId && !creating.value && !editing.value) {
    void runStore.loadHistory(workflowId)
  }
})

onMounted(async () => {
  await Promise.all([store.load(), teamStore.ensureLoaded()])
  const workflow = store.selected
  if (workflow) {
    await runStore.loadHistory(workflow.id)
    const latest = runStore.runs[0]
    if (latest) await runStore.loadDetail(latest.id)
  }
})
</script>

<style scoped lang="scss">
.workflow-view {
  display: flex;
  flex: 1;
  min-height: 0;
  height: 100%;
  overflow: hidden;
}

// ── 左栏列表 ──
.workflow-list {
  display: flex;
  flex-direction: column;
  width: 232px;
  flex-shrink: 0;
  min-height: 0;
  border-right: 1px solid var(--border-subtle);
}

.list-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  height: 40px;
  padding: 0 10px 0 14px;
  flex-shrink: 0;
}

.list-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

.new-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }
}

.list-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 0 8px 12px;
  @include scrollbar-overlay;
}

.list-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 9px;
  margin-bottom: 2px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--text-secondary);
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--surface-glass-hover);
  }

  &.active {
    background: var(--surface-glass-active);
    border-color: var(--surface-border);
    color: var(--text-primary);
  }
}

.list-item-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.list-item-state,
.detail-state {
  flex-shrink: 0;
  font-size: 10px;
  padding: 1px 6px;
  border-radius: var(--radius-full);
  color: var(--text-muted);
  background: color-mix(in srgb, var(--text-muted) 10%, transparent);

  &.state-active {
    color: #22c55e;
    background: color-mix(in srgb, #22c55e 12%, transparent);
  }
}

.list-empty {
  margin: 12px 6px;
  font-size: 12px;
  color: var(--text-muted);
}

// ── 右栏详情 ──
.workflow-detail {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  padding: 14px 18px 20px;
  @include scrollbar-overlay;
}

.detail-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.detail-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.detail-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.action-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--surface-glass);
  color: var(--text-secondary);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;

  &:hover:not(:disabled) {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  &:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  &.primary {
    color: var(--accent-primary);
    border-color: color-mix(in srgb, var(--accent-primary) 35%, transparent);
  }

  &.danger {
    color: #ef4444;
    border-color: color-mix(in srgb, #ef4444 30%, transparent);
  }
}

.detail-tabs {
  display: flex;
  gap: 4px;
  margin: 12px 0 10px;
  border-bottom: 1px solid var(--border-subtle);
}

.detail-tab {
  padding: 6px 10px;
  border: 0;
  border-bottom: 2px solid transparent;
  background: none;
  color: var(--text-muted);
  font: inherit;
  font-size: 12px;
  cursor: pointer;

  &:hover {
    color: var(--text-primary);
  }

  &.active {
    color: var(--text-primary);
    border-bottom-color: var(--accent-primary);
  }
}

.detail-body {
  flex: 1;
  min-height: 0;
}

.steps-preview {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.preview-step {
  display: grid;
  grid-template-columns: 18px auto 1fr;
  grid-template-areas:
    'index kind teammate'
    'index instruction instruction';
  gap: 4px 8px;
  padding: 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--surface-glass) 60%, transparent);

  &.kind-approval {
    border-style: dashed;
  }
}

.preview-index {
  grid-area: index;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: var(--radius-full);
  background: var(--surface-glass-active);
  color: var(--text-secondary);
  font-size: 10.5px;
  font-weight: 600;
}

.preview-kind {
  grid-area: kind;
  font-size: 10.5px;
  color: var(--text-muted);
}

.preview-teammate {
  grid-area: teammate;
  font-size: 11px;
  color: var(--text-secondary);
}

.preview-instruction {
  grid-area: instruction;
  margin: 0;
  font-size: 12px;
  color: var(--text-primary);
  white-space: pre-wrap;
  word-break: break-word;
}

.detail-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  font-size: 13px;
}
</style>
