import { describe, it, expect } from 'vitest'
import { searchTeam, isSearchEmpty } from '../teamSearch'
import type {
  TeammateSummary,
  ChannelSidebarItem,
  WorkflowSummary,
} from '@/shared/channels/team'
import { EMPTY_WORKFLOW_GRAPH } from '@/shared/channels/team'

// ── 工厂函数：最小可用的测试数据 ──────────────────────────────────────────

function makeTeammate(overrides: Partial<TeammateSummary> = {}): TeammateSummary {
  return {
    id: 'tm-1',
    teamId: 'team-1',
    name: 'Scout',
    title: 'Signals',
    instructions: '',
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    reasoningEffort: 'high',
    avatarSeed: 'scout',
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
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    ...overrides,
  }
}

function makeChannelItem(overrides: Partial<ChannelSidebarItem> = {}): ChannelSidebarItem {
  return {
    channel: {
      id: 'ch-1',
      teamId: 'team-1',
      name: 'general',
      purpose: 'General chat',
      directories: [],
      archivedAt: null,
      createdAt: '2025-01-01T00:00:00Z',
      updatedAt: '2025-01-01T00:00:00Z',
    },
    members: [],
    lastMessage: null,
    unreadCount: 0,
    ...overrides,
  }
}

function makeWorkflow(overrides: Partial<WorkflowSummary> = {}): WorkflowSummary {
  return {
    id: 'wf-1',
    teamId: 'team-1',
    name: 'Release pipeline',
    state: 'active',
    steps: [],
    graph: EMPTY_WORKFLOW_GRAPH,
    createdAt: '2025-01-01T00:00:00Z',
    updatedAt: '2025-01-01T00:00:00Z',
    ...overrides,
  }
}

describe('searchTeam', () => {
  it('returns empty results for empty query', () => {
    const results = searchTeam('', [makeTeammate()], [makeChannelItem()], [makeWorkflow()])
    expect(results.teammates).toHaveLength(0)
    expect(results.channels).toHaveLength(0)
    expect(results.workflows).toHaveLength(0)
    expect(isSearchEmpty(results)).toBe(true)
  })

  it('returns empty results for whitespace-only query', () => {
    const results = searchTeam('   ', [makeTeammate()], [makeChannelItem()], [makeWorkflow()])
    expect(isSearchEmpty(results)).toBe(true)
  })

  it('matches teammate by name (case-insensitive)', () => {
    const results = searchTeam(
      'scout',
      [makeTeammate()],
      [],
      [],
    )
    expect(results.teammates).toHaveLength(1)
    expect(results.teammates[0].id).toBe('tm-1')
    expect(results.teammates[0].label).toBe('Scout')
    expect(isSearchEmpty(results)).toBe(false)
  })

  it('matches teammate by title', () => {
    const results = searchTeam(
      'signals',
      [makeTeammate()],
      [],
      [],
    )
    expect(results.teammates).toHaveLength(1)
    expect(results.teammates[0].subLabel).toBe('Signals')
  })

  it('matches channel by name', () => {
    const results = searchTeam(
      'general',
      [],
      [makeChannelItem()],
      [],
    )
    expect(results.channels).toHaveLength(1)
    expect(results.channels[0].id).toBe('ch-1')
    expect(results.channels[0].label).toBe('general')
  })

  it('matches channel by purpose', () => {
    const results = searchTeam(
      'chat',
      [],
      [makeChannelItem()],
      [],
    )
    expect(results.channels).toHaveLength(1)
  })

  it('matches workflow by name', () => {
    const results = searchTeam(
      'release',
      [],
      [],
      [makeWorkflow()],
    )
    expect(results.workflows).toHaveLength(1)
    expect(results.workflows[0].id).toBe('wf-1')
    expect(results.workflows[0].label).toBe('Release pipeline')
  })

  it('returns results across all categories simultaneously', () => {
    const teammates = [
      makeTeammate({ id: 'tm-a', name: 'Alice' }),
      makeTeammate({ id: 'tm-b', name: 'Bob' }),
    ]
    const channels = [
      makeChannelItem({
        channel: {
          id: 'ch-a',
          teamId: 'team-1',
          name: 'alice-channel',
          purpose: '',
          directories: [],
          archivedAt: null,
          createdAt: '',
          updatedAt: '',
        },
      }),
    ]
    const workflows = [
      makeWorkflow({ id: 'wf-a', name: 'Alice workflow' }),
    ]
    const results = searchTeam('alice', teammates, channels, workflows)
    expect(results.teammates).toHaveLength(1)
    expect(results.teammates[0].id).toBe('tm-a')
    expect(results.channels).toHaveLength(1)
    expect(results.channels[0].id).toBe('ch-a')
    expect(results.workflows).toHaveLength(1)
    expect(results.workflows[0].id).toBe('wf-a')
  })

  it('excludes archived teammates', () => {
    const archived = makeTeammate({ id: 'tm-archived', name: 'Scout', archivedAt: '2025-01-01' })
    const results = searchTeam('scout', [archived], [], [])
    expect(results.teammates).toHaveLength(0)
  })

  it('excludes archived channels', () => {
    const archived = makeChannelItem({
      channel: {
        id: 'ch-archived',
        teamId: 'team-1',
        name: 'general',
        purpose: '',
        directories: [],
        archivedAt: '2025-01-01',
        createdAt: '',
        updatedAt: '',
      },
    })
    const results = searchTeam('general', [], [archived], [])
    expect(results.channels).toHaveLength(0)
  })

  it('returns empty when no match', () => {
    const results = searchTeam(
      'nonexistent',
      [makeTeammate()],
      [makeChannelItem()],
      [makeWorkflow()],
    )
    expect(isSearchEmpty(results)).toBe(true)
  })
})
