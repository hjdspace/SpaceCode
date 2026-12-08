// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import Database from 'better-sqlite3'
import { existsSync, mkdtempSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  TEAM_MIGRATIONS,
  TEAM_SCHEMA_VERSION,
  TeamDatabaseError,
  formatTeamDatabaseErrorDetail,
  openTeamDatabase,
  teamDatabasePath,
  type TeamDatabaseErrorCode,
} from '../database'

const tempDirs: string[] = []

function makeUserDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-db-'))
  tempDirs.push(dir)
  return dir
}

function expectTeamError(run: () => unknown, code: TeamDatabaseErrorCode): TeamDatabaseError {
  try {
    run()
  } catch (err) {
    expect(err).toBeInstanceOf(TeamDatabaseError)
    const teamError = err as TeamDatabaseError
    expect(teamError.code).toBe(code)
    return teamError
  }
  throw new Error(`expected TeamDatabaseError(${code})`)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('openTeamDatabase', () => {
  it('creates schema_version and teams on an empty database', () => {
    const userDataDir = makeUserDataDir()
    const now = () => new Date('2026-01-01T00:00:00.000Z')
    const db = openTeamDatabase({ userDataDir, now })

    expect(TEAM_SCHEMA_VERSION).toBeGreaterThanOrEqual(1)
    expect(db.schemaVersion).toBe(TEAM_SCHEMA_VERSION)
    expect(db.listTables()).toEqual(expect.arrayContaining(['schema_version', 'teams']))

    const row = db.connection
      .prepare('SELECT version, applied_at FROM schema_version WHERE id = 1')
      .get() as { version: number; applied_at: string }
    expect(row.version).toBe(TEAM_SCHEMA_VERSION)
    expect(row.applied_at).toBe('2026-01-01T00:00:00.000Z')

    const health = db.health()
    expect(health.ok).toBe(true)
    expect(health.schemaVersion).toBe(TEAM_SCHEMA_VERSION)
    expect(health.journalMode).toBe('wal')
    expect(health.foreignKeys).toBe(true)
    expect(health.writable).toBe(true)
    expect(existsSync(teamDatabasePath(userDataDir))).toBe(true)
    db.close()
  })

  it('creates only schema_version and teams in the PA-01 migration', () => {
    const userDataDir = makeUserDataDir()
    const db = openTeamDatabase({
      userDataDir,
      migrations: TEAM_MIGRATIONS.slice(0, 1),
    })
    expect(db.schemaVersion).toBe(1)
    expect(db.listTables()).toEqual(['schema_version', 'teams'])
    db.close()
  })

  it('does not migrate again when the database is reopened', () => {
    const userDataDir = makeUserDataDir()
    const first = openTeamDatabase({
      userDataDir,
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    })
    first.connection
      .prepare('INSERT INTO teams(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('team-1', 'Team One', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    first.close()

    const second = openTeamDatabase({
      userDataDir,
      now: () => new Date('2026-02-02T00:00:00.000Z'),
    })
    const row = second.connection
      .prepare('SELECT version, applied_at FROM schema_version WHERE id = 1')
      .get() as { version: number; applied_at: string }
    expect(row.version).toBe(TEAM_SCHEMA_VERSION)
    expect(row.applied_at).toBe('2026-01-01T00:00:00.000Z')
    expect(second.count('teams')).toBe(1)
    second.close()
  })

  it('refuses to open a database written by a newer build', () => {
    const userDataDir = makeUserDataDir()
    const seed = openTeamDatabase({ userDataDir })
    seed.connection
      .prepare('UPDATE schema_version SET version = ? WHERE id = 1')
      .run(TEAM_SCHEMA_VERSION + 5)
    seed.close()

    const err = expectTeamError(
      () => openTeamDatabase({ userDataDir }),
      'schemaAhead',
    )
    expect(err.message).toContain(String(TEAM_SCHEMA_VERSION + 5))
  })

  it('writes a read-only copy of the previous schema before migrating', () => {
    const userDataDir = makeUserDataDir()
    const first = openTeamDatabase({
      userDataDir,
      migrations: TEAM_MIGRATIONS.slice(0, 1),
      now: () => new Date('2026-01-01T00:00:00.000Z'),
    })
    first.connection
      .prepare('INSERT INTO teams(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      .run('legacy-team', 'Legacy Team', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    first.close()

    const upgraded = openTeamDatabase({
      userDataDir,
      now: () => new Date('2026-02-02T00:00:00.000Z'),
    })
    expect(upgraded.schemaVersion).toBe(TEAM_SCHEMA_VERSION)
    expect(upgraded.lastBackupPath).toBeTruthy()
    const backupPath = upgraded.lastBackupPath!
    expect(existsSync(backupPath)).toBe(true)
    expect(statSync(backupPath).mode & 0o200).toBe(0)

    const backup = new Database(backupPath, { readonly: true })
    try {
      const row = backup
        .prepare('SELECT name FROM teams WHERE id = ?')
        .get('legacy-team') as { name: string } | undefined
      expect(row?.name).toBe('Legacy Team')
      const version = backup
        .prepare('SELECT version FROM schema_version WHERE id = 1')
        .get() as { version: number }
      expect(version.version).toBe(1)
    } finally {
      backup.close()
    }
    upgraded.close()
  })

  it('allows only one writer per database in the same process', () => {
    const userDataDir = makeUserDataDir()
    const db = openTeamDatabase({ userDataDir })
    expectTeamError(() => openTeamDatabase({ userDataDir }), 'databaseUnavailable')
    db.close()
    const reopened = openTeamDatabase({ userDataDir })
    reopened.close()
  })
})

describe('formatTeamDatabaseErrorDetail', () => {
  it('returns an empty string for errors without team detail', () => {
    expect(formatTeamDatabaseErrorDetail(new Error('boom'))).toBe('')
  })

  it('surfaces the underlying reason so startup failures are diagnosable', () => {
    const err = new TeamDatabaseError('databaseUnavailable', 'failed to open team database', {
      path: '/home/u/.config/SpaceCode/team/team.sqlite3',
      reason: "version `GLIBC_2.34' not found",
    })
    const text = formatTeamDatabaseErrorDetail(err)
    expect(text).toContain("version `GLIBC_2.34' not found")
    expect(text).toContain('/home/u/.config/SpaceCode/team/team.sqlite3')
  })

  it('returns an empty string when detail carries nothing useful', () => {
    expect(
      formatTeamDatabaseErrorDetail(
        new TeamDatabaseError('databaseUnavailable', 'failed to open team database'),
      ),
    ).toBe('')
  })
})
