/**
 * 队友侧边栏按投影状态优先级排序（#161）。
 *
 * 等待 > 工作中 > 未读 > 空闲；同优先级保持布局顺序，布局外的成员按既有
 * 约定排在同优先级最前。
 */
import { describe, expect, it } from 'vitest'
import {
  SIDEBAR_STATE_PRIORITY,
  sortTeammatesBySidebarStatePriority,
  teammateSidebarStatePriority,
} from '@/lib/teammateStatusOrder'
import type { TeammateSidebarState } from '@/lib/teammateStatusProjection'
import type { TeammateSummary } from '@/shared/channels/team'

function teammate(id: string): TeammateSummary {
  return {
    id,
    teamId: 'team-default',
    name: id,
    title: '',
    instructions: '',
    provider: 'anthropic',
    model: 'sonnet',
    reasoningEffort: 'high',
    avatarSeed: id,
    avatarHue: null,
    avatarColor: null,
    avatarUrl: null,
    avatarShape: null,
    avatarFace: null,
    directoryBindings: [],
    skills: [],
    mcpServers: [],
    permissionProfile: 'default',
    status: 'idle',
    archivedAt: null,
    createdAt: '2026-12-10T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
  }
}

const states: Record<string, TeammateSidebarState> = {
  idle: { kind: 'idle' },
  working: { kind: 'working' },
  waiting: { kind: 'waiting', reason: 'approval', detail: null },
  unread: { kind: 'unread', count: 3 },
}

describe('teammateSidebarStatePriority', () => {
  it('固定优先级 waiting < working < unread < idle', () => {
    expect(teammateSidebarStatePriority(states.waiting))
      .toBeLessThan(teammateSidebarStatePriority(states.working))
    expect(teammateSidebarStatePriority(states.working))
      .toBeLessThan(teammateSidebarStatePriority(states.unread))
    expect(teammateSidebarStatePriority(states.unread))
      .toBeLessThan(teammateSidebarStatePriority(states.idle))
    expect(new Set(Object.values(SIDEBAR_STATE_PRIORITY)).size).toBe(4)
  })
})

describe('sortTeammatesBySidebarStatePriority', () => {
  it('按状态优先级排序，同优先级保持布局顺序', () => {
    const members = [teammate('idle-1'), teammate('waiting-1'), teammate('working-1'), teammate('idle-2')]
    const layoutOrder = ['idle-1', 'waiting-1', 'working-1', 'idle-2']
    const byId: Record<string, TeammateSidebarState> = {
      'idle-1': states.idle,
      'waiting-1': states.waiting,
      'working-1': states.working,
      'idle-2': states.unread,
    }

    const sorted = sortTeammatesBySidebarStatePriority(
      members,
      layoutOrder,
      (member) => byId[member.id],
    )

    expect(sorted.map((member) => member.id)).toEqual([
      'waiting-1',
      'working-1',
      'idle-2',
      'idle-1',
    ])
  })

  it('同状态返回布局顺序；布局外的成员排在同优先级最前（既有约定）', () => {
    const members = [teammate('tm-b'), teammate('tm-a'), teammate('tm-new')]
    const layoutOrder = ['tm-a', 'tm-b']

    const sorted = sortTeammatesBySidebarStatePriority(
      members,
      layoutOrder,
      () => states.idle,
    )

    expect(sorted.map((member) => member.id)).toEqual(['tm-new', 'tm-a', 'tm-b'])
  })
})
