/**
 * 工作流定义的 IPC 边界：graph 来源于画布上的响应式 Proxy，直接把 Proxy 交给
 * contextBridge 的结构化克隆会抛 “An object could not be cloned”。
 * 这里模拟跨进程克隆，要求 store 送进去的参数可克隆且内容不变。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'

const H = vi.hoisted(() => ({
  commands: [] as Array<Record<string, unknown>>,
  reply: null as Record<string, unknown> | null,
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    team: {
      command: vi.fn((command: Record<string, unknown>) => {
        // 与 contextBridge 一致：不接受 Proxy
        structuredClone(command)
        H.commands.push(command)
        return Promise.resolve(
          command.type === 'team.workflow.list' ? { ok: true, value: [SUMMARY] } : H.reply,
        )
      }),
    },
  },
}))

import { useTeamWorkflowStore } from '../teamWorkflow'
import type { WorkflowGraph } from '@/shared/channels/team'

function graph(): WorkflowGraph {
  return {
    nodes: [{
      id: 'start',
      kind: 'trigger',
      at: { x: 0, y: 0 },
      fields: { trigger: 'manual', stepName: 'Start' },
    }],
    edges: [],
    strokes: [{
      id: 's1',
      brush: 'pen',
      color: 'var(--accent-primary)',
      width: 2.5,
      points: [{ x: 1, y: 2 }],
    }],
  }
}

const SUMMARY = {
  id: 'wf-1',
  teamId: 'team-1',
  name: 'Workflow',
  state: 'paused' as const,
  steps: [],
  graph: graph(),
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
}

beforeEach(() => {
  setActivePinia(createPinia())
  H.commands = []
  H.reply = { ok: true, value: SUMMARY }
})

describe('teamWorkflow store IPC payloads', () => {
  it('update 送出的 graph 可被结构化克隆（剥离响应式 Proxy）', async () => {
    const store = useTeamWorkflowStore()
    const result = await store.update('wf-1', { graph: reactive(graph()) })

    expect(store.lastError).toBeNull()
    expect(result).not.toBeNull()
    expect(H.commands[0].graph).toEqual(graph())
  })

  it('create 送出的 graph 可被结构化克隆（剥离响应式 Proxy）', async () => {
    const store = useTeamWorkflowStore()
    const created = await store.create('Workflow', [], reactive(graph()))

    expect(store.lastError).toBeNull()
    expect(created).not.toBeNull()
    expect(H.commands[0].graph).toEqual(graph())
  })
})
