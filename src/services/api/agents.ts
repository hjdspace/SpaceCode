import { electronAPI } from './_context'
import type { AgentDef } from '../../../electron/skills/agentsService'

export interface AgentListItem {
  agentType: string
  description: string
  source: string
  model?: string
  color?: string
}

/** agents:scanLibrary / agents:getInstalled 响应 — 主进程 AgentDef 全量清单 */
export interface AgentLibraryPayload {
  agents: AgentDef[]
}

export const agents = {
  listAgents: (cwd?: string): Promise<AgentListItem[]> => {
    if (electronAPI?.claudeCode?.listAgents) {
      return electronAPI.claudeCode.listAgents(cwd)
    }
    return Promise.resolve([])
  },
  scanLibrary: (cwd?: string): Promise<AgentLibraryPayload> =>
    // type-assertion: electronAPI 面向 IPC 透传声明为 unknown，主进程返回 { agents: AgentDef[] }
    (electronAPI?.agents?.scanLibrary(cwd) || Promise.resolve({ agents: [] })) as Promise<AgentLibraryPayload>,
  getInstalled: (cwd?: string): Promise<AgentLibraryPayload> =>
    (electronAPI?.agents?.getInstalled(cwd) || Promise.resolve({ agents: [] })) as Promise<AgentLibraryPayload>,
  install: (name: string, scope: string, cwd?: string): Promise<void> =>
    electronAPI?.agents?.install(name, scope, cwd) || Promise.resolve(),
  uninstall: (name: string, scope: string, cwd?: string): Promise<void> =>
    electronAPI?.agents?.uninstall(name, scope, cwd) || Promise.resolve(),
  saveCustom: (agentName: string, content: string): Promise<{ success: boolean; path: string }> =>
    electronAPI?.agents?.saveCustom(agentName, content) || Promise.reject('Agents API not available'),
}
