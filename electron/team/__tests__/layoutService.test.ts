// @vitest-environment node
/**
 * 团队侧边栏分组布局（PA-06 #135）。
 *
 * 测试只打团队服务门面：命令进、投影出。断言分组结构、归属与顺序在
 * 持久化后重读不变，以及快照损坏时回退默认布局。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService, type TeamService } from '../service'
import { TeamDomainError, type TeamErrorCode } from '../errors'
import type { TeamSidebarLayout } from '@/shared/channels/team'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-layout-'))
  tempDirs.push(dir)
  return dir
}

function openDatabase(userDataDir: string): TeamDatabase {
  const db = openTeamDatabase({ userDataDir })
  openDatabases.push(db)
  return db
}

function makeService(options?: {
  db?: TeamDatabase
  now?: () => Date
  newTeammateId?: () => string
  newGroupId?: () => string
}): TeamService {
  return createTeamService({
    db: options?.db ?? openDatabase(makeTempDir()),
    now: options?.now,
    newTeammateId: options?.newTeammateId,
    newGroupId: options?.newGroupId,
  })
}

function expectTeamError(run: () => unknown, code: TeamErrorCode): TeamDomainError {
  try {
    run()
  } catch (err) {
    expect(err).toBeInstanceOf(TeamDomainError)
    const teamError = err as TeamDomainError
    expect(teamError.code).toBe(code)
    return teamError
  }
  throw new Error(`expected TeamDomainError(${code})`)
}

describe('team layout: create group', () => {
  it('creates a root group, projects it in state, and survives a restart', () => {
    const dir = makeTempDir()
    const first = openDatabase(dir)
    const service = makeService({ db: first, newGroupId: () => 'grp-1' })

    const layout = service.execute({
      type: 'team.layout.createGroup',
      name: 'Launch',
    }) as TeamSidebarLayout

    expect(layout.groups).toEqual([{ id: 'grp-1', name: 'Launch', parentId: null }])
    expect(layout.revision).toBe(1)
    expect(layout.memberAssignments).toEqual({})
    expect(layout.memberOrder).toEqual([])

    expect(service.state().layout).toMatchObject({ revision: 1 })

    first.close()
    const resumed = createTeamService({ db: openDatabase(dir) })
    expect(resumed.state().layout.groups).toEqual([
      { id: 'grp-1', name: 'Launch', parentId: null },
    ])
  })

  it('projects an empty default layout before any group exists', () => {
    const service = makeService()
    expect(service.state().layout).toEqual({
      revision: 0,
      groups: [],
      memberAssignments: {},
      memberOrder: [],
    })
  })
})

describe('team layout: nesting', () => {
  it('creates nested groups up to the depth limit and rejects one level deeper', () => {
    const ids = ['grp-1', 'grp-2', 'grp-3', 'grp-4']
    const service = makeService({
      newGroupId: () => ids.shift() ?? 'grp-x',
    })

    service.execute({ type: 'team.layout.createGroup', name: 'Level 1' })
    service.execute({ type: 'team.layout.createGroup', name: 'Level 2', parentId: 'grp-1' })
    const level3 = service.execute({
      type: 'team.layout.createGroup',
      name: 'Level 3',
      parentId: 'grp-2',
    }) as TeamSidebarLayout
    expect(level3.groups).toEqual([
      { id: 'grp-1', name: 'Level 1', parentId: null },
      { id: 'grp-2', name: 'Level 2', parentId: 'grp-1' },
      { id: 'grp-3', name: 'Level 3', parentId: 'grp-2' },
    ])

    expectTeamError(
      () => service.execute({ type: 'team.layout.createGroup', name: 'Level 4', parentId: 'grp-3' }),
      'groupDepthExceeded',
    )
  })

  it('rejects an unknown parent group', () => {
    const service = makeService()
    expectTeamError(
      () =>
        service.execute({ type: 'team.layout.createGroup', name: 'Launch', parentId: 'nope' }),
      'groupNotFound',
    )
  })
})

describe('team layout: group name validation', () => {
  const NAME_CASES: Array<[unknown, TeamErrorCode]> = [
    ['', 'invalidGroupName'],
    ['   ', 'invalidGroupName'],
    ['x'.repeat(41), 'invalidGroupName'],
    [42, 'invalidGroupName'],
    [undefined, 'invalidGroupName'],
  ]

  it.each(NAME_CASES)('rejects invalid name %j with %s', (name, code) => {
    const service = makeService()
    expectTeamError(
      () => service.execute({ type: 'team.layout.createGroup', name }),
      code,
    )
  })

  it('rejects duplicate names case-insensitively on create and rename, trims on save', () => {
    const service = makeService({ newGroupId: () => 'grp-1' })
    service.execute({ type: 'team.layout.createGroup', name: 'Launch' })

    expectTeamError(
      () => service.execute({ type: 'team.layout.createGroup', name: 'launch' }),
      'invalidGroupName',
    )
    expectTeamError(
      () => service.execute({ type: 'team.layout.createGroup', name: ' LAUNCH ' }),
      'invalidGroupName',
    )

    const renamed = service.execute({
      type: 'team.layout.renameGroup',
      groupId: 'grp-1',
      name: '  Launch Pad  ',
    }) as TeamSidebarLayout
    expect(renamed.groups).toEqual([
      { id: 'grp-1', name: 'Launch Pad', parentId: null },
    ])
    expect(renamed.revision).toBe(2)
  })

  it('rename rejects unknown group and lets a group keep its own name', () => {
    const service = makeService({ newGroupId: () => 'grp-1' })
    service.execute({ type: 'team.layout.createGroup', name: 'Launch' })

    expectTeamError(
      () => service.execute({ type: 'team.layout.renameGroup', groupId: 'nope', name: 'X' }),
      'groupNotFound',
    )
    // 重命名成自己（哪怕大小写不同）不算重名
    const layout = service.execute({
      type: 'team.layout.renameGroup',
      groupId: 'grp-1',
      name: 'launch',
    }) as TeamSidebarLayout
    expect(layout.groups).toEqual([{ id: 'grp-1', name: 'launch', parentId: null }])
  })
})

describe('team layout: delete group', () => {
  /** Launch(1) / Research(2) / Rivals(3, 在 Research 下) / Deep(4, 在 Rivals 下) + Scout(tm-1) / Forge(tm-2)。 */
  function makeNestedService(): TeamService {
    const groupIds = ['grp-1', 'grp-2', 'grp-3', 'grp-4']
    const teammateIds = ['tm-1', 'tm-2']
    const service = makeService({
      newGroupId: () => groupIds.shift() ?? 'grp-x',
      newTeammateId: () => teammateIds.shift() ?? 'tm-x',
    })
    for (const [name, parentId] of [
      ['Launch', null],
      ['Research', null],
      ['Rivals', 'grp-2'],
      ['Deep', 'grp-3'],
    ] as Array<[string, string | null]>) {
      service.execute({ type: 'team.layout.createGroup', name, parentId })
    }
    for (const name of ['Scout', 'Forge']) {
      service.execute({
        type: 'team.teammate.create',
        teammate: { name, model: 'claude-sonnet-4-20250514' },
      })
    }
    return service
  }

  it('re-parents child groups and members to the deleted group parent', () => {
    const service = makeNestedService()
    service.execute({ type: 'team.layout.moveMember', memberId: 'tm-1', groupId: 'grp-3' })
    service.execute({ type: 'team.layout.moveMember', memberId: 'tm-2', groupId: 'grp-4' })

    const layout = service.execute({
      type: 'team.layout.deleteGroup',
      groupId: 'grp-3',
    }) as TeamSidebarLayout

    // Rivals 删除后：子分组 Deep 上移到 Research；成员 tm-1 归到 Research
    expect(layout.groups).toEqual([
      { id: 'grp-1', name: 'Launch', parentId: null },
      { id: 'grp-2', name: 'Research', parentId: null },
      { id: 'grp-4', name: 'Deep', parentId: 'grp-2' },
    ])
    expect(layout.memberAssignments).toEqual({ 'tm-1': 'grp-2', 'tm-2': 'grp-4' })
    expect(layout.revision).toBeGreaterThan(0)
  })

  it('deleting a top-level group moves members back to ungrouped', () => {
    const service = makeNestedService()
    service.execute({ type: 'team.layout.moveMember', memberId: 'tm-1', groupId: 'grp-1' })

    const layout = service.execute({
      type: 'team.layout.deleteGroup',
      groupId: 'grp-1',
    }) as TeamSidebarLayout

    expect(layout.memberAssignments).toEqual({})
  })

  it('rejects deleting an unknown group', () => {
    const service = makeService()
    expectTeamError(
      () => service.execute({ type: 'team.layout.deleteGroup', groupId: 'nope' }),
      'groupNotFound',
    )
  })
})

describe('team layout: move member', () => {
  function makeServiceWithMembers(): TeamService {
    const teammateIds = ['tm-1', 'tm-2', 'tm-3']
    const groupIds = ['grp-1', 'grp-2']
    const service = makeService({
      newTeammateId: () => teammateIds.shift() ?? 'tm-x',
      newGroupId: () => groupIds.shift() ?? 'grp-x',
    })
    for (const name of ['Scout', 'Forge', 'Atlas']) {
      service.execute({
        type: 'team.teammate.create',
        teammate: { name, model: 'claude-sonnet-4-20250514' },
      })
    }
    service.execute({ type: 'team.layout.createGroup', name: 'Launch' })
    service.execute({ type: 'team.layout.createGroup', name: 'Research' })
    return service
  }

  it('assigns members to groups and orders them inside a group', () => {
    const service = makeServiceWithMembers()
    service.execute({ type: 'team.layout.moveMember', memberId: 'tm-1', groupId: 'grp-1' })
    service.execute({ type: 'team.layout.moveMember', memberId: 'tm-2', groupId: 'grp-1' })

    let layout = service.state().layout
    expect(layout.memberAssignments).toEqual({ 'tm-1': 'grp-1', 'tm-2': 'grp-1' })
    // tm-3 不在任何组 → 不出现在 assignments
    expect(layout.memberAssignments['tm-3']).toBeUndefined()
    // 未指定插入位置 → 追加到全局末尾；组内渲染顺序 Scout, Forge
    expect(layout.memberOrder).toEqual(['tm-3', 'tm-1', 'tm-2'])

    // 跨组拖拽到锚点前：Atlas 插到 Forge 前（同组锚点）
    layout = service.execute({
      type: 'team.layout.moveMember',
      memberId: 'tm-3',
      groupId: 'grp-1',
      beforeMemberId: 'tm-2',
    }) as typeof layout
    expect(layout.memberOrder).toEqual(['tm-1', 'tm-3', 'tm-2'])
    expect(layout.memberAssignments).toEqual({
      'tm-1': 'grp-1',
      'tm-2': 'grp-1',
      'tm-3': 'grp-1',
    })

    // 移回未分组：成员顺序保持全局数组语义（追加到末尾）
    layout = service.execute({
      type: 'team.layout.moveMember',
      memberId: 'tm-1',
      groupId: null,
    }) as typeof layout
    expect(layout.memberAssignments).toEqual({
      'tm-2': 'grp-1',
      'tm-3': 'grp-1',
    })
    expect(layout.memberOrder).toEqual(['tm-3', 'tm-2', 'tm-1'])
  })

  it('rejects unknown member, unknown group, and cross-group anchor', () => {
    const service = makeServiceWithMembers()
    service.execute({ type: 'team.layout.moveMember', memberId: 'tm-1', groupId: 'grp-1' })

    expectTeamError(
      () => service.execute({ type: 'team.layout.moveMember', memberId: 'nope', groupId: 'grp-1' }),
      'teammateNotFound',
    )
    expectTeamError(
      () => service.execute({ type: 'team.layout.moveMember', memberId: 'tm-1', groupId: 'nope' }),
      'groupNotFound',
    )
    // 锚点不在目标分组 → 插入位置无意义
    expectTeamError(
      () =>
        service.execute({
          type: 'team.layout.moveMember',
          memberId: 'tm-2',
          groupId: 'grp-2',
          beforeMemberId: 'tm-1',
        }),
      'invalidLayout',
    )
  })

  it('allows channels to be grouped with teammates', () => {
    const service = makeServiceWithMembers()
    const channel = service.execute({
      type: 'team.channel.create',
      name: 'dev-team',
    }) as { id: string }

    const layout = service.execute({
      type: 'team.layout.moveMember',
      memberId: channel.id,
      groupId: 'grp-1',
    }) as TeamSidebarLayout

    expect(layout.memberAssignments[channel.id]).toBe('grp-1')
    expect(layout.memberOrder).toContain(channel.id)
  })

  it('keeps group membership across a restart', () => {
    const dir = makeTempDir()
    const first = openDatabase(dir)
    const teammateIds = ['tm-1']
    const service = makeService({
      db: first,
      newTeammateId: () => teammateIds.shift() ?? 'tm-x',
      newGroupId: () => 'grp-1',
    })
    service.execute({
      type: 'team.teammate.create',
      teammate: { name: 'Scout', model: 'claude-sonnet-4-20250514' },
    })
    service.execute({ type: 'team.layout.createGroup', name: 'Launch' })
    service.execute({ type: 'team.layout.moveMember', memberId: 'tm-1', groupId: 'grp-1' })

    first.close()
    const resumed = createTeamService({ db: openDatabase(dir) })
    expect(resumed.state().layout.memberAssignments).toEqual({ 'tm-1': 'grp-1' })
  })
})

describe('team layout: move group', () => {
  function makeServiceWithGroups(): TeamService {
    const groupIds = ['grp-1', 'grp-2', 'grp-3', 'grp-4']
    const service = makeService({
      newGroupId: () => groupIds.shift() ?? 'grp-x',
    })
    for (const [name, parentId] of [
      ['Launch', null],
      ['Research', null],
      ['Rivals', 'grp-2'],
      ['Deep', 'grp-3'],
    ] as Array<[string, string | null]>) {
      service.execute({ type: 'team.layout.createGroup', name, parentId })
    }
    return service
  }

  it('re-parents a group and keeps sibling order at the end', () => {
    const service = makeServiceWithGroups()
    const layout = service.execute({
      type: 'team.layout.moveGroup',
      groupId: 'grp-1',
      parentId: 'grp-2',
    }) as TeamSidebarLayout
    expect(layout.groups).toEqual([
      { id: 'grp-2', name: 'Research', parentId: null },
      { id: 'grp-3', name: 'Rivals', parentId: 'grp-2' },
      { id: 'grp-4', name: 'Deep', parentId: 'grp-3' },
      { id: 'grp-1', name: 'Launch', parentId: 'grp-2' },
    ])
  })

  it('moves a group back to top level', () => {
    const service = makeServiceWithGroups()
    const layout = service.execute({
      type: 'team.layout.moveGroup',
      groupId: 'grp-3',
      parentId: null,
    }) as TeamSidebarLayout
    expect(layout.groups).toEqual([
      { id: 'grp-1', name: 'Launch', parentId: null },
      { id: 'grp-2', name: 'Research', parentId: null },
      { id: 'grp-4', name: 'Deep', parentId: 'grp-3' },
      { id: 'grp-3', name: 'Rivals', parentId: null },
    ])
  })

  it('rejects moving a group into its own descendant', () => {
    const service = makeServiceWithGroups()
    expectTeamError(
      () =>
        service.execute({ type: 'team.layout.moveGroup', groupId: 'grp-2', parentId: 'grp-4' }),
      'invalidLayout',
    )
    expectTeamError(
      () =>
        service.execute({ type: 'team.layout.moveGroup', groupId: 'grp-2', parentId: 'grp-3' }),
      'invalidLayout',
    )
    expectTeamError(
      () => service.execute({ type: 'team.layout.moveGroup', groupId: 'grp-2', parentId: 'grp-2' }),
      'invalidLayout',
    )
  })

  it('rejects moves that would exceed the depth limit', () => {
    const service = makeServiceWithGroups()
    // grp-1 深度为 1；挂到 Deep（深度 3）下 → 2 层子树 > 剩余 1 层
    expectTeamError(
      () =>
        service.execute({ type: 'team.layout.moveGroup', groupId: 'grp-1', parentId: 'grp-4' }),
      'groupDepthExceeded',
    )
  })
})

describe('team layout: corruption fallback and healing', () => {
  it('falls back to the default layout when the stored snapshot is garbage', () => {
    const dir = makeTempDir()
    const db = openDatabase(dir)
    db.connection
      .prepare('INSERT INTO team_layout(team_id, snapshot_json, updated_at) VALUES (?, ?, ?)')
      .run('team-default', 'not json at all{{', '2026-12-01T00:00:00.000Z')

    const service = createTeamService({ db })
    expect(service.state().layout).toEqual(defaultLayoutShape())
  })

  it('falls back when the stored version is from the future', () => {
    const dir = makeTempDir()
    const db = openDatabase(dir)
    db.connection
      .prepare('INSERT INTO team_layout(team_id, snapshot_json, updated_at) VALUES (?, ?, ?)')
      .run(
        'team-default',
        JSON.stringify({ version: 99, revision: 5, groups: [], memberAssignments: {}, memberOrder: [] }),
        '2026-12-01T00:00:00.000Z',
      )

    const service = createTeamService({ db })
    expect(service.state().layout).toEqual(defaultLayoutShape())
  })

  it('heals dangling parents, dangling assignments, and stale member order', () => {
    const dir = makeTempDir()
    const db = openDatabase(dir)
    const teammateIds = ['tm-1', 'tm-2']
    const service = createTeamService({
      db,
      newTeammateId: () => teammateIds.shift() ?? 'tm-x',
    })
    for (const name of ['Scout', 'Forge']) {
      service.execute({
        type: 'team.teammate.create',
        teammate: { name, model: 'claude-sonnet-4-20250514' },
      })
    }
    db.connection
      .prepare('INSERT OR REPLACE INTO team_layout(team_id, snapshot_json, updated_at) VALUES (?, ?, ?)')
      .run(
        'team-default',
        JSON.stringify({
          version: 1,
          revision: 3,
          groups: [
            { id: 'grp-1', name: 'Launch', parentId: 'gone' },
            { id: 'grp-2', name: 'Research', parentId: 'grp-1' },
          ],
          memberAssignments: { 'tm-1': 'grp-2', 'tm-2': 'grp-gone', tm_ghost: 'grp-1' },
          memberOrder: ['tm-2', 'tm-1'],
        }),
        '2026-12-01T00:00:00.000Z',
      )

    const layout = service.state().layout
    expect(layout.groups).toEqual([
      { id: 'grp-1', name: 'Launch', parentId: null },
      { id: 'grp-2', name: 'Research', parentId: 'grp-1' },
    ])
    expect(layout.memberAssignments).toEqual({ 'tm-1': 'grp-2' })
    // 已知成员缺失的顺序项按创建顺序补齐
    expect(layout.memberOrder).toEqual(['tm-2', 'tm-1'])
  })

  it('re-parents an over-deep chain so the result respects the depth limit', () => {
    const dir = makeTempDir()
    const db = openDatabase(dir)
    db.connection
      .prepare('INSERT INTO team_layout(team_id, snapshot_json, updated_at) VALUES (?, ?, ?)')
      .run(
        'team-default',
        JSON.stringify({
          version: 1,
          revision: 3,
          groups: [
            { id: 'grp-1', name: 'L1', parentId: null },
            { id: 'grp-2', name: 'L2', parentId: 'grp-1' },
            { id: 'grp-3', name: 'L3', parentId: 'grp-2' },
            // 深度 4：超上限，应重挂到深度 2 的祖先（grp-2）下
            { id: 'grp-4', name: 'L4', parentId: 'grp-3' },
          ],
          memberAssignments: {},
          memberOrder: [],
        }),
        '2026-12-01T00:00:00.000Z',
      )

    const service = createTeamService({ db })
    const layout = service.state().layout
    expect(layout.groups).toEqual([
      { id: 'grp-1', name: 'L1', parentId: null },
      { id: 'grp-2', name: 'L2', parentId: 'grp-1' },
      { id: 'grp-3', name: 'L3', parentId: 'grp-2' },
      { id: 'grp-4', name: 'L4', parentId: 'grp-2' },
    ])
  })

  it('breaks mutual parent cycles by promoting cycle members to top level', () => {
    const dir = makeTempDir()
    const db = openDatabase(dir)
    db.connection
      .prepare('INSERT INTO team_layout(team_id, snapshot_json, updated_at) VALUES (?, ?, ?)')
      .run(
        'team-default',
        JSON.stringify({
          version: 1,
          revision: 3,
          groups: [
            // grp-1 ↔ grp-2 互为父子；grp-3 挂在环外但指向环上
            { id: 'grp-1', name: 'A', parentId: 'grp-2' },
            { id: 'grp-2', name: 'B', parentId: 'grp-1' },
            { id: 'grp-3', name: 'C', parentId: 'grp-2' },
          ],
          memberAssignments: {},
          memberOrder: [],
        }),
        '2026-12-01T00:00:00.000Z',
      )

    const service = createTeamService({ db })
    const byId = new Map(service.state().layout.groups.map((g) => [g.id, g]))
    const depthOf = (id: string): number => {
      let depth = 0
      let cursor = byId.get(id)
      const visited = new Set<string>()
      while (cursor && cursor.parentId !== null && !visited.has(cursor.parentId)) {
        visited.add(cursor.id)
        depth += 1
        cursor = byId.get(cursor.parentId)
      }
      return depth + 1
    }
    // 环上的成员被提升为顶层（parent 为 null），环外的 grp-3 保持挂载且深度合法
    const groups = service.state().layout.groups
    expect(groups.find((g) => g.id === 'grp-1')?.parentId).toBeNull()
    expect(groups.find((g) => g.id === 'grp-2')?.parentId).toBeNull()
    for (const group of groups) {
      expect(depthOf(group.id)).toBeLessThanOrEqual(3)
    }
  })

  it('appends new teammates to member order by creation time', () => {
    const service = makeService({
      newGroupId: () => 'grp-1',
    })
    service.execute({ type: 'team.layout.createGroup', name: 'Launch' })
    const first = service.execute({
      type: 'team.teammate.create',
      teammate: { name: 'Scout', model: 'claude-sonnet-4-20250514' },
    }) as { id: string }
    const layout = service.state().layout
    expect(layout.memberOrder).toEqual([first.id])
  })
})

function defaultLayoutShape() {
  return { revision: 0, groups: [], memberAssignments: {}, memberOrder: [] }
}

