// @vitest-environment node
/**
 * 团队服务门面（PA-03 #132）：命令进、投影出。
 *
 * 测试只打门面的公开行为：空状态查询、健康检查、稳定错误码、投影事件带 seq。
 * 不直连数据库断言内部实现；后续 ticket 的队友/频道/工作流命令都挂在这一层。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService } from '../service'
import { TeamDomainError, type TeamErrorCode } from '../errors'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-service-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return db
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

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('createTeamService', () => {
  it('returns an empty state projection for a freshly initialized database', () => {
    const service = createTeamService({
      db: makeDatabase(),
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    })

    const state = service.state()

    expect(state.seq).toBe(0)
    expect(state.teams).toEqual([])
    expect(state.asOf).toBe(Date.parse('2026-01-01T00:00:00.000Z'))
  })

  it('lists persisted teams in the state projection', () => {
    const db = makeDatabase()
    db.connection
      .prepare('INSERT INTO teams(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('team-1', 'Product Team', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')
    const service = createTeamService({ db })

    expect(service.state().teams).toEqual([
      {
        id: 'team-1',
        name: 'Product Team',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-02T00:00:00.000Z',
      },
    ])
  })

  it('rejects an invalid teamId with a stable error code', () => {
    const service = createTeamService({ db: makeDatabase() })

    expectTeamError(() => service.state(''), 'invalidTeamId')
    expectTeamError(() => service.state('x'.repeat(129)), 'invalidTeamId')
    expectTeamError(() => service.state(42 as unknown as string), 'invalidTeamId')
  })

  it('rejects a teamId that is not in the database', () => {
    const service = createTeamService({ db: makeDatabase() })

    expectTeamError(() => service.state('missing-team'), 'teamNotFound')
  })

  it('reports database health through the facade', () => {
    const db = makeDatabase()
    const service = createTeamService({ db })

    const health = service.health()

    expect(health.ok).toBe(true)
    expect(health.databasePath).toBe(db.path)
    expect(health.schemaVersion).toBe(db.schemaVersion)
    expect(health.journalMode).toBe('wal')
    expect(health.foreignKeys).toBe(true)
    expect(health.writable).toBe(true)
    expect(health.lastBackupPath).toBeNull()
    expect(health.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('maps a closed database to a stable databaseUnavailable code', () => {
    const db = makeDatabase()
    const service = createTeamService({ db })
    db.close()

    expectTeamError(() => service.state(), 'databaseUnavailable')
    expectTeamError(() => service.health(), 'databaseUnavailable')
  })

  it('dispatches typed commands and rejects unknown command types', () => {
    const service = createTeamService({ db: makeDatabase() })

    const state = service.execute({ type: 'team.state' })
    const health = service.execute({ type: 'team.health' })

    expect(state).toMatchObject({ seq: 0, teams: [] })
    expect(health).toMatchObject({ ok: true })

    expectTeamError(() => service.execute({ type: 'team.nope' }), 'unknownCommand')
    expectTeamError(() => service.execute({ type: '' }), 'invalidCommand')
    expectTeamError(() => service.execute(null), 'invalidCommand')
  })

  it('emits a projection snapshot on subscribe and a new seq after publish', () => {
    const service = createTeamService({ db: makeDatabase() })
    const received: Array<{ seq: number; reason: string }> = []

    const unsubscribe = service.subscribe((event) => received.push(event))

    expect(received).toHaveLength(1)
    expect(received[0].seq).toBe(0)
    expect(received[0].reason).toBe('snapshot')

    const published = service.publish('changed')

    expect(published.seq).toBe(1)
    expect(received).toHaveLength(2)
    expect(received[1]).toMatchObject({ seq: 1, reason: 'changed' })

    unsubscribe()
    service.publish('changed')
    expect(received).toHaveLength(2)
  })
})
