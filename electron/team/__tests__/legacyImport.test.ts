// @vitest-environment node
import { afterEach, describe, expect, it } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { TeamDatabaseError, openTeamDatabase, type TeamDatabase } from '../database'
import { initializeTeamStorage } from '../initialize'
import { importLegacySuperAgentData } from '../legacyImport'
import {
  LEGACY_IMPORT_NOW,
  LEGACY_PROJECT_KEY,
  LEGACY_REPO_ROOT,
  createLegacyDomainState,
  createLegacyEventLine,
  createLegacyStateFile,
} from './fixtures/legacySuperAgent'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeUserDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-import-'))
  tempDirs.push(dir)
  return dir
}

function openDb(userDataDir: string): TeamDatabase {
  const db = openTeamDatabase({ userDataDir, now: () => new Date(LEGACY_IMPORT_NOW) })
  openDatabases.push(db)
  return db
}

interface LegacyProjectFiles {
  stateText?: string
  eventsText?: string
  projectText?: string
}

function writeLegacyProject(
  userDataDir: string,
  projectKey: string,
  files: LegacyProjectFiles = {},
): string {
  const dir = join(userDataDir, 'super-agent', 'projects', projectKey)
  mkdirSync(dir, { recursive: true })
  const state = files.stateText ?? JSON.stringify(createLegacyStateFile())
  const events = files.eventsText ?? `${createLegacyEventLine(createLegacyDomainState(), 12)}\n`
  const project = files.projectText ?? JSON.stringify({
    schemaVersion: 2,
    projectKey,
    repoRoot: LEGACY_REPO_ROOT,
    name: 'Legacy Project',
    executionPolicy: { mode: 'serial', maxConcurrency: 1, worktree: false },
    reviewReminderHours: 24,
    lastOpenedAt: '2026-01-01T00:00:00.000Z',
  })
  writeFileSync(join(dir, 'state.json'), state, 'utf-8')
  writeFileSync(join(dir, 'events.jsonl'), events, 'utf-8')
  writeFileSync(join(dir, 'project.json'), project, 'utf-8')
  return dir
}

function expectImportError(run: () => unknown): TeamDatabaseError {
  try {
    run()
  } catch (err) {
    expect(err).toBeInstanceOf(TeamDatabaseError)
    const teamError = err as TeamDatabaseError
    expect(teamError.code).toBe('importFailed')
    return teamError
  }
  throw new Error('expected TeamDatabaseError(importFailed)')
}

afterEach(() => {
  while (openDatabases.length > 0) {
    openDatabases.pop()!.close()
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 3 })
  }
})

describe('importLegacySuperAgentData', () => {
  it('imports tickets, assignments, inputs, reports and attentions from the fixed fixture', () => {
    const userDataDir = makeUserDataDir()
    const projectDir = writeLegacyProject(userDataDir, LEGACY_PROJECT_KEY)
    const statePath = join(projectDir, 'state.json')
    const eventsPath = join(projectDir, 'events.jsonl')
    const originalState = readFileSync(statePath, 'utf-8')
    const originalEvents = readFileSync(eventsPath, 'utf-8')

    const db = openDb(userDataDir)
    const result = importLegacySuperAgentData({
      db,
      userDataDir,
      now: () => new Date(LEGACY_IMPORT_NOW),
    })

    expect(result.imported).toBe(true)
    expect(result.skippedProjects).toEqual([])
    expect(result.projects).toHaveLength(1)
    expect(result.projects[0]).toMatchObject({
      projectKey: LEGACY_PROJECT_KEY,
      tickets: 2,
      assignments: 2,
      inputs: 2,
      reports: 2,
      attentions: 1,
      quarantined: 0,
    })
    expect(db.count('tickets')).toBe(2)
    expect(db.count('assignments')).toBe(2)
    expect(db.count('inputs')).toBe(2)
    expect(db.count('reports')).toBe(2)
    expect(db.count('attentions')).toBe(1)
    expect(db.count('legacy_imports')).toBe(1)

    const ticket = db.connection
      .prepare('SELECT title, state, payload_json FROM tickets WHERE legacy_id = ?')
      .get('ticket-1') as { title: string; state: string; payload_json: string }
    expect(ticket.title).toBe('Fix login')
    expect(ticket.state).toBe('open')
    expect(JSON.parse(ticket.payload_json).execution.directory).toBe(LEGACY_REPO_ROOT)

    const attribution = db.connection
      .prepare('SELECT * FROM legacy_imports WHERE project_key = ?')
      .get(LEGACY_PROJECT_KEY) as Record<string, string | number>
    expect(attribution.team_id).toBe('team-default')
    expect(attribution.ticket_count).toBe(2)
    expect(attribution.backup_path).toBe(result.projects[0].backupPath)

    // 旧目录原始文件完整保留，只读副本另存。
    expect(readFileSync(statePath, 'utf-8')).toBe(originalState)
    expect(readFileSync(eventsPath, 'utf-8')).toBe(originalEvents)
    expect(result.projects[0].backupPath).toBeTruthy()
    expect(existsSync(result.projects[0].backupPath!)).toBe(true)
    expect(
      existsSync(join(result.projects[0].backupPath!, 'state.json')),
    ).toBe(true)
  })

  it('is idempotent across repeated startups', () => {
    const userDataDir = makeUserDataDir()
    writeLegacyProject(userDataDir, LEGACY_PROJECT_KEY)

    const first = openDb(userDataDir)
    const initial = importLegacySuperAgentData({
      db: first,
      userDataDir,
      now: () => new Date(LEGACY_IMPORT_NOW),
    })
    expect(initial.imported).toBe(true)
    const second = importLegacySuperAgentData({
      db: first,
      userDataDir,
      now: () => new Date(LEGACY_IMPORT_NOW),
    })
    expect(second.imported).toBe(false)
    expect(second.skippedProjects).toEqual([LEGACY_PROJECT_KEY])
    expect(first.count('tickets')).toBe(2)
    expect(first.count('legacy_imports')).toBe(1)
    first.close()

    const reopened = openDb(userDataDir)
    const third = importLegacySuperAgentData({
      db: reopened,
      userDataDir,
      now: () => new Date(LEGACY_IMPORT_NOW),
    })
    expect(third.imported).toBe(false)
    expect(reopened.count('tickets')).toBe(2)
    expect(reopened.count('legacy_imports')).toBe(1)
  })

  it('skips empty leftover project directories instead of refusing startup', () => {
    const userDataDir = makeUserDataDir()
    mkdirSync(join(userDataDir, 'super-agent', 'projects', 'empty-leftover'), {
      recursive: true,
    })
    writeLegacyProject(userDataDir, LEGACY_PROJECT_KEY)

    const db = openDb(userDataDir)
    const result = importLegacySuperAgentData({
      db,
      userDataDir,
      now: () => new Date(LEGACY_IMPORT_NOW),
    })

    expect(result.imported).toBe(true)
    expect(result.projects.map((project) => project.projectKey)).toEqual([LEGACY_PROJECT_KEY])
    expect(db.count('tickets')).toBe(2)
  })

  it('quarantines bad records without blocking the rest of the import', () => {
    const userDataDir = makeUserDataDir()
    const state = createLegacyDomainState()
    ;(state.tickets as Record<string, unknown>)['bad-ticket'] = { title: 'missing ticket id' }
    writeLegacyProject(userDataDir, LEGACY_PROJECT_KEY, {
      stateText: JSON.stringify(createLegacyStateFile(state, 20)),
      eventsText: [
        'not-json',
        createLegacyEventLine(createLegacyDomainState(), 19),
        '',
      ].join('\n'),
    })

    const db = openDb(userDataDir)
    const result = importLegacySuperAgentData({
      db,
      userDataDir,
      now: () => new Date(LEGACY_IMPORT_NOW),
    })

    expect(result.imported).toBe(true)
    expect(result.projects[0].tickets).toBe(2)
    expect(result.projects[0].quarantined).toBe(2)
    expect(db.count('tickets')).toBe(2)
    expect(db.count('import_quarantine')).toBe(2)
    const reasons = (
      db.connection.prepare('SELECT reason FROM import_quarantine ORDER BY id').all() as Array<{
        reason: string
      }>
    ).map((row) => row.reason)
    expect(reasons).toEqual(expect.arrayContaining(['invalid-json', 'invalid-record']))
  })

  it('uses the newest events.jsonl snapshot when it is ahead of state.json', () => {
    const userDataDir = makeUserDataDir()
    writeLegacyProject(userDataDir, LEGACY_PROJECT_KEY, {
      stateText: JSON.stringify(
        createLegacyStateFile(createLegacyDomainState('Stale title'), 5),
      ),
      eventsText: `${createLegacyEventLine(createLegacyDomainState('Fresh title'), 9)}\n`,
    })

    const db = openDb(userDataDir)
    importLegacySuperAgentData({ db, userDataDir, now: () => new Date(LEGACY_IMPORT_NOW) })

    const ticket = db.connection
      .prepare('SELECT title FROM tickets WHERE legacy_id = ?')
      .get('ticket-1') as { title: string }
    expect(ticket.title).toBe('Fresh title')
  })

  it('refuses the import when no readable snapshot exists and leaves the old directory untouched', () => {
    const userDataDir = makeUserDataDir()
    const projectDir = writeLegacyProject(userDataDir, LEGACY_PROJECT_KEY, {
      stateText: '{broken',
      eventsText: 'also broken\n',
    })
    const before = readFileSync(join(projectDir, 'state.json'), 'utf-8')

    const db = openDb(userDataDir)
    const err = expectImportError(() =>
      importLegacySuperAgentData({ db, userDataDir, now: () => new Date(LEGACY_IMPORT_NOW) }),
    )
    expect(err.message).toContain(LEGACY_PROJECT_KEY)
    expect(db.count('tickets')).toBe(0)
    expect(db.count('legacy_imports')).toBe(0)
    expect(readFileSync(join(projectDir, 'state.json'), 'utf-8')).toBe(before)
  })

  it('closes the database when startup initialization fails', () => {
    const userDataDir = makeUserDataDir()
    writeLegacyProject(userDataDir, LEGACY_PROJECT_KEY, {
      stateText: '{broken',
      eventsText: 'also broken\n',
    })

    expectImportError(() =>
      initializeTeamStorage({ userDataDir, now: () => new Date(LEGACY_IMPORT_NOW) }),
    )

    // 失败路径必须释放单写者锁，否则下一次启动也无法打开。
    const reopened = openTeamDatabase({ userDataDir })
    expect(reopened.health().ok).toBe(true)
    reopened.close()
  })
})
