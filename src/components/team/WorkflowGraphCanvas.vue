<template>
  <div class="graph-editor" data-testid="workflow-graph-canvas">
    <div class="graph-toolbar" role="toolbar" :aria-label="t('team.workflowCanvasTools')">
      <button type="button" :aria-pressed="tool === 'select'" :title="t('team.workflowCanvasSelect')" @click="tool = 'select'">
        <MousePointer2 :size="15" />
      </button>
      <button type="button" :aria-pressed="tool === 'pan'" :title="t('team.workflowCanvasPan')" @click="tool = 'pan'">
        <Hand :size="15" />
      </button>
      <button type="button" :aria-pressed="tool === 'draw'" :title="t('team.workflowCanvasDraw')" @click="tool = 'draw'">
        <Pencil :size="15" />
      </button>
      <button type="button" :aria-pressed="tool === 'erase'" :title="t('team.workflowCanvasErase')" @click="tool = 'erase'">
        <Eraser :size="15" />
      </button>
      <button type="button" :title="t('team.workflowCanvasAddNote')" @click="addNode('note')"><StickyNote :size="15" /></button>
      <button type="button" :title="t('team.workflowCanvasAddShape')" @click="addNode('shape')"><Square :size="15" /></button>
      <span class="toolbar-separator" />
      <select v-model="newNodeKind" :aria-label="t('team.workflowCanvasAddNode')">
        <option v-for="kind in nodeKinds" :key="kind" :value="kind">{{ nodeLabel(kind) }}</option>
      </select>
      <button type="button" class="add-node" @click="() => addNode()">
        <Plus :size="14" />
        {{ t('team.workflowCanvasAddNode') }}
      </button>
      <button type="button" :aria-expanded="searchOpen" :title="t('team.workflowCanvasSearch')" @click="searchOpen = !searchOpen"><Search :size="15" /></button>
      <input
        v-if="searchOpen"
        v-model="searchQuery"
        class="graph-search"
        :placeholder="t('team.workflowCanvasSearch')"
        @keydown.enter.prevent="focusSearchResult"
      />
      <button type="button" :disabled="undoStack.length === 0" :title="t('team.workflowCanvasUndo')" @click="undo"><Undo2 :size="15" /></button>
      <button type="button" :disabled="redoStack.length === 0" :title="t('team.workflowCanvasRedo')" @click="redo"><Redo2 :size="15" /></button>
      <span class="toolbar-spacer" />
      <button type="button" :title="t('team.workflowCanvasZoomOut')" @click="zoomOut"><Minus :size="15" /></button>
      <span class="zoom-value">{{ Math.round(viewport.zoom * 100) }}%</span>
      <button type="button" :title="t('team.workflowCanvasZoomIn')" @click="zoomIn"><Plus :size="15" /></button>
      <button type="button" :title="t('team.workflowCanvasFit')" @click="fitView"><Maximize :size="15" /></button>
      <button type="button" :aria-pressed="showMinimap" :title="t('team.workflowCanvasMinimap')" @click="showMinimap = !showMinimap"><MapIcon :size="15" /></button>
    </div>

    <div
      class="graph-stage"
      :class="{ 'pan-tool': tool === 'pan', 'draw-tool': tool === 'draw', 'erase-tool': tool === 'erase' }"
      tabindex="0"
      @pointerdown="onStagePointerDown"
      @keydown="onStageKeydown"
    >
      <svg class="ink-layer" aria-hidden="true">
        <path v-for="stroke in strokes" :key="stroke.id" :d="strokePath(stroke)" :stroke="stroke.color" :stroke-width="stroke.width * viewport.zoom" :data-brush="stroke.brush" />
        <path v-if="activeStroke" :d="strokePath(activeStroke)" :stroke="activeStroke.color" :stroke-width="activeStroke.width * viewport.zoom" />
      </svg>
      <VueFlow
        ref="flowRef"
        v-model:nodes="flowNodes"
        v-model:edges="flowEdges"
        :default-viewport="{ x: 0, y: 0, zoom: 1 }"
        :min-zoom="0.15"
        :max-zoom="2.5"
        :nodes-draggable="tool === 'select'"
        :elements-selectable="tool === 'select'"
        :nodes-connectable="tool === 'select'"
        :delete-key-code="['Backspace', 'Delete']"
        :zoom-on-double-click="false"
        fit-view-on-init
        @connect="onConnect"
        @nodes-change="onGraphChange"
        @edges-change="onGraphChange"
        @move="onMove"
        @pane-click="onPaneClick"
      >
        <template #node-workflow="{ id, data, selected }">
          <div class="workflow-node" :class="[`kind-${data.kind}`, { selected }]">
            <Handle type="target" :position="Position.Left" />
            <div class="node-heading">
              <span class="node-kind">{{ nodeLabel(data.kind) }}</span>
              <button type="button" :aria-label="t('team.workflowCanvasRemoveNode')" @click.stop="removeNode(id)">
                <X :size="13" />
              </button>
            </div>
            <label class="node-name-label">
              <span>{{ t('team.workflowCanvasNodeName') }}</span>
              <input v-model="data.fields.stepName" :placeholder="nodeLabel(data.kind)" @pointerdown.stop />
            </label>
            <label v-if="data.kind === 'agent'" class="node-field">
              <span>{{ t('team.workflowStepTeammate') }}</span>
              <select v-model="data.fields.agentId" @pointerdown.stop>
                <option value="">{{ t('team.workflowStepTeammatePlaceholder') }}</option>
                <option v-for="mate in teammates" :key="mate.id" :value="mate.id">{{ mate.name }}</option>
              </select>
            </label>
            <label v-if="data.kind === 'trigger' && data.fields.trigger === 'schedule'" class="node-field">
              <span>{{ t('team.workflowNodeFieldSchedule') }}</span>
              <select v-model="data.schedule!.kind" @pointerdown.stop>
                <option value="daily">{{ t('team.workflowScheduleFreqDaily') }}</option>
                <option value="weekly">{{ t('team.workflowScheduleFreqWeekly') }}</option>
                <option value="weekdays">{{ t('team.workflowScheduleFreqWeekdays') }}</option>
                <option value="monthly">{{ t('team.workflowScheduleFreqMonthly') }}</option>
              </select>
              <input v-model="data.schedule!.time" type="time" @pointerdown.stop />
            </label>
            <label v-if="data.kind === 'trigger' && data.fields.trigger === 'github'" class="node-field">
              <span>{{ t('team.workflowNodeFieldEvent') }}</span>
              <input v-model="data.fields.event" placeholder="issues.opened" @pointerdown.stop />
            </label>
            <label v-if="fieldOptions(data.kind).length" class="node-field">
              <span>{{ fieldLabel(data.kind) }}</span>
              <select v-model="data.fields[fieldName(data.kind)]" @pointerdown.stop @change="onNodeFieldChange(data)">
                <option v-for="option in fieldOptions(data.kind)" :key="option.value" :value="option.value">{{ option.label }}</option>
              </select>
            </label>
            <label v-else class="node-field">
              <span>{{ fieldLabel(data.kind) }}</span>
              <textarea
                v-model="data.fields[fieldName(data.kind)]"
                :rows="data.kind === 'note' || data.kind === 'text' ? 2 : 3"
                :placeholder="fieldPlaceholder(data.kind)"
                @pointerdown.stop
              />
            </label>
            <label v-if="data.kind === 'output'" class="node-field">
              <span>{{ t('team.workflowNodeFieldMessage') }}</span>
              <textarea v-model="data.fields.message" :placeholder="fieldPlaceholder(data.kind)" @pointerdown.stop />
            </label>
            <label v-for="name in extraFields(data.kind)" :key="name" class="node-field">
              <span>{{ extraFieldLabel(name) }}</span>
              <select
                v-if="data.kind === 'output' && name === 'channelId' && data.fields.target === 'chat-channel'"
                v-model="data.fields[name]"
                @pointerdown.stop
              >
                <option value="">{{ t('team.workflowOutputChannelPlaceholder') }}</option>
                <option v-for="channel in channels" :key="channel.id" :value="channel.id">{{ channel.name }}</option>
              </select>
              <textarea v-else v-model="data.fields[name]" :rows="name === 'system' || name === 'task' ? 3 : 1" @pointerdown.stop />
            </label>
            <template v-if="data.kind === 'condition'">
              <Handle id="yes" type="source" :position="Position.Right" :style="{ top: '35%' }" />
              <Handle id="no" type="source" :position="Position.Right" :style="{ top: '70%' }" />
            </template>
            <Handle v-else type="source" :position="Position.Right" />
            <button
              class="node-resize-handle"
              type="button"
              :aria-label="t('team.workflowCanvasResizeNode')"
              @pointerdown.stop.prevent="startResize(id, $event)"
            />
          </div>
        </template>
        <Background :gap="18" :size="1" pattern-color="var(--border-subtle)" />
        <MiniMap v-if="showMinimap" pannable zoomable />
      </VueFlow>
      <div v-if="flowNodes.length === 0" class="graph-empty">
        <p>{{ t('team.workflowCanvasEmpty') }}</p>
        <button type="button" @click="() => addNode()">{{ t('team.workflowCanvasAddFirstNode') }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Handle,
  MarkerType,
  Position,
  VueFlow,
  type Connection,
  type Edge as FlowEdge,
  type Node as FlowNode,
} from '@vue-flow/core'
import { Background } from '@vue-flow/background'
import { MiniMap } from '@vue-flow/minimap'
import '@vue-flow/core/dist/style.css'
import '@vue-flow/core/dist/theme-default.css'
import {
  Eraser, Hand, Map as MapIcon, Maximize, Minus, MousePointer2, Pencil, Plus, Redo2, Search, Square, StickyNote, Undo2, X,
} from 'lucide-vue-next'
import type { WorkflowFieldValue, WorkflowGraph, WorkflowNodeKind, WorkflowStroke } from '@/shared/channels/team'

interface WorkflowTeammateOption {
  id: string
  name: string
}

interface WorkflowChannelOption {
  id: string
  name: string
}

const props = defineProps<{
  graph: WorkflowGraph
  teammates: WorkflowTeammateOption[]
  channels: WorkflowChannelOption[]
}>()

const emit = defineEmits<{ change: [graph: WorkflowGraph] }>()
const { t } = useI18n()
type NodeData = {
  kind: WorkflowNodeKind
  fields: Record<string, WorkflowFieldValue>
  schedule?: Record<string, WorkflowFieldValue>
}

const nodeKinds: WorkflowNodeKind[] = [
  'trigger', 'prompt', 'agent', 'llm', 'condition', 'approval', 'output', 'image', 'asset', 'text', 'note', 'shape',
]
const flowNodes = ref<FlowNode<NodeData>[]>([])
const flowEdges = ref<FlowEdge[]>([])
const flowRef = ref<InstanceType<typeof VueFlow> | null>(null)
const tool = ref<'select' | 'pan' | 'draw' | 'erase'>('select')
const showMinimap = ref(true)
const newNodeKind = ref<WorkflowNodeKind>('agent')
const searchOpen = ref(false)
const searchQuery = ref('')
const selectedIds = ref(new Set<string>())
const viewport = ref({ x: 0, y: 0, zoom: 1 })
const strokes = ref<WorkflowStroke[]>([])
const activeStroke = ref<WorkflowStroke | null>(null)
const undoStack = ref<string[]>([])
const redoStack = ref<string[]>([])
let saveTimer: ReturnType<typeof setTimeout> | undefined
let historyTimer: ReturnType<typeof setTimeout> | undefined
let lastSavedGraph = ''
let currentHistoryGraph = ''
let nodeSequence = 0
let clipboard: { nodes: FlowNode<NodeData>[]; edges: FlowEdge[] } | null = null
let resizeState: { id: string; x: number; y: number; width: number; height: number } | null = null

function loadGraph(graph: WorkflowGraph): void {
  lastSavedGraph = JSON.stringify(graph)
  currentHistoryGraph = lastSavedGraph
  undoStack.value = []
  redoStack.value = []
  strokes.value = graph.strokes.map((stroke) => ({ ...stroke, points: stroke.points.map((point) => ({ ...point })) }))
  flowNodes.value = graph.nodes.map((node) => ({
    id: node.id,
    type: 'workflow',
    position: { ...node.at },
    data: {
      kind: node.kind,
      fields: { ...node.fields },
      ...(node.schedule ? { schedule: { ...node.schedule } } : node.kind === 'trigger' && node.fields.trigger === 'schedule' ? { schedule: { kind: 'daily', time: '08:00' } } : {}),
    },
    ...(typeof node.size?.width === 'number' ? { width: node.size.width } : {}),
    ...(typeof node.size?.height === 'number' ? { height: node.size.height } : {}),
  }))
  flowEdges.value = graph.edges.map((edge) => ({
    id: edge.id,
    source: edge.from,
    target: edge.to,
    sourceHandle: edge.branch,
    label: edge.branch,
    type: 'smoothstep',
    animated: false,
    markerEnd: { type: MarkerType.ArrowClosed },
    data: { portType: edge.type },
  }))
}

watch(() => props.graph, (graph) => {
  if (JSON.stringify(graph) !== lastSavedGraph) loadGraph(graph)
}, { deep: true, immediate: true })

function serializeGraph(): WorkflowGraph {
  return {
    nodes: flowNodes.value.map((node) => ({
      id: node.id,
      kind: node.data!.kind,
      at: { ...node.position },
      fields: { ...node.data!.fields },
      ...(node.data!.schedule ? { schedule: { ...node.data!.schedule } } : {}),
      ...(typeof node.width === 'number' || typeof node.height === 'number'
        ? { size: {
            ...(typeof node.width === 'number' ? { width: node.width } : {}),
            ...(typeof node.height === 'number' ? { height: node.height } : {}),
          } }
        : {}),
    })),
    edges: flowEdges.value.map((edge) => ({
      id: edge.id,
      from: edge.source,
      to: edge.target,
      type: (edge.data?.portType as WorkflowGraph['edges'][number]['type'] | undefined) ?? 'text',
      ...(edge.sourceHandle === 'yes' || edge.sourceHandle === 'no' ? { branch: edge.sourceHandle } : {}),
    })),
    strokes: strokes.value,
  }
}

function scheduleSave(): void {
  if (saveTimer) clearTimeout(saveTimer)
  saveTimer = setTimeout(() => {
    const graph = serializeGraph()
    lastSavedGraph = JSON.stringify(graph)
    emit('change', graph)
  }, 350)
}

watch([flowNodes, flowEdges, strokes], scheduleSave, { deep: true })
watch([flowNodes, flowEdges, strokes], () => {
  if (historyTimer) clearTimeout(historyTimer)
  historyTimer = setTimeout(recordHistory, 300)
}, { deep: true })

function recordHistory(): void {
  const snapshot = JSON.stringify(serializeGraph())
  if (snapshot === currentHistoryGraph) return
  undoStack.value.push(currentHistoryGraph)
  if (undoStack.value.length > 100) undoStack.value.shift()
  redoStack.value = []
  currentHistoryGraph = snapshot
}

function applySnapshot(snapshot: string): void {
  const graph = JSON.parse(snapshot) as WorkflowGraph
  lastSavedGraph = snapshot
  currentHistoryGraph = snapshot
  flowNodes.value = graph.nodes.map((node) => ({
    id: node.id,
    type: 'workflow',
    position: { ...node.at },
    data: {
      kind: node.kind,
      fields: { ...node.fields },
      ...(node.schedule ? { schedule: { ...node.schedule } } : node.kind === 'trigger' && node.fields.trigger === 'schedule' ? { schedule: { kind: 'daily', time: '08:00' } } : {}),
    },
    ...(typeof node.size?.width === 'number' ? { width: node.size.width } : {}),
    ...(typeof node.size?.height === 'number' ? { height: node.size.height } : {}),
  }))
  flowEdges.value = graph.edges.map((edge) => ({
    id: edge.id,
    source: edge.from,
    target: edge.to,
    sourceHandle: edge.branch,
    label: edge.branch,
    type: 'smoothstep',
    markerEnd: { type: MarkerType.ArrowClosed },
    data: { portType: edge.type },
  }))
  strokes.value = graph.strokes
  emit('change', graph)
}

function undo(): void {
  if (historyTimer) clearTimeout(historyTimer)
  recordHistory()
  const snapshot = undoStack.value.pop()
  if (!snapshot) return
  redoStack.value.push(currentHistoryGraph)
  applySnapshot(snapshot)
}

function redo(): void {
  if (historyTimer) clearTimeout(historyTimer)
  recordHistory()
  const snapshot = redoStack.value.pop()
  if (!snapshot) return
  undoStack.value.push(currentHistoryGraph)
  applySnapshot(snapshot)
}

const defaultFieldName: Record<WorkflowNodeKind, string> = {
  trigger: 'trigger', prompt: 'text', asset: 'fileId', llm: 'prompt', agent: 'task', image: 'media',
  condition: 'rule', approval: 'question', output: 'target', text: 'text', note: 'text', shape: 'text',
}

function fieldName(kind: WorkflowNodeKind): string {
  return defaultFieldName[kind]
}

function nodeLabel(kind: WorkflowNodeKind): string {
  return t(`team.workflowNode${kind[0].toUpperCase()}${kind.slice(1)}`)
}

function fieldLabel(kind: WorkflowNodeKind): string {
  return t(`team.workflowNodeField${fieldName(kind)[0].toUpperCase()}${fieldName(kind).slice(1)}`)
}

function fieldOptions(kind: WorkflowNodeKind): Array<{ value: string; label: string }> {
  if (kind === 'trigger') return [
    { value: 'manual', label: t('team.workflowTriggerManual') },
    { value: 'schedule', label: t('team.workflowTriggerSchedule') },
    { value: 'webhook', label: t('team.workflowTriggerWebhook') },
    { value: 'message', label: t('team.workflowTriggerMessage') },
    { value: 'github', label: t('team.workflowTriggerGitHub') },
    { value: 'discord', label: t('team.workflowTriggerDiscord') },
    { value: 'telegram', label: t('team.workflowTriggerTelegram') },
    { value: 'slack', label: t('team.workflowTriggerSlack') },
    { value: 'channel_mention', label: t('team.workflowTriggerChannelMention') },
    { value: 'run_completion', label: t('team.workflowTriggerRunCompletion') },
    { value: 'external_message', label: t('team.workflowTriggerExternalMessage') },
    { value: 'file_change', label: t('team.workflowTriggerFileChange') },
  ]
  if (kind === 'output') return [
    { value: 'notify', label: t('team.workflowOutputNotify') },
    { value: 'channel', label: t('team.workflowOutputChannel') },
    { value: 'file', label: t('team.workflowOutputFile') },
    { value: 'github', label: t('team.workflowOutputGitHub') },
    { value: 'discord', label: t('team.workflowOutputDiscord') },
    { value: 'telegram', label: t('team.workflowOutputTelegram') },
    { value: 'slack', label: t('team.workflowOutputSlack') },
    { value: 'chat-channel', label: t('team.workflowOutputTeamChannel') },
  ]
  if (kind === 'image') return [
    { value: 'image', label: t('team.workflowImageKindImage') },
    { value: 'video', label: t('team.workflowImageKindVideo') },
  ]
  return []
}

function onNodeFieldChange(data: NodeData): void {
  if (data.kind !== 'trigger') return
  if (data.fields.trigger === 'schedule') data.schedule ??= { kind: 'daily', time: '08:00' }
  else delete data.schedule
}

function extraFields(kind: WorkflowNodeKind): string[] {
  if (kind === 'llm') return ['provider', 'model', 'system', 'effort']
  if (kind === 'condition') return ['provider', 'model']
  if (kind === 'output') return ['action', 'repository', 'item', 'title', 'labels', 'person', 'reason', 'emoji', 'channelId']
  if (kind === 'image') return ['prompt', 'model', 'aspect', 'duration', 'resolution', 'background', 'voice']
  return []
}

function extraFieldLabel(name: string): string {
  return t(`team.workflowNodeField${name[0].toUpperCase()}${name.slice(1)}`)
}

function fieldPlaceholder(kind: WorkflowNodeKind): string {
  return t('team.workflowNodeFieldPlaceholder', { name: fieldLabel(kind) })
}

function addNode(kind = newNodeKind.value, at?: { x: number; y: number }): void {
  const id = crypto.randomUUID()
  nodeSequence += 1
  flowNodes.value.push({
    id,
    type: 'workflow',
    position: at ?? { x: 120 + nodeSequence * 36, y: 120 + nodeSequence * 24 },
    data: {
      kind,
      fields: {
        ...(kind === 'agent' ? { agentId: '' } : {}),
        [fieldName(kind)]: kind === 'trigger' ? 'manual' : kind === 'output' ? 'notify' : kind === 'image' ? 'image' : '',
      },
    },
  })
  scheduleSave()
}

function removeNode(id: string): void {
  flowNodes.value = flowNodes.value.filter((node) => node.id !== id)
  flowEdges.value = flowEdges.value.filter((edge) => edge.source !== id && edge.target !== id)
  scheduleSave()
}

function onConnect(connection: Connection): void {
  if (!connection.source || !connection.target || connection.source === connection.target) return
  const duplicate = flowEdges.value.some((edge) => edge.source === connection.source && edge.target === connection.target && edge.sourceHandle === connection.sourceHandle)
  if (duplicate) return
  const sourceKind = flowNodes.value.find((node) => node.id === connection.source)?.data?.kind
  const portType = sourceKind === 'image' ? 'image' : sourceKind === 'asset' ? 'file' : 'text'
  flowEdges.value.push({
    id: crypto.randomUUID(),
    source: connection.source,
    target: connection.target,
    sourceHandle: connection.sourceHandle,
    type: 'smoothstep',
    markerEnd: { type: MarkerType.ArrowClosed },
    data: { portType },
  })
  scheduleSave()
}

function onGraphChange(): void {
  scheduleSave()
}

function onMove(event: { flowTransform: { x: number; y: number; zoom: number } }): void {
  viewport.value = event.flowTransform
}

function flowPoint(event: PointerEvent | MouseEvent): { x: number; y: number } | null {
  return flowRef.value?.screenToFlowCoordinate({ x: event.clientX, y: event.clientY }) ?? null
}

function onStagePointerDown(event: PointerEvent): void {
  if (event.button !== 0 || !event.target || !(event.target as HTMLElement).closest('.vue-flow__pane')) return
  if (tool.value === 'draw') {
    const point = flowPoint(event)
    if (!point) return
    event.preventDefault()
    activeStroke.value = { id: crypto.randomUUID(), brush: 'pen', color: 'var(--accent-primary)', width: 2.5, points: [point] }
    window.addEventListener('pointermove', onDrawMove)
    window.addEventListener('pointerup', finishDraw, { once: true })
    window.addEventListener('pointercancel', finishDraw, { once: true })
  } else if (tool.value === 'erase') {
    eraseAt(event)
    window.addEventListener('pointermove', eraseAt)
    window.addEventListener('pointerup', finishErase, { once: true })
    window.addEventListener('pointercancel', finishErase, { once: true })
  }
}

function onDrawMove(event: PointerEvent): void {
  const point = flowPoint(event)
  if (point && activeStroke.value) activeStroke.value.points.push(point)
}

function finishDraw(): void {
  window.removeEventListener('pointermove', onDrawMove)
  if (activeStroke.value && activeStroke.value.points.length > 1) strokes.value.push(activeStroke.value)
  activeStroke.value = null
  scheduleSave()
}

function eraseAt(event: PointerEvent): void {
  const point = flowPoint(event)
  if (!point) return
  const radius = 18 / viewport.value.zoom
  strokes.value = strokes.value.filter((stroke) =>
    !stroke.points.some((candidate) => Math.hypot(candidate.x - point.x, candidate.y - point.y) <= radius),
  )
}

function finishErase(): void {
  window.removeEventListener('pointermove', eraseAt)
  scheduleSave()
}

function strokePath(stroke: WorkflowStroke): string {
  return stroke.points.map((point, index) => {
    const x = viewport.value.x + point.x * viewport.value.zoom
    const y = viewport.value.y + point.y * viewport.value.zoom
    return `${index === 0 ? 'M' : 'L'} ${x} ${y}`
  }).join(' ')
}

function startResize(id: string, event: PointerEvent): void {
  const node = flowNodes.value.find((item) => item.id === id)
  if (!node) return
  resizeState = {
    id,
    x: event.clientX,
    y: event.clientY,
    width: typeof node.width === 'number' ? node.width : 320,
    height: typeof node.height === 'number' ? node.height : 220,
  }
  window.addEventListener('pointermove', resizeNode)
  window.addEventListener('pointerup', finishResize, { once: true })
  window.addEventListener('pointercancel', finishResize, { once: true })
}

function resizeNode(event: PointerEvent): void {
  if (!resizeState) return
  const node = flowNodes.value.find((item) => item.id === resizeState?.id)
  if (!node || !resizeState) return
  node.width = Math.min(700, Math.max(240, resizeState.width + (event.clientX - resizeState.x) / viewport.value.zoom))
  node.height = Math.min(900, Math.max(140, resizeState.height + (event.clientY - resizeState.y) / viewport.value.zoom))
}

function finishResize(): void {
  window.removeEventListener('pointermove', resizeNode)
  resizeState = null
  scheduleSave()
}

function focusSearchResult(): void {
  const query = searchQuery.value.trim().toLocaleLowerCase()
  if (!query) return
  const node = flowNodes.value.find((item) =>
    `${item.data?.fields.stepName ?? ''} ${Object.values(item.data?.fields ?? {}).join(' ')}`
      .toLocaleLowerCase().includes(query),
  )
  if (!node) return
  selectedIds.value = new Set([node.id])
  flowRef.value?.addSelectedNodes([node as never])
  void flowRef.value?.fitView({ nodes: [node.id], padding: 0.4 })
}

function onStageKeydown(event: KeyboardEvent): void {
  const target = event.target as HTMLElement
  if (target.closest('input, textarea, select, [contenteditable="true"]')) return
  const modifier = event.ctrlKey || event.metaKey
  const key = event.key.toLowerCase()
  if (modifier && key === 'z') {
    event.preventDefault()
    if (event.shiftKey) redo()
    else undo()
    return
  }
  if (modifier && key === 'y') {
    event.preventDefault()
    redo()
    return
  }
  if (modifier && key === 'a') {
    event.preventDefault()
    selectedIds.value = new Set(flowNodes.value.map((node) => node.id))
    flowRef.value?.addSelectedNodes(flowNodes.value as never[])
    return
  }
  if (modifier && (key === 'c' || key === 'x')) {
    const selected = flowNodes.value.filter((node) => selectedIds.value.has(node.id))
    if (!selected.length) return
    event.preventDefault()
    clipboard = {
      nodes: selected.map((node) => JSON.parse(JSON.stringify(node)) as FlowNode<NodeData>),
      edges: flowEdges.value.filter((edge) => selected.some((node) => node.id === edge.source) && selected.some((node) => node.id === edge.target))
        .map((edge) => JSON.parse(JSON.stringify(edge)) as FlowEdge),
    }
    if (key === 'x') for (const node of selected) removeNode(node.id)
    return
  }
  if (modifier && key === 'v' && clipboard) {
    event.preventDefault()
    pasteSelection()
    return
  }
  if (event.key === 'Escape') tool.value = 'select'
}

function pasteSelection(): void {
  if (!clipboard) return
  const replacements = new Map(clipboard.nodes.map((node) => [node.id, crypto.randomUUID()]))
  selectedIds.value = new Set()
  for (const node of clipboard.nodes) {
    const pasted = {
      ...node,
      id: replacements.get(node.id)!,
      position: { x: node.position.x + 48, y: node.position.y + 48 },
      data: node.data ? JSON.parse(JSON.stringify(node.data)) as NodeData : { kind: 'agent' as const, fields: {} },
    }
    selectedIds.value.add(pasted.id)
    flowNodes.value.push(pasted as FlowNode<NodeData>)
  }
  for (const edge of clipboard.edges) {
    flowEdges.value.push({ ...edge, id: crypto.randomUUID(), source: replacements.get(edge.source)!, target: replacements.get(edge.target)! })
  }
  scheduleSave()
}

function onPaneClick(event: MouseEvent): void {
  if (event.detail < 2) return
  const point = flowRef.value?.screenToFlowCoordinate({ x: event.clientX, y: event.clientY })
  if (point) addNode(newNodeKind.value, point)
}

function zoomIn(): void {
  void flowRef.value?.zoomIn()
}

function zoomOut(): void {
  void flowRef.value?.zoomOut()
}

function fitView(): void {
  void flowRef.value?.fitView()
}

onBeforeUnmount(() => {
  if (historyTimer) clearTimeout(historyTimer)
  window.removeEventListener('pointermove', onDrawMove)
  window.removeEventListener('pointermove', eraseAt)
  window.removeEventListener('pointermove', resizeNode)
  window.removeEventListener('pointerup', finishDraw)
  window.removeEventListener('pointerup', finishErase)
  window.removeEventListener('pointerup', finishResize)
  if (saveTimer) {
    clearTimeout(saveTimer)
    emit('change', serializeGraph())
  }
})
</script>

<style scoped lang="scss">
.graph-editor {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 480px;
  overflow: hidden;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-primary);
}

.graph-toolbar {
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 4px;
  min-height: 40px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-secondary);

  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    min-width: 28px;
    height: 28px;
    padding: 0 7px;
    border: 0;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-secondary);
    cursor: pointer;

    &:hover,
    &[aria-pressed='true'] {
      background: var(--bg-hover);
      color: var(--text-primary);
    }
  }

  .add-node {
    border: 1px solid var(--border-default);
    background: var(--bg-elevated);
  }

  select {
    max-width: 145px;
    height: 28px;
    padding: 0 6px;
    border: 1px solid var(--border-default);
    border-radius: var(--radius-sm);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font: inherit;
    font-size: 12px;
  }

  input.graph-search {
    width: 130px;
    height: 26px;
    padding: 0 7px;
    border: 1px solid var(--border-default);
    border-radius: var(--radius-sm);
    background: var(--bg-primary);
    color: var(--text-primary);
    font: inherit;
    font-size: 12px;
  }
}

.toolbar-separator {
  width: 1px;
  height: 20px;
  margin: 0 4px;
  background: var(--border-subtle);
}

.toolbar-spacer { flex: 1; }
.zoom-value { min-width: 42px; color: var(--text-secondary); font-size: 11px; text-align: center; }

.graph-stage {
  position: relative;
  flex: 1;
  min-height: 0;

  &.pan-tool :deep(.vue-flow__pane) { cursor: grab; }
  &.draw-tool :deep(.vue-flow__pane) { cursor: crosshair; }
  &.erase-tool :deep(.vue-flow__pane) { cursor: cell; }
}

.graph-stage :deep(.vue-flow) { width: 100%; height: 100%; }

.ink-layer {
  position: absolute;
  z-index: 6;
  inset: 0;
  width: 100%;
  height: 100%;
  overflow: visible;
  pointer-events: none;

  path {
    fill: none;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
}

.workflow-node {
  min-width: 260px;
  max-width: 340px;
  padding: 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  color: var(--text-primary);
  box-shadow: 0 5px 18px color-mix(in srgb, var(--text-primary) 8%, transparent);

  &.selected { outline: 2px solid var(--accent-primary); outline-offset: 1px; }
  &.kind-trigger { border-color: color-mix(in srgb, var(--warning) 55%, var(--border-default)); }
  &.kind-agent, &.kind-llm { border-color: color-mix(in srgb, var(--success) 50%, var(--border-default)); }
  &.kind-output { border-color: color-mix(in srgb, var(--info) 50%, var(--border-default)); }

  :deep(.vue-flow__handle) {
    width: 10px;
    height: 10px;
    border: 2px solid var(--bg-elevated);
    background: var(--accent-primary);
  }
}

.node-heading { display: flex; justify-content: space-between; align-items: center; margin-bottom: 7px; }
.node-kind { color: var(--text-secondary); font-size: 11px; font-weight: 600; }
.node-heading button { display: inline-grid; place-items: center; width: 22px; height: 22px; border: 0; border-radius: 4px; background: transparent; color: var(--text-muted); cursor: pointer; }
.node-heading button:hover { background: var(--bg-hover); color: var(--text-primary); }
.node-resize-handle {
  position: absolute;
  right: 2px;
  bottom: 2px;
  width: 12px;
  height: 12px;
  border: 0;
  border-radius: 2px;
  background: linear-gradient(135deg, transparent 45%, var(--text-muted) 48%, var(--text-muted) 55%, transparent 58%);
  cursor: nwse-resize;
  opacity: 0;
}
.workflow-node:hover .node-resize-handle,
.workflow-node.selected .node-resize-handle { opacity: .75; }
.node-field, .node-name-label { display: flex; flex-direction: column; gap: 4px; margin-top: 7px; color: var(--text-secondary); font-size: 11px; }
.node-field textarea, .node-field select, .node-name-label input { width: 100%; box-sizing: border-box; padding: 6px 8px; border: 1px solid var(--border-subtle); border-radius: var(--radius-sm); background: var(--bg-primary); color: var(--text-primary); font: inherit; font-size: 12px; }
.node-field textarea { resize: vertical; min-height: 54px; }
.node-empty { padding: 7px 9px; color: var(--text-muted); }
.graph-empty { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; color: var(--text-secondary); pointer-events: none; }
.graph-empty p { margin: 0; }
.graph-empty button { padding: 7px 12px; border: 1px solid var(--border-default); border-radius: var(--radius-sm); background: var(--bg-elevated); color: var(--text-primary); cursor: pointer; pointer-events: auto; }

@media (max-width: 700px) {
  .graph-toolbar { flex-wrap: wrap; }
  .graph-toolbar select { flex: 1; max-width: none; }
}
</style>
