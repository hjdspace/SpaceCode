/**
 * 团队 store 的布局投影应用与布局命令（PA-06 #135）：
 *
 * 1. 投影事件里的 layout 随 seq 守卫应用；迟到旧投影整包丢弃。
 * 2. 布局命令成功后立即应用返回的布局（revision 单调），失败返回错误载荷且布局不变。
 * 3. 过期 revision 的命令响应不会回滚已应用的布局。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const H = vi.hoisted(() => ({
  listeners: [] as Array<(event: Record<string, unknown>) => void>,
  command: null as ((command: Record<string, unknown>) => Promise<unknown>) | null,
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    team: {
      state: vi.fn(async () => ({
        ok: true as const,
        value: {
          seq: 1,
          asOf: 0,
          teams: [],
          teammates: [],
          layout: { revision: 0, groups: [], memberAssignments: {}, memberOrder: [] },
        },
      })),
      onProjection: vi.fn((listener: (event: Record<string, unknown>) => void) => {
        H.listeners.push(listener)
        return () => {
          H.listeners = H.listeners.filter((entry) => entry !== listener)
        }
      }),
      command: vi.fn((command: Record<string, unknown>) => H.command?.(command)),
    },
  },
}))

import { useTeamStore } from '../team'

function group(id: string, name: string, parentId: string | null) {
  return { id, name, parentId }
}

const LAUNCH_LAYOUT = {
  revision: 2,
  groups: [group('grp-1', 'Launch', null)],
  memberAssignments: {},
  memberOrder: [],
}

function emit(event: Record<string, unknown>): void {
  H.listeners.forEach((notify) => notify(event))
}

beforeEach(() => {
  setActivePinia(createPinia())
  H.listeners = []
  H.command = null
  vi.clearAllMocks()
})

describe('team store layout projection', () => {
  it('applies the layout from a projection event', async () => {
    const store = useTeamStore()
    await store.ensureLoaded()

    emit({
      reason: 'changed',
      seq: 2,
      asOf: 1,
      teams: [],
      teammates: [],
      layout: LAUNCH_LAYOUT,
    })

    expect(store.layout.groups).toEqual([group('grp-1', 'Launch', null)])
    expect(store.layout.revision).toBe(2)
  })

  it('drops a whole stale projection and keeps newer layout', async () => {
    const store = useTeamStore()
    await store.ensureLoaded()

    emit({ reason: 'changed', seq: 2, asOf: 1, teams: [], teammates: [], layout: LAUNCH_LAYOUT })
    // 迟到的旧投影：seq 更低，整包丢弃
    emit({
      reason: 'changed',
      seq: 1,
      asOf: 1,
      teams: [],
      teammates: [],
      layout: { revision: 1, groups: [group('grp-0', 'Old', null)], memberAssignments: {}, memberOrder: [] },
    })

    expect(store.layout.groups).toEqual([group('grp-1', 'Launch', null)])
  })
})

describe('team store layout commands', () => {
  it('applies the returned layout when a command succeeds', async () => {
    const store = useTeamStore()
    await store.ensureLoaded()

    H.command = vi.fn(async () => ({ ok: true, value: LAUNCH_LAYOUT }))
    const error = await store.createGroup('Launch', null)

    expect(error).toBeNull()
    expect(H.command).toHaveBeenCalledWith({
      type: 'team.layout.createGroup',
      name: 'Launch',
      parentId: null,
    })
    expect(store.layout.groups).toEqual([group('grp-1', 'Launch', null)])
  })

  it('returns the error payload and keeps the old layout when a command fails', async () => {
    const store = useTeamStore()
    await store.ensureLoaded()

    emit({ reason: 'changed', seq: 2, asOf: 1, teams: [], teammates: [], layout: LAUNCH_LAYOUT })

    H.command = vi.fn(async () => ({
      ok: false,
      error: { code: 'invalidGroupName', category: 'refused', i18nKey: 'team.errors.invalidGroupName', params: {}, known: true },
    }))
    const error = await store.renameGroup('grp-1', '')

    expect(error).toMatchObject({ code: 'invalidGroupName' })
    expect(store.layout.revision).toBe(2)
  })

  it('ignores a stale revision from an out-of-order command response', async () => {
    const store = useTeamStore()
    await store.ensureLoaded()

    emit({ reason: 'changed', seq: 2, asOf: 1, teams: [], teammates: [], layout: LAUNCH_LAYOUT })
    // 过期响应：revision 更低
    H.command = vi.fn(async () => ({
      ok: true,
      value: { revision: 1, groups: [group('grp-0', 'Old', null)], memberAssignments: {}, memberOrder: [] },
    }))
    await store.moveMember('tm-1', null)

    expect(store.layout.groups).toEqual([group('grp-1', 'Launch', null)])
  })

  it('moves a member and passes the anchor through', async () => {
    const store = useTeamStore()
    await store.ensureLoaded()

    H.command = vi.fn(async () => ({ ok: true, value: LAUNCH_LAYOUT }))
    await store.moveMember('tm-1', 'grp-1', 'tm-2')

    expect(H.command).toHaveBeenCalledWith({
      type: 'team.layout.moveMember',
      memberId: 'tm-1',
      groupId: 'grp-1',
      beforeMemberId: 'tm-2',
    })
  })
})
