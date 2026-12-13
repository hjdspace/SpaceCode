<template>
  <div class="workflow-view" data-testid="workflow-view">
    <header class="workflow-tabbar">
      <nav class="workflow-tabs" role="tablist" :aria-label="t('team.workflowSection')">
        <button
          v-for="workflow in store.workflows"
          :key="workflow.id"
          class="workflow-tab"
          :class="{ active: workflow.id === store.selectedId && !showTemplates }"
          role="tab"
          :aria-selected="workflow.id === store.selectedId && !showTemplates"
          :data-testid="`workflow-tab-${workflow.id}`"
          @click="selectWorkflow(workflow.id)"
        >
          <span class="workflow-tab-name" dir="auto">{{ workflow.name }}</span>
          <span class="workflow-tab-state" :class="`state-${workflow.state}`" />
        </button>
      </nav>
      <div class="workflow-tab-actions">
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
        <button
          v-if="store.selected && !showTemplates"
          class="tab-run-btn"
          type="button"
          :disabled="!canRun"
          data-testid="workflow-run-btn"
          @click="() => handleRun()"
        >
          <Play :size="12" aria-hidden="true" />
          <span>{{ t('team.workflowRunNow') }}</span>
        </button>
      </div>
    </header>

    <section class="workflow-detail">
      <template v-if="creating || editing">
        <WorkflowDefinitionEditor
          :key="editing ? store.selectedId ?? 'edit' : 'new'"
          :workflow="editing ? store.selected : null"
          @saved="handleSaved"
          @cancel="closeEditor"
        />
      </template>

      <section v-else-if="showTemplates" class="template-page" data-testid="workflow-templates">
        <h2 class="template-heading">{{ t('team.workflowTemplatesHeading') }}</h2>
        <div class="template-grid">
          <button
            v-for="template in templateCards"
            :key="template.id"
            class="template-card"
            type="button"
            :data-testid="`workflow-template-${template.id}`"
            @click="startFromTemplate(template)"
          >
            <div class="template-preview" aria-hidden="true">
              <svg viewBox="0 0 240 92" preserveAspectRatio="xMidYMid meet">
                <path v-for="line in templatePreview(template).edges" :key="line.id" :d="line.path" />
                <rect
                  v-for="node in templatePreview(template).nodes"
                  :key="node.id"
                  :x="node.x"
                  :y="node.y"
                  :width="node.width"
                  :height="node.height"
                  rx="4"
                  :class="`preview-node-${node.kind}`"
                />
              </svg>
            </div>
            <strong>{{ t(`team.${template.titleKey}`) }}</strong>
            <span>{{ t(`team.${template.descriptionKey}`) }}</span>
          </button>
          <button class="template-card template-blank" type="button" data-testid="workflow-template-blank" @click="startBlank">
            <div class="template-preview blank-preview" aria-hidden="true"><Plus :size="20" /></div>
            <strong>{{ t('team.workflowTemplateBlank') }}</strong>
            <span>{{ t('team.workflowTemplateBlankDescription') }}</span>
          </button>
        </div>
        <button v-if="store.workflows.length" class="template-back" type="button" @click="showTemplates = false">
          {{ t('team.workflowTemplatesBack') }}
        </button>
      </section>

      <template v-else-if="store.selected">
        <header class="detail-header">
          <div class="detail-title-row">
            <h2 class="detail-title" dir="auto">{{ store.selected.name }}</h2>
            <span class="detail-state" :class="`state-${store.selected.state}`">
              {{ store.selected.state === 'active' ? t('team.workflowStateActive') : t('team.workflowStatePaused') }}
            </span>
          </div>
          <div class="detail-actions">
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
          <WorkflowGraphCanvas
            v-if="activeTab === 'steps'"
            :key="store.selected.id"
            :graph="store.selected.graph"
            :teammates="teamStore.teammates.filter((teammate) => teammate.archivedAt === null)"
            :channels="channelStore.channels.map(({ channel }) => ({ id: channel.id, name: channel.name }))"
            :github-running-node="githubRunningNode"
            @run-github="handleRunGithub"
            @change="saveGraph"
          />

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
 * 工作流列表、内置模板、运行详情与队友步骤编辑器。
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Pause, Pencil, Play, Plus, Trash2 } from 'lucide-vue-next'
import { useTeamStore } from '@/stores/team'
import { useChannelStore } from '@/stores/channel'
import { useTeamWorkflowStore } from '@/stores/teamWorkflow'
import { useWorkflowRunStore } from '@/stores/workflowRun'
import { useWorkflowGithubStore } from '@/stores/workflowGithub'
import WorkflowDefinitionEditor from './WorkflowDefinitionEditor.vue'
import WorkflowRunView from './WorkflowRunView.vue'
import WorkflowSchedulePanel from './WorkflowSchedulePanel.vue'
import WorkflowTriggerPanel from './WorkflowTriggerPanel.vue'
import WorkflowWebhookPanel from './WorkflowWebhookPanel.vue'
import WorkflowGraphCanvas from './WorkflowGraphCanvas.vue'
import { WORKFLOW_TEMPLATES, blankWorkflowGraph, type WorkflowTemplate } from './workflowTemplates'
import type { WorkflowSummary } from '@/shared/channels/team'

type DetailTab = 'steps' | 'run' | 'schedule' | 'trigger' | 'webhook'

const { t } = useI18n()
const teamStore = useTeamStore()
const channelStore = useChannelStore()
const store = useTeamWorkflowStore()
const runStore = useWorkflowRunStore()

const creating = ref(false)
const editing = ref(false)
const showTemplates = ref(false)
const activeTab = ref<DetailTab>('run')
const githubRunningNode = ref<string | null>(null)
const defaultTeammateId = computed(() => teamStore.teammates.find((teammate) => teammate.archivedAt === null)?.id ?? '')
const templateCards = WORKFLOW_TEMPLATES

function templatePreview(template: WorkflowTemplate): {
  nodes: Array<{ id: string; kind: string; x: number; y: number; width: number; height: number }>
  edges: Array<{ id: string; path: string }>
} {
  const graph = template.graph(defaultTeammateId.value)
  const sizes = (kind: string) => kind === 'agent' || kind === 'llm'
    ? { width: 350, height: 200 }
    : kind === 'trigger' || kind === 'output'
      ? { width: 320, height: 200 }
      : { width: 280, height: 180 }
  const raw = graph.nodes.map((node) => ({ ...node, ...sizes(node.kind) }))
  const left = Math.min(...raw.map((node) => node.at.x))
  const top = Math.min(...raw.map((node) => node.at.y))
  const right = Math.max(...raw.map((node) => node.at.x + node.width))
  const bottom = Math.max(...raw.map((node) => node.at.y + node.height))
  const margin = 12
  const scale = Math.min((240 - margin * 2) / (right - left), (92 - margin * 2) / (bottom - top))
  const offsetX = (240 - (right - left) * scale) / 2
  const offsetY = (92 - (bottom - top) * scale) / 2
  const nodes = raw.map((node) => ({
    id: node.id,
    kind: node.kind,
    x: offsetX + (node.at.x - left) * scale,
    y: offsetY + (node.at.y - top) * scale,
    width: node.width * scale,
    height: node.height * scale,
  }))
  const placed = new Map(nodes.map((node) => [node.id, node]))
  const edges = graph.edges.flatMap((edge) => {
    const from = placed.get(edge.from)
    const to = placed.get(edge.to)
    if (!from || !to) return []
    const startX = from.x + from.width
    const startY = from.y + from.height / 2
    const endX = to.x
    const endY = to.y + to.height / 2
    const bend = Math.max(5, (endX - startX) / 2)
    return [{ id: edge.id, path: `M ${startX} ${startY} C ${startX + bend} ${startY}, ${endX - bend} ${endY}, ${endX} ${endY}` }]
  })
  return { nodes, edges }
}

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

async function saveGraph(graph: import('@/shared/channels/team').WorkflowGraph): Promise<void> {
  const current = store.selected
  if (!current) return
  const saved = await store.update(current.id, { graph })
  if (!saved) return
  const scheduleNode = graph.nodes.find((node) => node.kind === 'trigger' && node.fields.trigger === 'schedule')
  if (scheduleNode?.schedule) {
    const cron = scheduleCron(scheduleNode.schedule)
    if (cron) await runStore.setSchedule(saved.id, cron, localTimeZone())
  } else if (current.graph.nodes.some((node) => node.kind === 'trigger' && node.fields.trigger === 'schedule')) {
    await runStore.removeSchedule(saved.id)
  }
}

function scheduleCron(schedule: Record<string, string | number | boolean>): string | null {
  const time = schedule.time
  if (typeof time !== 'string' || !/^\d{2}:\d{2}$/.test(time)) return null
  const [hour, minute] = time.split(':').map(Number)
  if (hour > 23 || minute > 59) return null
  if (schedule.kind === 'daily') return `${minute} ${hour} * * *`
  if (schedule.kind === 'weekdays') return `${minute} ${hour} * * 1-5`
  if (schedule.kind === 'weekly') {
    const weekday = typeof schedule.weekday === 'number' ? schedule.weekday : 1
    if (weekday < 0 || weekday > 6) return null
    return `${minute} ${hour} * * ${weekday}`
  }
  if (schedule.kind === 'monthly') return `${minute} ${hour} 1 * *`
  return null
}

function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

async function selectWorkflow(workflowId: string): Promise<void> {
  if (creating.value || editing.value) closeEditor()
  showTemplates.value = false
  store.select(workflowId)
  runStore.selectRun(null)
  await runStore.loadSchedule(workflowId)
  await runStore.loadTriggers(workflowId)
  await runStore.loadHistory(workflowId)
  const latest = runStore.runs[0]
  if (latest) await runStore.loadDetail(latest.id)
  activeTab.value = 'run'
}

function startCreate(): void {
  showTemplates.value = true
  creating.value = false
  editing.value = false
  store.clearError()
}

async function startFromTemplate(template: WorkflowTemplate): Promise<void> {
  const graph = template.graph(defaultTeammateId.value)
  if (template.id === 'weeklyReport' && channelStore.channels[0]) {
    const output = graph.nodes.find((node) => node.id === 'post')
    if (output) {
      output.fields.target = 'chat-channel'
      output.fields.channelId = channelStore.channels[0].channel.id
    }
  }
  const workflow = await store.create(t(`team.${template.titleKey}`), [], graph)
  if (!workflow) return
  if (template.schedule) {
    await runStore.setSchedule(workflow.id, template.schedule.cron, localTimeZone())
  }
  showTemplates.value = false
  creating.value = false
  editing.value = false
  await openCreatedWorkflow(workflow)
}

async function startBlank(): Promise<void> {
  const workflow = await store.create(t('team.workflowTemplateBlank'), [], blankWorkflowGraph())
  if (!workflow) return
  showTemplates.value = false
  creating.value = false
  editing.value = false
  await openCreatedWorkflow(workflow)
}

async function openCreatedWorkflow(workflow: WorkflowSummary): Promise<void> {
  store.select(workflow.id)
  runStore.selectRun(null)
  await runStore.loadHistory(workflow.id)
  activeTab.value = 'steps'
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
  showTemplates.value = store.workflows.length === 0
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
async function handleRun(githubNodeId?: string): Promise<void> {
  const workflow = store.selected
  if (!workflow || !canRun.value) return
  let payload: string | undefined
  const githubNode = githubNodeId
    ? workflow.graph.nodes.find((node) => node.id === githubNodeId)
    : workflow.graph.nodes.find((node) => node.kind === 'trigger' && node.fields.trigger === 'github')
  if (githubNode && typeof githubNode.fields.repository === 'string' && githubNode.fields.repository) {
    githubRunningNode.value = githubNode.id
    try {
      payload = await useWorkflowGithubStore().latestEvent(
        githubNode.fields.repository,
        typeof githubNode.fields.event === 'string' ? githubNode.fields.event : undefined,
      )
    } catch (error) {
      console.warn('[workflow] failed to fetch latest GitHub event:', error)
      githubRunningNode.value = null
      return
    }
  }
  activeTab.value = 'run'
  runStore.selectRun(null)
  let polling = true
  const startPromise = runStore.startRun(workflow.id, payload)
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
  githubRunningNode.value = null
  polling = false
  await runStore.loadHistory(workflow.id)
  if (started && runStore.currentRun) {
    await runStore.loadDetail(runStore.currentRun.id)
  } else {
    const latest = runStore.runs.find((run) => run.workflowId === workflow.id)
    if (latest) await runStore.loadDetail(latest.id)
  }
}

function handleRunGithub(nodeId: string): void {
  void handleRun(nodeId)
}

watch(() => store.selectedId, (workflowId) => {
  if (workflowId && !creating.value && !editing.value) {
    void runStore.loadHistory(workflowId)
  }
})

onMounted(async () => {
  await Promise.all([store.load(), teamStore.ensureLoaded(), channelStore.ensureLoaded()])
  showTemplates.value = store.workflows.length === 0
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
  flex-direction: column;
  flex: 1;
  min-height: 0;
  height: 100%;
  overflow: hidden;
}

.workflow-tabbar {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 48px;
  padding: 0 14px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-primary);
}

.workflow-tabs {
  display: flex;
  flex: 1;
  align-items: stretch;
  gap: 2px;
  min-width: 0;
  height: 48px;
  overflow-x: auto;
  @include scrollbar-hidden;
}

.workflow-tab {
  position: relative;
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 10px;
  max-width: 220px;
  min-width: 100px;
  padding: 0 14px;
  border: 0;
  background: transparent;
  color: var(--text-muted);
  font: inherit;
  font-size: 12px;
  cursor: pointer;

  &:hover {
    color: var(--text-primary);
    background: var(--surface-glass-hover);
  }

  &.active {
    color: var(--text-primary);
    background: var(--surface-glass);
  }

  &.active::after {
    position: absolute;
    right: 10px;
    bottom: 0;
    left: 10px;
    height: 2px;
    border-radius: 2px 2px 0 0;
    background: var(--accent-primary);
    content: '';
  }
}

.workflow-tab-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.workflow-tab-state {
  width: 6px;
  height: 6px;
  flex: 0 0 auto;
  border-radius: 50%;
  background: var(--text-muted);

  &.state-active {
    background: #22c55e;
  }
}

.workflow-tab-actions {
  display: flex;
  align-items: center;
  gap: 6px;
}

.new-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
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

.tab-run-btn {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 12px;
  border: 1px solid color-mix(in srgb, var(--accent-primary) 35%, transparent);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--accent-primary) 9%, transparent);
  color: var(--accent-primary);
  font: inherit;
  font-size: 12px;
  white-space: nowrap;
  cursor: pointer;

  &:hover:not(:disabled) {
    background: color-mix(in srgb, var(--accent-primary) 15%, transparent);
  }

  &:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }
}

// ── 右栏详情 ──
.workflow-detail {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 0;
  @include scrollbar-overlay;
}

.detail-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  padding: 14px 18px 0;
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
  margin: 12px 18px 10px;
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
  overflow: auto;
  @include scrollbar-overlay;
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

.template-page {
  width: min(100%, 1120px);
  margin: auto;
  padding: 40px 24px;
}

.template-heading {
  margin: 0 0 28px;
  color: var(--text-primary);
  font-size: 20px;
  font-weight: 600;
  text-align: center;
}

.template-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 16px;
}

.template-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
  padding: 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-lg);
  background: var(--bg-elevated);
  color: var(--text-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color 180ms ease-out, background-color 180ms ease-out;

  &:hover {
    border-color: var(--border-default);
    background: var(--bg-hover);
  }

  strong {
    padding: 2px 6px 0;
    font-size: 14px;
    font-weight: 600;
  }

  > span {
    min-height: 40px;
    padding: 0 6px 4px;
    color: var(--text-secondary);
    font-size: 12px;
    line-height: 1.55;
  }
}

.template-preview {
  display: grid;
  height: 116px;
  place-items: center;
  overflow: hidden;
  border-radius: var(--radius-md);
  background-color: var(--bg-primary);
  background-image: radial-gradient(var(--border-strong) 1px, transparent 1px);
  background-size: 14px 14px;

  svg {
    width: 100%;
    height: 100%;
    padding: 8px;
    overflow: visible;
  }

  path {
    fill: none;
    stroke: var(--text-muted);
    stroke-width: 1.5;
  }

  rect {
    fill: color-mix(in srgb, var(--accent-primary) 14%, var(--bg-elevated));
    stroke: var(--accent-primary);
    stroke-width: 1.5;
  }

  .preview-node-trigger {
    fill: color-mix(in srgb, var(--warning) 24%, var(--bg-elevated));
    stroke: var(--warning);
  }

  .preview-node-agent {
    fill: color-mix(in srgb, var(--success) 22%, var(--bg-elevated));
    stroke: var(--success);
  }

  .preview-node-llm,
  .preview-node-image {
    fill: color-mix(in srgb, var(--info) 22%, var(--bg-elevated));
    stroke: var(--info);
  }

  .preview-node-condition,
  .preview-node-approval {
    fill: color-mix(in srgb, var(--warning) 24%, var(--bg-elevated));
    stroke: var(--warning);
  }

  .preview-node-output {
    fill: color-mix(in srgb, var(--info) 22%, var(--bg-elevated));
    stroke: var(--info);
  }
}

.blank-preview {
  color: var(--text-secondary);
}

.template-back {
  display: block;
  margin: 20px auto 0;
  padding: 6px 10px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;

  &:hover {
    background: var(--bg-hover);
    color: var(--text-primary);
  }
}

@media (max-width: 900px) {
  .template-grid {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 620px) {
  .workflow-view {
    flex-direction: column;
  }

  .template-page {
    padding: 24px 4px;
  }

  .template-grid {
    grid-template-columns: 1fr;
  }
}
</style>
