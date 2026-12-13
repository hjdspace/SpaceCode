/**
 * 团队投影 store（PA-05 #134）：Renderer 只消费投影，不接触数据库。
 *
 * 只断言外部可观察行为：ensureLoaded 拉快照、projection 事件全量应用（增删改后
 * 侧边栏实时更新）、不可用信封降级为空列表、重复调用不重复订阅。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const H = vi.hoisted(() => ({
  listeners: [] as Array<(event: Record<string, unknown>) => void>,
  stateResult: {
    ok: true,
    value: { seq: 1, asOf: 0, teams: [], teammates: [] as Array<Record<string, unknown>> },
  } as
    | {
        ok: true
        value: {
          seq: number
          asOf: number
          teams: unknown[]
          teammates: Array<Record<string, unknown>>
          dmUnread?: Record<string, number>
          automation?: Record<string, unknown>
        }
      }
    | { ok: false; error: { code: string; category: string; i18nKey: string; params: Record<string, unknown>; known: boolean } },
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    team: {
      state: vi.fn(async () => H.stateResult),
      command: vi.fn(),
      onProjection: vi.fn((listener: (event: Record<string, unknown>) => void) => {
        H.listeners.push(listener)
        return () => {
          H.listeners = H.listeners.filter((entry) => entry !== listener)
        }
      }),
    },
  },
}))

import { api } from '@/services/electronAPI'
import { useTeamStore } from '@/stores/team'

function teammate(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    teamId: 'team-default',
    name: `Agent ${id}`,
    title: '',
    instructions: '',
    provider: '',
    model: 'm',
    reasoningEffort: 'high',
    avatarSeed: `teammate:${id}`,
    avatarHue: null,
    avatarColor: null,
    avatarUrl: null,
    directoryBindings: [],
    skills: [],
    mcpServers: [],
    permissionProfile: 'default',
    status: 'idle',
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  H.listeners = []
  H.stateResult = {
    ok: true as const,
    value: { seq: 1, asOf: 0, teams: [], teammates: [] },
  }
  vi.clearAllMocks()
})

describe('team store projection', () => {
  it('loads the snapshot into teammates on ensureLoaded', async () => {
    H.stateResult = {
      ok: true as const,
      value: {
        seq: 1,
        asOf: 0,
        teams: [],
        teammates: [teammate('tm-1'), teammate('tm-2')],
      },
    }
    const store = useTeamStore()

    await store.ensureLoaded()

    expect(store.teammates.map((entry) => entry.id)).toEqual(['tm-1', 'tm-2'])
    expect(store.teammateById('tm-2')?.name).toBe('Agent tm-2')
    expect(api.team.state).toHaveBeenCalledTimes(1)
  })

  it('applies projection events so CRUD updates the roster in place', async () => {
    const store = useTeamStore()
    await store.ensureLoaded()

    // 服务端 publish：新增队友后的投影事件（全量状态）
    H.listeners.forEach((notify) =>
      notify({ reason: 'changed', seq: 2, asOf: 1, teams: [], teammates: [teammate('tm-1'), teammate('tm-2')] }),
    )
    expect(store.teammates).toHaveLength(2)

    // 归档队友后：剩余队友仍在名单里
    H.listeners.forEach((notify) =>
      notify({
        reason: 'changed',
        seq: 3,
        asOf: 2,
        teams: [],
        teammates: [teammate('tm-1'), teammate('tm-2', { archivedAt: '2026-12-02T00:00:00.000Z' })],
      }),
    )
    expect(store.teammates.map((entry) => entry.id)).toEqual(['tm-1', 'tm-2'])
    expect(store.teammateById('tm-2')?.archivedAt).toBe('2026-12-02T00:00:00.000Z')
  })

  it('本地脚本开关随投影一起应用，setAutomation 成功后立即落到本地状态', async () => {
    H.stateResult = {
      ok: true as const,
      value: {
        seq: 1,
        asOf: 0,
        teams: [],
        teammates: [teammate('tm-1')],
        automation: { 'tm-1': { enabled: true, runsPerHour: 5 } },
      },
    }
    const store = useTeamStore()
    await store.ensureLoaded()
    expect(store.automationOf('tm-1')).toEqual({ enabled: true, runsPerHour: 5 })
    expect(store.automationOf('tm-2')).toBeNull()

    // 投影事件把另一个队友打开：旧值不应残留
    H.listeners.forEach((notify) =>
      notify({
        reason: 'changed',
        seq: 2,
        asOf: 1,
        teams: [],
        teammates: [teammate('tm-1')],
        automation: {},
      }),
    )
    expect(store.automationOf('tm-1')).toBeNull()

    vi.mocked(api.team.command).mockResolvedValue({
      ok: true,
      value: { enabled: true, runsPerHour: 30 },
    })
    const error = await store.setAutomation('tm-1', true)

    expect(error).toBeNull()
    expect(api.team.command).toHaveBeenCalledWith({
      type: 'team.automation.set',
      teammateId: 'tm-1',
      enabled: true,
    })
    expect(store.automationOf('tm-1')).toEqual({ enabled: true, runsPerHour: 30 })
  })

  it('keeps an empty roster when the state envelope reports unavailable', async () => {
    H.stateResult = {
      ok: false as const,
      error: { code: 'unavailable', category: 'unavailable', i18nKey: 'team.errors.unavailable', params: {}, known: true },
    }
    const store = useTeamStore()

    await expect(store.ensureLoaded()).resolves.toBeUndefined()
    expect(store.teammates).toEqual([])
  })

  it('subscribes only once across repeated ensureLoaded calls', async () => {
    const store = useTeamStore()
    await store.ensureLoaded()
    await store.ensureLoaded()
    await store.ensureLoaded()

    expect(api.team.onProjection).toHaveBeenCalledTimes(1)
    expect(api.team.state).toHaveBeenCalledTimes(1)
  })

  it('ignores stale projection events that arrive below the applied seq', async () => {
    const store = useTeamStore()
    H.stateResult = {
      ok: true as const,
      value: { seq: 5, asOf: 0, teams: [], teammates: [teammate('tm-1')] },
    }
    await store.ensureLoaded()

    // 迟到的低 seq 投影（乱序到达）不得把名单回滚到旧状态
    H.listeners.forEach((notify) =>
      notify({ reason: 'changed', seq: 3, asOf: 1, teams: [], teammates: [] }),
    )
    expect(store.teammates.map((entry) => entry.id)).toEqual(['tm-1'])

    H.listeners.forEach((notify) =>
      notify({ reason: 'changed', seq: 6, asOf: 2, teams: [], teammates: [teammate('tm-1'), teammate('tm-2')] }),
    )
    expect(store.teammates).toHaveLength(2)
  })

  it('does not cache a failed load and retries on the next ensureLoaded', async () => {
    ;(api.team.state as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('ipc down'))
    const store = useTeamStore()

    await expect(store.ensureLoaded()).resolves.toBeUndefined()
    expect(store.teammates).toEqual([])

    // 瞬时故障后再次挂载要能重试，而不是永远空名单
    await store.ensureLoaded()
    expect(api.team.state).toHaveBeenCalledTimes(2)
  })
})
