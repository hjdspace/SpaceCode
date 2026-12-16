/**
 * 工作流定义 store（#163 接线）。
 *
 * 只负责「定义」的读写：列表、创建、编辑（线性步骤）、启停、删除。
 * 运行态在 `stores/workflowRun`（PA-23），两边都经 team 门面的命令入口，
 * Renderer 不直接接触 SQLite。
 */
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import { api } from '@/services/electronAPI'
import type {
  TeamErrorPayload,
  WorkflowGraph,
  WorkflowStepDraft,
  WorkflowSummary,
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

/**
 * 送进 IPC 前剥掉 Vue 的响应式 Proxy：contextBridge 的结构化克隆遇到 Proxy
 * 会直接抛 “An object could not be cloned”。graph 只含 JSON 可表示的值。
 */
function toPlainGraph(graph: WorkflowGraph): WorkflowGraph {
  return JSON.parse(JSON.stringify(graph)) as WorkflowGraph
}

export const useTeamWorkflowStore = defineStore('teamWorkflow', () => {
  const workflows = ref<WorkflowSummary[]>([])
  const selectedId = ref<string | null>(null)
  const loading = ref(false)
  const lastError = ref<TeamErrorPayload | null>(null)

  const selected = computed(() =>
    workflows.value.find((workflow) => workflow.id === selectedId.value) ?? null)

  function select(workflowId: string | null): void {
    selectedId.value = workflowId
  }

  /** 拉取当前团队的全部工作流。 */
  async function load(): Promise<void> {
    try {
      const result = await api.team.command({ type: 'team.workflow.list' })
      if (result.ok) {
        workflows.value = result.value as WorkflowSummary[]
        // 选中的工作流被删掉（或首次加载）时落到第一条，避免详情区空转
        if (!workflows.value.some((workflow) => workflow.id === selectedId.value)) {
          selectedId.value = workflows.value[0]?.id ?? null
        }
      } else {
        lastError.value = result.error
      }
    } catch (err) {
      console.warn('[teamWorkflow] load failed:', err)
      lastError.value = unknownError()
    }
  }

  /** 创建工作流；成功后返回新定义。 */
  async function create(
    name: string,
    steps: WorkflowStepDraft[],
    graph?: WorkflowGraph,
  ): Promise<WorkflowSummary | null> {
    loading.value = true
    lastError.value = null
    try {
      const result = await api.team.command({
        type: 'team.workflow.create',
        name,
        ...(graph ? { graph: toPlainGraph(graph) } : { steps }),
      })
      if (!result.ok) {
        lastError.value = result.error
        return null
      }
      const workflow = result.value as WorkflowSummary
      await load()
      selectedId.value = workflow.id
      return workflow
    } catch (err) {
      console.warn('[teamWorkflow] create failed:', err)
      lastError.value = unknownError()
      return null
    } finally {
      loading.value = false
    }
  }

  /** 编辑工作流（名称与步骤整体替换）。 */
  async function update(
    workflowId: string,
    patch: { name?: string; steps?: WorkflowStepDraft[]; graph?: WorkflowGraph },
  ): Promise<WorkflowSummary | null> {
    loading.value = true
    lastError.value = null
    try {
      const result = await api.team.command({
        type: 'team.workflow.update',
        workflowId,
        name: patch.name,
        steps: patch.steps,
        graph: patch.graph ? toPlainGraph(patch.graph) : undefined,
      })
      if (!result.ok) {
        lastError.value = result.error
        return null
      }
      const workflow = result.value as WorkflowSummary
      const index = workflows.value.findIndex((item) => item.id === workflowId)
      if (index >= 0) workflows.value[index] = workflow
      return workflow
    } catch (err) {
      console.warn('[teamWorkflow] update failed:', err)
      lastError.value = unknownError()
      return null
    } finally {
      loading.value = false
    }
  }

  /** 启停工作流。 */
  async function setState(workflowId: string, state: 'active' | 'paused'): Promise<boolean> {
    loading.value = true
    lastError.value = null
    try {
      const result = await api.team.command({
        type: 'team.workflow.setState',
        workflowId,
        state,
      })
      if (!result.ok) {
        lastError.value = result.error
        return false
      }
      const workflow = result.value as WorkflowSummary
      const index = workflows.value.findIndex((item) => item.id === workflowId)
      if (index >= 0) workflows.value[index] = workflow
      return true
    } catch (err) {
      console.warn('[teamWorkflow] setState failed:', err)
      lastError.value = unknownError()
      return false
    } finally {
      loading.value = false
    }
  }

  /** 删除工作流。 */
  async function remove(workflowId: string): Promise<boolean> {
    loading.value = true
    lastError.value = null
    try {
      const result = await api.team.command({
        type: 'team.workflow.delete',
        workflowId,
      })
      if (!result.ok) {
        lastError.value = result.error
        return false
      }
      await load()
      return true
    } catch (err) {
      console.warn('[teamWorkflow] remove failed:', err)
      lastError.value = unknownError()
      return false
    } finally {
      loading.value = false
    }
  }

  function clearError(): void {
    lastError.value = null
  }

  return {
    workflows,
    selectedId,
    selected,
    loading,
    lastError,
    select,
    load,
    create,
    update,
    setState,
    remove,
    clearError,
  }
})
