/**
 * 团队域 SQLite 数据层（PA-01 #130）。
 *
 * 唯一写者：只有 Electron 主进程打开这里的写连接；renderer 通过 IPC 读投影，
 * 不接触数据库。同一进程内重复打开同一路径会被拒绝，避免两套连接互相覆盖。
 *
 * 打开顺序：目录 → 连接（WAL / foreign_keys）→ 版本校验 → 迁移前只读副本 →
 * 向前单行迁移。打开后可通过 health() 做完整性检查。
 */
import Database from 'better-sqlite3'
import type { Database as DatabaseType } from 'better-sqlite3'
import { chmodSync, existsSync, mkdirSync } from 'fs'
import { dirname, join, resolve } from 'path'
import {
  TEAM_MIGRATIONS,
  TEAM_SCHEMA_VERSION,
  type TeamMigration,
} from './schema'

export { TEAM_MIGRATIONS, TEAM_SCHEMA_VERSION }
export type { TeamMigration }

export const TEAM_DIR = 'team'
export const TEAM_DB_FILE = 'team.sqlite3'
export const TEAM_DB_RELATIVE_PATH = `${TEAM_DIR}/${TEAM_DB_FILE}`
export const TEAM_BACKUP_DIR = 'backups'

export type TeamDatabaseErrorCode =
  | 'schemaAhead'
  | 'databaseCorrupt'
  | 'databaseUnavailable'
  | 'migrationFailed'
  | 'backupFailed'
  | 'importFailed'

export interface TeamDatabaseErrorDetail {
  path?: string
  version?: number
  targetVersion?: number
  reason?: string
}

export class TeamDatabaseError extends Error {
  constructor(
    readonly code: TeamDatabaseErrorCode,
    message: string,
    readonly detail: TeamDatabaseErrorDetail = {},
  ) {
    super(message)
    this.name = 'TeamDatabaseError'
  }
}

/**
 * 把底层 detail 压成单行诊断文本（日志与启动失败弹窗共用）。
 *
 * message 只带稳定描述（如 `failed to open team database`），真正的原因
 * 在 detail.reason（例如 dlopen 的 `version 'GLIBC_2.34' not found`）。
 * 不把它透出来，线上就只能看到一句无从下手的错误。
 */
export function formatTeamDatabaseErrorDetail(err: unknown): string {
  if (!(err instanceof TeamDatabaseError)) return ''
  const { reason, path, version, targetVersion } = err.detail
  const parts: string[] = []
  if (reason) parts.push(reason)
  if (path) parts.push(`path=${path}`)
  if (version !== undefined) parts.push(`schemaVersion=${version}`)
  if (targetVersion !== undefined) parts.push(`targetVersion=${targetVersion}`)
  return parts.join(' | ')
}

export type TeamTable =
  | 'teams'
  | 'teammates'
  | 'team_layout'
  | 'legacy_imports'
  | 'import_quarantine'
  | 'tickets'
  | 'assignments'
  | 'assignment_transfers'
  | 'inputs'
  | 'reports'
  | 'attentions'
  | 'conversations'
  | 'messages'
  | 'mailbox_messages'
  | 'channels'
  | 'channel_members'
  | 'channel_messages'
  | 'channel_reads'
  | 'workflows'
  | 'workflow_steps'
  | 'workflow_run_nodes'

export interface TeamDatabaseHealth {
  ok: boolean
  databasePath: string
  schemaVersion: number
  journalMode: string
  foreignKeys: boolean
  writable: boolean
  integrity: string
  lastBackupPath: string | null
}

export interface TeamDatabase {
  /** 同仓库内的迁移、导入与后续仓储使用；renderer 永远拿不到这个对象。 */
  readonly connection: DatabaseType
  readonly path: string
  readonly schemaVersion: number
  readonly lastBackupPath: string | null
  listTables(): string[]
  count(table: TeamTable): number
  health(): TeamDatabaseHealth
  transaction<T>(fn: () => T): T
  close(): void
}

export interface OpenTeamDatabaseOptions {
  /** `<userData>` 根目录；数据库落在其下 `team/team.sqlite3`。 */
  userDataDir: string
  /** 默认使用全量迁移；测试可注入截断的迁移列表来模拟旧版本。 */
  migrations?: TeamMigration[]
  now?: () => Date
}

export function teamDatabasePath(userDataDir: string): string {
  return join(userDataDir, ...TEAM_DB_RELATIVE_PATH.split('/'))
}

export function teamBackupDir(userDataDir: string): string {
  return join(userDataDir, TEAM_DIR, TEAM_BACKUP_DIR)
}

/** 本进程当前打开的写连接：同一路径只允许一个，重复打开直接拒绝。 */
const ACTIVE_DATABASES = new Set<string>()

function tableExists(db: DatabaseType, name: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(name) as { name: string } | undefined
  return row !== undefined
}

function userTableNames(db: DatabaseType): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>
  return rows.map((row) => row.name)
}

function readSchemaVersion(db: DatabaseType, path: string): number {
  if (!tableExists(db, 'schema_version')) return 0
  const row = db
    .prepare('SELECT version FROM schema_version WHERE id = 1')
    .get() as { version: unknown } | undefined
  if (!row) return 0
  if (
    typeof row.version !== 'number'
    || !Number.isInteger(row.version)
    || row.version < 0
  ) {
    throw new TeamDatabaseError('databaseCorrupt', 'schema_version is not a valid version', {
      path,
      reason: String(row.version),
    })
  }
  return row.version
}

function assertRecognizedDatabase(db: DatabaseType, path: string): void {
  if (tableExists(db, 'schema_version')) return
  const tables = userTableNames(db)
  if (tables.length === 0) return
  // 非空但没有 schema_version：不是本应用的库，拒绝覆盖。
  throw new TeamDatabaseError('databaseCorrupt', 'database has tables but no schema_version', {
    path,
    reason: tables.join(', '),
  })
}

function backupFileName(fromVersion: number, now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  return `team-v${fromVersion}-${stamp}.sqlite3`
}

/**
 * 迁移前留一份只读副本：`VACUUM INTO` 生成一致性快照（包含 WAL 中已提交数据），
 * 再把文件权限降成只读。失败即中止迁移，不允许在无备份的情况下改 schema。
 */
function createReadOnlyBackup(
  db: DatabaseType,
  backupDir: string,
  fromVersion: number,
  now: Date,
  dbPath: string,
): string {
  try {
    mkdirSync(backupDir, { recursive: true })
    const base = join(backupDir, backupFileName(fromVersion, now))
    let target = base
    let attempt = 1
    while (existsSync(target)) {
      target = `${base}-${attempt}`
      attempt += 1
    }
    const escaped = target.replace(/'/g, "''")
    db.exec(`VACUUM INTO '${escaped}'`)
    chmodSync(target, 0o444)
    return target
  } catch (err) {
    throw new TeamDatabaseError('backupFailed', 'failed to create a read-only copy before migration', {
      path: dbPath,
      version: fromVersion,
      reason: err instanceof Error ? err.message : String(err),
    })
  }
}

function applyMigrations(
  db: DatabaseType,
  migrations: TeamMigration[],
  fromVersion: number,
  targetVersion: number,
  appliedAt: string,
  dbPath: string,
): void {
  const pending = migrations
    .filter((migration) => migration.version > fromVersion)
    .sort((a, b) => a.version - b.version)

  if (pending.length === 0) {
    if (fromVersion !== targetVersion) {
      throw new TeamDatabaseError('databaseCorrupt', 'missing migration for current schema version', {
        path: dbPath,
        version: fromVersion,
        targetVersion,
      })
    }
    return
  }

  const runAll = db.transaction(() => {
    for (const migration of pending) {
      try {
        migration.up(db)
      } catch (err) {
        throw new TeamDatabaseError('migrationFailed', `schema migration ${migration.version} failed`, {
          path: dbPath,
          version: migration.version,
          reason: err instanceof Error ? err.message : String(err),
        })
      }
      db.prepare(
        `INSERT INTO schema_version(id, version, applied_at) VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET version = excluded.version, applied_at = excluded.applied_at`,
      ).run(migration.version, appliedAt)
    }
  })

  try {
    runAll()
  } catch (err) {
    if (err instanceof TeamDatabaseError) throw err
    throw new TeamDatabaseError('migrationFailed', 'schema migration failed', {
      path: dbPath,
      version: fromVersion,
      targetVersion,
      reason: err instanceof Error ? err.message : String(err),
    })
  }
}

class TeamDatabaseImpl implements TeamDatabase {
  private closed = false

  constructor(
    readonly connection: DatabaseType,
    readonly path: string,
    readonly schemaVersion: number,
    readonly lastBackupPath: string | null,
    private readonly activeKey: string,
  ) {}

  listTables(): string[] {
    return userTableNames(this.connection).sort()
  }

  count(table: TeamTable): number {
    const row = this.connection
      .prepare(`SELECT COUNT(*) AS count FROM "${table}"`)
      .get() as { count: number }
    return row.count
  }

  health(): TeamDatabaseHealth {
    const journalMode = String(
      this.connection.pragma('journal_mode', { simple: true }),
    ).toLowerCase()
    const foreignKeys = Number(this.connection.pragma('foreign_keys', { simple: true })) === 1
    const integrity = String(this.connection.pragma('quick_check', { simple: true }))
    const schemaVersion = readSchemaVersion(this.connection, this.path)
    return {
      ok: integrity === 'ok' && schemaVersion === this.schemaVersion,
      databasePath: this.path,
      schemaVersion,
      journalMode,
      foreignKeys,
      writable: !this.connection.readonly,
      integrity,
      lastBackupPath: this.lastBackupPath,
    }
  }

  transaction<T>(fn: () => T): T {
    return this.connection.transaction(fn)()
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    ACTIVE_DATABASES.delete(this.activeKey)
    this.connection.close()
  }
}

export function openTeamDatabase(options: OpenTeamDatabaseOptions): TeamDatabase {
  const migrations = [...(options.migrations ?? TEAM_MIGRATIONS)].sort(
    (a, b) => a.version - b.version,
  )
  if (migrations.length === 0) {
    throw new TeamDatabaseError('databaseCorrupt', 'no team schema migrations configured')
  }
  const targetVersion = migrations[migrations.length - 1].version
  const now = options.now ?? (() => new Date())
  const dbPath = resolve(teamDatabasePath(options.userDataDir))
  const activeKey = dbPath

  if (ACTIVE_DATABASES.has(activeKey)) {
    throw new TeamDatabaseError('databaseUnavailable', 'team database is already open in this process', {
      path: dbPath,
    })
  }

  mkdirSync(dirname(dbPath), { recursive: true })
  ACTIVE_DATABASES.add(activeKey)

  let connection: DatabaseType | null = null
  try {
    connection = new Database(dbPath)
    connection.pragma('journal_mode = WAL')
    connection.pragma('foreign_keys = ON')
    connection.pragma('busy_timeout = 5000')

    assertRecognizedDatabase(connection, dbPath)
    const fromVersion = readSchemaVersion(connection, dbPath)
    if (fromVersion > targetVersion) {
      throw new TeamDatabaseError(
        'schemaAhead',
        `team database schema version ${fromVersion} is newer than this build (${targetVersion})`,
        {
          path: dbPath,
          version: fromVersion,
          targetVersion,
        },
      )
    }

    const openedAt = now()
    let lastBackupPath: string | null = null
    if (fromVersion > 0 && fromVersion < targetVersion) {
      lastBackupPath = createReadOnlyBackup(
        connection,
        teamBackupDir(options.userDataDir),
        fromVersion,
        openedAt,
        dbPath,
      )
    }

    applyMigrations(
      connection,
      migrations,
      fromVersion,
      targetVersion,
      openedAt.toISOString(),
      dbPath,
    )

    const appliedVersion = readSchemaVersion(connection, dbPath)
    return new TeamDatabaseImpl(connection, dbPath, appliedVersion, lastBackupPath, activeKey)
  } catch (err) {
    ACTIVE_DATABASES.delete(activeKey)
    try {
      connection?.close()
    } catch {
      // 关闭失败不掩盖原始错误
    }
    if (err instanceof TeamDatabaseError) throw err
    throw new TeamDatabaseError('databaseUnavailable', 'failed to open team database', {
      path: dbPath,
      reason: err instanceof Error ? err.message : String(err),
    })
  }
}
