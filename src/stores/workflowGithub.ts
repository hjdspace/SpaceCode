import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '@/services/electronAPI'
import type { WorkflowGithubState } from '@/shared/channels/team'

export const useWorkflowGithubStore = defineStore('workflowGithub', () => {
  const state = ref<WorkflowGithubState>({
    connected: false,
    login: null,
    repositories: [],
    userCode: null,
    verificationUri: null,
    expiresAt: null,
    error: null,
  })
  const loading = ref(false)

  async function load(): Promise<void> {
    const result = await api.team.commandAsync({ type: 'team.workflow.github.status' })
    if (result.ok) state.value = result.value as WorkflowGithubState
  }

  async function connect(): Promise<void> {
    loading.value = true
    try {
      const result = await api.team.commandAsync({ type: 'team.workflow.github.start' })
      if (result.ok) state.value = result.value as WorkflowGithubState
      else state.value = { ...state.value, error: result.error.code }
    } catch (error) {
      state.value = { ...state.value, error: error instanceof Error ? error.message : String(error) }
    } finally {
      loading.value = false
    }
  }

  async function disconnect(): Promise<void> {
    const result = await api.team.commandAsync({ type: 'team.workflow.github.disconnect' })
    if (result.ok) state.value = result.value as WorkflowGithubState
  }

  async function refreshStatus(): Promise<void> {
    const result = await api.team.commandAsync({ type: 'team.workflow.github.status' })
    if (result.ok) state.value = result.value as WorkflowGithubState
  }

  async function latestEvent(repository: string, event?: string): Promise<string> {
    const result = await api.team.commandAsync({ type: 'team.workflow.github.latestEvent', repository, event })
    if (!result.ok) throw new Error(result.error.code)
    return result.value as string
  }

  return { state, loading, load, connect, disconnect, refreshStatus, latestEvent }
})
