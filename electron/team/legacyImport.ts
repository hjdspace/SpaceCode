/**
 * 旧 Super Agent 数据一次性导入（PA-02 #131）。
 *
 * 旧数据源：`<userData>/super-agent/projects/<projectKey>/` 下的
 * `state.json` / `events.jsonl`。快照式 WAL 的每条事务携带完整领域状态，
 * 因此导入只需取「最新一份可读快照」：
 *  - `state.json` 是上次落盘的投影；
 *  - `events.jsonl` 的 `events[0]` 是同一投影的事务副本；
 *  - 两者都存在时取 seq 更新的一份。
 *
 * 规则：
 *  - 幂等：每个项目在 `legacy_imports` 记台账，重复启动直接跳过；
 *  - 坏记录进 `import_quarantine`，不阻塞其余记录；
 *  - 无可读快照 / 读取或写入失败 → `importFailed`，由启动层拒绝进入新版本；
 *  - 导入前把旧目录文件复制成只读副本，旧目录本身永不修改。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
} from 'fs'
import { join } from 'path'
import {
  TeamDatabaseError,
  teamBackupDir,
  type TeamDatabase,
} from './database'
import { DEFAULT_TEAM_ID, DEFAULT_TEAM_NAME } from './constants'

export { DEFAULT_TEAM_ID, DEFAULT_TEAM_NAME }

export const LEGACY_SUPER_AGENT_DIR = 'super-agent/projects'
export const LEGACY_IMPORT_SOURCE_PREFIX = 'super-agent:'

const QUARANTINE_RAW_LIMIT = 4000

export interface LegacyImportOptions {
  db: TeamDatabase
  userDataDir: string
  /** 导入归属的团队；缺省使用默认团队（旧工单不伪造历史队友）。 */
  teamId?: string
  now?: () => Date
}

export interface LegacyProjectImportResult {
  projectKey: string
  tickets: number
  assignments: number
  inputs: number
  reports: number
  attentions: number
  quarantined: number
  backupPath: string | null
}

export interface LegacyImportTotals {
  projects: number
  tickets: number
  assignments: number
  inputs: number
  reports: number
  attentions: number
  quarantined: number
}

export interface LegacyImportResult {
  /** 本次是否真正写入了新项目；重复启动为 false。 */
  imported: boolean
  projects: LegacyProjectImportResult[]
  skippedProjects: string[]
  totals: LegacyImportTotals
}

interface Snapshot {
  seq: number
  state: Record<string, unknown>
  source: 'state.json' | 'events.jsonl'
}

interface QuarantineEntry {
  source: string
  reason: string
  raw: string
}

interface RecordCounts {
  tickets: number
  assignments: number
  inputs: number
  reports: number
  attentions: number
}

interface PreparedProject {
  projectKey: string
  sourceKey: string
  stateSeq: number
  counts: RecordCounts
  quarantine: QuarantineEntry[]
  backupPath: string | null
  records: PreparedRecords
}

interface PreparedRecords {
  tickets: Array<{ legacyId: string; title: string; state: string; payload: string; createdAt: string }>
  assignments: Array<{ legacyId: string; ticketId: string; state: string; payload: string; createdAt: string }>
  inputs: Array<{ legacyId: string; ticketId: string; status: string; payload: string; createdAt: string }>
  reports: Array<{ legacyId: string; ticketId: string; kind: string; payload: string; createdAt: string }>
  attentions: Array<{ legacyId: string; ticketId: string; status: string; payload: string; askedAt: string }>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new TeamDatabaseError('importFailed', 'failed to read legacy project file', {
      path,
      reason: err instanceof Error ? err.message : String(err),
    })
  }
}

function quarantine(
  entries: QuarantineEntry[],
  source: string,
  reason: string,
  raw: unknown,
): void {
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw)
  entries.push({
    source,
    reason,
    raw: text.length > QUARANTINE_RAW_LIMIT ? text.slice(0, QUARANTINE_RAW_LIMIT) : text,
  })
}

function parseStateFile(
  text: string,
  entries: QuarantineEntry[],
): Snapshot | null {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    quarantine(entries, 'state.json', 'invalid-json', text)
    return null
  }
  if (!isRecord(raw)) {
    quarantine(entries, 'state.json', 'invalid-shape', text)
    return null
  }
  const lastSeq = raw.lastSeq
  const seq =
    typeof lastSeq === 'number' && Number.isInteger(lastSeq) && lastSeq >= 0 ? lastSeq : 0
  if (!isRecord(raw.state)) {
    quarantine(entries, 'state.json', 'invalid-shape', text)
    return null
  }
  return { seq, state: raw.state, source: 'state.json' }
}

function parseEventsFile(
  text: string,
  entries: QuarantineEntry[],
): Snapshot | null {
  let best: Snapshot | null = null
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let raw: unknown
    try {
      raw = JSON.parse(line)
    } catch {
      quarantine(entries, 'events.jsonl', 'invalid-json', line)
      continue
    }
    if (
      !isRecord(raw)
      || typeof raw.seq !== 'number'
      || !Number.isInteger(raw.seq)
      || raw.seq <= 0
      || !Array.isArray(raw.events)
    ) {
      quarantine(entries, 'events.jsonl', 'invalid-record', line)
      continue
    }
    const first = raw.events[0]
    if (!isRecord(first)) {
      quarantine(entries, 'events.jsonl', 'invalid-record', line)
      continue
    }
    if (!best || raw.seq > best.seq) {
      best = { seq: raw.seq, state: first, source: 'events.jsonl' }
    }
  }
  return best
}

function pickSnapshot(
  projectDir: string,
  projectKey: string,
  entries: QuarantineEntry[],
): Snapshot {
  const stateText = readText(join(projectDir, 'state.json'))
  const eventsText = readText(join(projectDir, 'events.jsonl'))
  const stateSnapshot = stateText === null ? null : parseStateFile(stateText, entries)
  const eventsSnapshot = eventsText === null ? null : parseEventsFile(eventsText, entries)

  const chosen =
    stateSnapshot && eventsSnapshot
      ? eventsSnapshot.seq > stateSnapshot.seq
        ? eventsSnapshot
        : stateSnapshot
      : (stateSnapshot ?? eventsSnapshot)

  if (!chosen) {
    throw new TeamDatabaseError(
      'importFailed',
      `legacy project ${projectKey} has no readable state snapshot`,
      {
        path: projectDir,
        reason: 'state.json and events.jsonl are both missing or unreadable',
      },
    )
  }
  return chosen
}

function collection(
  state: Record<string, unknown>,
  key: string,
  projectKey: string,
): Record<string, unknown> {
  const value = state[key]
  if (value === undefined || value === null) return {}
  if (!isRecord(value)) {
    throw new TeamDatabaseError(
      'importFailed',
      `legacy project ${projectKey} has an invalid ${key} collection`,
      { reason: `state.${key} is not an object` },
    )
  }
  return value
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function optionalString(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback
}

function recordId(kind: 'ticket' | 'assignment' | 'input' | 'report' | 'attention', projectKey: string, legacyId: string): string {
  return `legacy:${projectKey}:${kind}:${legacyId}`
}

function prepareRecords(
  state: Record<string, unknown>,
  projectKey: string,
  entries: QuarantineEntry[],
  importedAt: string,
): { records: PreparedRecords; counts: RecordCounts } {
  const records: PreparedRecords = {
    tickets: [],
    assignments: [],
    inputs: [],
    reports: [],
    attentions: [],
  }

  for (const raw of Object.values(collection(state, 'tickets', projectKey))) {
    if (!isRecord(raw)) {
      quarantine(entries, 'state.json', 'invalid-record', raw)
      continue
    }
    const legacyId = nonEmptyString(raw.ticketId)
    if (!legacyId) {
      quarantine(entries, 'state.json', 'invalid-record', raw)
      continue
    }
    records.tickets.push({
      legacyId,
      title: optionalString(raw.title, ''),
      state: optionalString(raw.state, 'open'),
      payload: JSON.stringify(raw),
      createdAt: optionalString(raw.createdAt, importedAt),
    })
  }

  for (const raw of Object.values(collection(state, 'assignments', projectKey))) {
    if (!isRecord(raw)) {
      quarantine(entries, 'state.json', 'invalid-record', raw)
      continue
    }
    const legacyId = nonEmptyString(raw.assignmentId)
    const ticketId = nonEmptyString(raw.ticketId)
    if (!legacyId || !ticketId) {
      quarantine(entries, 'state.json', 'invalid-record', raw)
      continue
    }
    records.assignments.push({
      legacyId,
      ticketId,
      state: optionalString(raw.state, 'pending'),
      payload: JSON.stringify(raw),
      createdAt: optionalString(raw.createdAt, importedAt),
    })
  }

  for (const raw of Object.values(collection(state, 'inputs', projectKey))) {
    if (!isRecord(raw)) {
      quarantine(entries, 'state.json', 'invalid-record', raw)
      continue
    }
    const legacyId = nonEmptyString(raw.inputId)
    const ticketId = nonEmptyString(raw.ticketId)
    if (!legacyId || !ticketId) {
      quarantine(entries, 'state.json', 'invalid-record', raw)
      continue
    }
    records.inputs.push({
      legacyId,
      ticketId,
      status: optionalString(raw.status, 'pending'),
      payload: JSON.stringify(raw),
      createdAt: optionalString(raw.at, importedAt),
    })
  }

  for (const raw of Object.values(collection(state, 'reports', projectKey))) {
    if (!isRecord(raw)) {
      quarantine(entries, 'state.json', 'invalid-record', raw)
      continue
    }
    const legacyId = nonEmptyString(raw.reportId)
    const ticketId = nonEmptyString(raw.ticketId)
    if (!legacyId || !ticketId) {
      quarantine(entries, 'state.json', 'invalid-record', raw)
      continue
    }
    records.reports.push({
      legacyId,
      ticketId,
      kind: optionalString(raw.kind, 'progress'),
      payload: JSON.stringify(raw),
      createdAt: optionalString(raw.at, importedAt),
    })
  }

  for (const raw of Object.values(collection(state, 'attentions', projectKey))) {
    if (!isRecord(raw)) {
      quarantine(entries, 'state.json', 'invalid-record', raw)
      continue
    }
    const legacyId = nonEmptyString(raw.attentionId)
    const ticketId = nonEmptyString(raw.ticketId)
    if (!legacyId || !ticketId) {
      quarantine(entries, 'state.json', 'invalid-record', raw)
      continue
    }
    records.attentions.push({
      legacyId,
      ticketId,
      status: optionalString(raw.status, 'open'),
      payload: JSON.stringify(raw),
      askedAt: optionalString(raw.askedAt, importedAt),
    })
  }

  return {
    records,
    counts: {
      tickets: records.tickets.length,
      assignments: records.assignments.length,
      inputs: records.inputs.length,
      reports: records.reports.length,
      attentions: records.attentions.length,
    },
  }
}

function backupLegacyProject(
  projectDir: string,
  projectKey: string,
  userDataDir: string,
  now: Date,
): string | null {
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const destination = join(teamBackupDir(userDataDir), `legacy-${stamp}`, projectKey)
  let copied = 0
  for (const name of ['state.json', 'events.jsonl', 'project.json']) {
    const source = join(projectDir, name)
    if (!existsSync(source)) continue
    try {
      mkdirSync(destination, { recursive: true })
      const target = join(destination, name)
      copyFileSync(source, target)
      chmodSync(target, 0o444)
      copied += 1
    } catch (err) {
      throw new TeamDatabaseError('importFailed', 'failed to copy legacy project files', {
        path: source,
        reason: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return copied > 0 ? destination : null
}

function hasImportLedger(db: TeamDatabase, sourceKey: string): boolean {
  const row = db.connection
    .prepare('SELECT 1 AS present FROM legacy_imports WHERE source_key = ?')
    .get(sourceKey) as { present: number } | undefined
  return row !== undefined
}

function hasLegacySourceFiles(projectDir: string): boolean {
  return ['state.json', 'events.jsonl', 'project.json'].some((name) =>
    existsSync(join(projectDir, name)),
  )
}

function ensureTeam(db: DatabaseType, teamId: string, at: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO teams(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)`,
  ).run(teamId, DEFAULT_TEAM_NAME, at, at)
}

function insertQuarantine(
  db: DatabaseType,
  projectKey: string,
  entries: QuarantineEntry[],
  at: string,
): void {
  const statement = db.prepare(
    `INSERT INTO import_quarantine(source, project_key, reason, raw, at) VALUES (?, ?, ?, ?, ?)`,
  )
  for (const entry of entries) {
    statement.run(entry.source, projectKey, entry.reason, entry.raw, at)
  }
}

function insertRecords(
  db: DatabaseType,
  projectKey: string,
  teamId: string,
  records: PreparedRecords,
): RecordCounts {
  const counts: RecordCounts = {
    tickets: 0,
    assignments: 0,
    inputs: 0,
    reports: 0,
    attentions: 0,
  }

  const insertTicket = db.prepare(
    `INSERT OR IGNORE INTO tickets(id, team_id, project_key, legacy_id, title, state, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  for (const record of records.tickets) {
    const info = insertTicket.run(
      recordId('ticket', projectKey, record.legacyId),
      teamId,
      projectKey,
      record.legacyId,
      record.title,
      record.state,
      record.payload,
      record.createdAt,
    )
    counts.tickets += info.changes
  }

  const insertAssignment = db.prepare(
    `INSERT OR IGNORE INTO assignments(id, team_id, project_key, ticket_id, legacy_id, state, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  for (const record of records.assignments) {
    const info = insertAssignment.run(
      recordId('assignment', projectKey, record.legacyId),
      teamId,
      projectKey,
      recordId('ticket', projectKey, record.ticketId),
      record.legacyId,
      record.state,
      record.payload,
      record.createdAt,
    )
    counts.assignments += info.changes
  }

  const insertInput = db.prepare(
    `INSERT OR IGNORE INTO inputs(id, team_id, project_key, ticket_id, legacy_id, status, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  for (const record of records.inputs) {
    const info = insertInput.run(
      recordId('input', projectKey, record.legacyId),
      teamId,
      projectKey,
      recordId('ticket', projectKey, record.ticketId),
      record.legacyId,
      record.status,
      record.payload,
      record.createdAt,
    )
    counts.inputs += info.changes
  }

  const insertReport = db.prepare(
    `INSERT OR IGNORE INTO reports(id, team_id, project_key, ticket_id, legacy_id, kind, payload_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  for (const record of records.reports) {
    const info = insertReport.run(
      recordId('report', projectKey, record.legacyId),
      teamId,
      projectKey,
      recordId('ticket', projectKey, record.ticketId),
      record.legacyId,
      record.kind,
      record.payload,
      record.createdAt,
    )
    counts.reports += info.changes
  }

  const insertAttention = db.prepare(
    `INSERT OR IGNORE INTO attentions(id, team_id, project_key, ticket_id, legacy_id, status, payload_json, asked_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  )
  for (const record of records.attentions) {
    const info = insertAttention.run(
      recordId('attention', projectKey, record.legacyId),
      teamId,
      projectKey,
      recordId('ticket', projectKey, record.ticketId),
      record.legacyId,
      record.status,
      record.payload,
      record.askedAt,
    )
    counts.attentions += info.changes
  }

  return counts
}

function insertLedger(
  db: DatabaseType,
  project: PreparedProject,
  teamId: string,
  at: string,
): void {
  db.prepare(
    `INSERT OR IGNORE INTO legacy_imports(
       source_key, project_key, team_id, state_seq,
       ticket_count, assignment_count, input_count, report_count, attention_count,
       backup_path, imported_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    project.sourceKey,
    project.projectKey,
    teamId,
    project.stateSeq,
    project.counts.tickets,
    project.counts.assignments,
    project.counts.inputs,
    project.counts.reports,
    project.counts.attentions,
    project.backupPath,
    at,
  )
}

function emptyTotals(): LegacyImportTotals {
  return {
    projects: 0,
    tickets: 0,
    assignments: 0,
    inputs: 0,
    reports: 0,
    attentions: 0,
    quarantined: 0,
  }
}

export function importLegacySuperAgentData(
  options: LegacyImportOptions,
): LegacyImportResult {
  const { db, userDataDir } = options
  const now = options.now ?? (() => new Date())
  const teamId = options.teamId ?? DEFAULT_TEAM_ID
  const importedAt = now().toISOString()
  const projectsRoot = join(userDataDir, ...LEGACY_SUPER_AGENT_DIR.split('/'))

  if (!existsSync(projectsRoot)) {
    return {
      imported: false,
      projects: [],
      skippedProjects: [],
      totals: emptyTotals(),
    }
  }

  let projectKeys: string[]
  try {
    projectKeys = readdirSync(projectsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
  } catch (err) {
    throw new TeamDatabaseError('importFailed', 'failed to list legacy projects', {
      path: projectsRoot,
      reason: err instanceof Error ? err.message : String(err),
    })
  }

  const prepared: PreparedProject[] = []
  const skippedProjects: string[] = []

  for (const projectKey of projectKeys) {
    const sourceKey = `${LEGACY_IMPORT_SOURCE_PREFIX}${projectKey}`
    if (hasImportLedger(db, sourceKey)) {
      skippedProjects.push(projectKey)
      continue
    }
    const projectDir = join(projectsRoot, projectKey)
    if (!hasLegacySourceFiles(projectDir)) {
      // 空的残留目录不是旧项目，不因此拒绝启动，也不记台账。
      continue
    }
    const quarantineEntries: QuarantineEntry[] = []
    const snapshot = pickSnapshot(projectDir, projectKey, quarantineEntries)
    const { records, counts } = prepareRecords(
      snapshot.state,
      projectKey,
      quarantineEntries,
      importedAt,
    )
    const backupPath = backupLegacyProject(projectDir, projectKey, userDataDir, now())
    prepared.push({
      projectKey,
      sourceKey,
      stateSeq: snapshot.seq,
      counts,
      quarantine: quarantineEntries,
      backupPath,
      records,
    })
  }

  if (prepared.length === 0) {
    return {
      imported: false,
      projects: [],
      skippedProjects,
      totals: emptyTotals(),
    }
  }

  try {
    db.transaction(() => {
      ensureTeam(db.connection, teamId, importedAt)
      for (const project of prepared) {
        const counts = insertRecords(db.connection, project.projectKey, teamId, project.records)
        insertQuarantine(db.connection, project.projectKey, project.quarantine, importedAt)
        insertLedger(
          db.connection,
          { ...project, counts },
          teamId,
          importedAt,
        )
        project.counts = counts
      }
    })
  } catch (err) {
    if (err instanceof TeamDatabaseError) throw err
    throw new TeamDatabaseError('importFailed', 'failed to write imported legacy data', {
      reason: err instanceof Error ? err.message : String(err),
    })
  }

  const totals = emptyTotals()
  const projects: LegacyProjectImportResult[] = prepared.map((project) => {
    const quarantined = project.quarantine.length
    totals.projects += 1
    totals.tickets += project.counts.tickets
    totals.assignments += project.counts.assignments
    totals.inputs += project.counts.inputs
    totals.reports += project.counts.reports
    totals.attentions += project.counts.attentions
    totals.quarantined += quarantined
    return {
      projectKey: project.projectKey,
      tickets: project.counts.tickets,
      assignments: project.counts.assignments,
      inputs: project.counts.inputs,
      reports: project.counts.reports,
      attentions: project.counts.attentions,
      quarantined,
      backupPath: project.backupPath,
    }
  })

  return { imported: true, projects, skippedProjects, totals }
}
