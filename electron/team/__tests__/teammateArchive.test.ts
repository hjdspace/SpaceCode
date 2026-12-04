// @vitest-environment node
/**
 * 队友归档与工单交接（PA-07 #136）。
 *
 * 测试只打团队服务门面：archivePreview 读受影响工单数，archive 带交接原子落库。
 * 断言命令结果、投影与持久化后重读（assignment 归属与审计台账）。
 * 未完成口径（对齐 SuperAgent 领域词汇）：
 *  - Assignment：state != 'ended'（pending / running / interrupted 均未完成）
 *  - Ticket：state == 'open'
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService, type TeamService } from '../service'
import { TeamDomainError, type TeamErrorCode } from '../errors'
import {
  ROUTER_TEAMMATE_ID,
  type TeammateArchivePreview,
  type TeammateDraft,
  type TeammateSummary,
} from '@/shared/channels/team'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-archive-'))
  tempDirs.push(dir)
  return dir
}

function makeService(now?: () => Date): { service: TeamService; db: TeamDatabase } {
  const db = openTeamDatabase({ userDataDir: makeTempDir() })
  openDatabases.push(db)
  return { service: createTeamService({ db, now }), db }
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

const BASE_DRAFT: TeammateDraft = { name: 'Scout', model: 'claude-sonnet-4-20250514' }

function createTeammate(service: TeamService, name: string): TeammateSummary {
  return service.execute({
    type: 'team.teammate.create',
    teammate: { ...BASE_DRAFT, name },
  }) as TeammateSummary
}

/** 直接落一对工单/执行作为夹具（尚无指派命令；PA-16 起才有命令入口）。 */
function seedTicket(db: TeamDatabase, id: string, state = 'open'): void {
  db.connection
    .prepare(
      `INSERT INTO tickets(id, team_id, project_key, legacy_id, title, state, payload_json, created_at)
       VALUES (?, 'team-default', 'demo', ?, ?, ?, '{}', '2026-12-01T00:00:00.000Z')`,
    )
    .run(id, id, id, state)
}

function seedAssignment(
  db: TeamDatabase,
  id: string,
  ticketId: string,
  teammateId: string,
  state: string,
): void {
  db.connection
    .prepare(
      `INSERT INTO assignments(
         id, team_id, project_key, ticket_id, legacy_id, state, payload_json, created_at, teammate_id
       ) VALUES (?, 'team-default', 'demo', ?, ?, ?, '{}', '2026-12-01T00:00:00.000Z', ?)`,
    )
    .run(id, ticketId, id, state, teammateId)
}

function assignmentTeammate(db: TeamDatabase, id: string): string | null {
  const row = db.connection
    .prepare('SELECT teammate_id AS teammateId FROM assignments WHERE id = ?')
    .get(id) as { teammateId: string | null }
  return row.teammateId
}

interface TransferRow {
  assignment_id: string
  from_teammate_id: string | null
  to_teammate_id: string
  reason: string
}

function transferRows(db: TeamDatabase): TransferRow[] {
  return db.connection
    .prepare(
      'SELECT assignment_id, from_teammate_id, to_teammate_id, reason FROM assignment_transfers ORDER BY id ASC',
    )
    .all() as TransferRow[]
}

describe('teammate archive preview', () => {
  it('counts unfinished assignments and the open tickets they belong to', () => {
    const { service, db } = makeService()
    const scout = createTeammate(service, 'Scout')
    const other = createTeammate(service, 'Atlas')

    seedTicket(db, 'ticket-open-a', 'open')
    seedTicket(db, 'ticket-open-b', 'open')
    seedTicket(db, 'ticket-ended', 'ended')
    seedAssignment(db, 'asg-pending', 'ticket-open-a', scout.id, 'pending')
    // 已结束的执行不算未完成，也不影响其工单计数
    seedAssignment(db, 'asg-ended', 'ticket-open-b', scout.id, 'ended')
    // 工单已结束但执行未完成：执行计数、工单不计数
    seedAssignment(db, 'asg-running', 'ticket-ended', scout.id, 'running')
    // 别人的执行不计入
    seedAssignment(db, 'asg-other', 'ticket-open-a', other.id, 'running')

    const preview = service.execute({
      type: 'team.teammate.archivePreview',
      teammateId: scout.id,
    }) as TeammateArchivePreview

    expect(preview).toEqual({
      teammateId: scout.id,
      openTickets: 1,
      openAssignments: 2,
    })
  })

  it('returns zeros when the teammate has no open work', () => {
    const { service } = makeService()
    const scout = createTeammate(service, 'Scout')

    const preview = service.execute({
      type: 'team.teammate.archivePreview',
      teammateId: scout.id,
    }) as TeammateArchivePreview

    expect(preview).toEqual({ teammateId: scout.id, openTickets: 0, openAssignments: 0 })
  })

  it('rejects preview of unknown or archived teammates', () => {
    const { service } = makeService()
    const scout = createTeammate(service, 'Scout')

    expectTeamError(
      () => service.execute({ type: 'team.teammate.archivePreview', teammateId: 'ghost' }),
      'teammateNotFound',
    )

    service.execute({ type: 'team.teammate.archive', teammateId: scout.id })
    expectTeamError(
      () => service.execute({ type: 'team.teammate.archivePreview', teammateId: scout.id }),
      'teammateArchived',
    )
  })
})

describe('teammate archive with handover', () => {
  it('archives a teammate with no open work and writes no transfer records', () => {
    const { service, db } = makeService(() => new Date('2026-12-04T08:00:00.000Z'))
    const scout = createTeammate(service, 'Scout')

    const archived = service.execute({
      type: 'team.teammate.archive',
      teammateId: scout.id,
    }) as TeammateSummary

    expect(archived.archivedAt).toBe('2026-12-04T08:00:00.000Z')
    // 从活跃投影消失
    expect(service.state().teammates.map((entry) => entry.id)).toEqual([])
    expect(transferRows(db)).toEqual([])
  })

  it('transfers unfinished assignments to Router by default and keeps audit records', () => {
    const { service, db } = makeService(() => new Date('2026-12-04T08:00:00.000Z'))
    const scout = createTeammate(service, 'Scout')
    seedTicket(db, 'ticket-1', 'open')
    seedAssignment(db, 'asg-open', 'ticket-1', scout.id, 'pending')
    seedAssignment(db, 'asg-done', 'ticket-1', scout.id, 'ended')

    const archived = service.execute({
      type: 'team.teammate.archive',
      teammateId: scout.id,
    }) as TeammateSummary

    expect(archived.archivedAt).toBe('2026-12-04T08:00:00.000Z')
    // 未完成执行归 Router；已结束执行保持原归属
    expect(assignmentTeammate(db, 'asg-open')).toBe(ROUTER_TEAMMATE_ID)
    expect(assignmentTeammate(db, 'asg-done')).toBe(scout.id)
    // 审计台账：一次交接一条记录，from/to/reason 完整
    expect(transferRows(db)).toEqual([
      {
        assignment_id: 'asg-open',
        from_teammate_id: scout.id,
        to_teammate_id: ROUTER_TEAMMATE_ID,
        reason: 'teammate-archived',
      },
    ])
  })

  it('transfers to the teammate named by handoverTeammateId', () => {
    const { service, db } = makeService(() => new Date('2026-12-04T08:00:00.000Z'))
    const scout = createTeammate(service, 'Scout')
    const atlas = createTeammate(service, 'Atlas')
    seedTicket(db, 'ticket-1', 'open')
    seedAssignment(db, 'asg-open', 'ticket-1', scout.id, 'running')

    const archived = service.execute({
      type: 'team.teammate.archive',
      teammateId: scout.id,
      handoverTeammateId: atlas.id,
    }) as TeammateSummary

    expect(archived.archivedAt).toBe('2026-12-04T08:00:00.000Z')
    expect(assignmentTeammate(db, 'asg-open')).toBe(atlas.id)
    expect(transferRows(db)).toEqual([
      {
        assignment_id: 'asg-open',
        from_teammate_id: scout.id,
        to_teammate_id: atlas.id,
        reason: 'teammate-archived',
      },
    ])
    // 交接结果可从接手队友的预览观察到
    const preview = service.execute({
      type: 'team.teammate.archivePreview',
      teammateId: atlas.id,
    }) as TeammateArchivePreview
    expect(preview).toMatchObject({ openTickets: 1, openAssignments: 1 })
  })

  it('rejects handover to self, unknown or archived teammates and changes nothing', () => {
    const { service, db } = makeService(() => new Date('2026-12-04T08:00:00.000Z'))
    const scout = createTeammate(service, 'Scout')
    const atlas = createTeammate(service, 'Atlas')
    seedTicket(db, 'ticket-1', 'open')
    seedAssignment(db, 'asg-open', 'ticket-1', scout.id, 'pending')

    // 交接给自己：拒绝
    expectTeamError(
      () =>
        service.execute({
          type: 'team.teammate.archive',
          teammateId: scout.id,
          handoverTeammateId: scout.id,
        }),
      'invalidTeammateInput',
    )
    // 未知的交接目标：拒绝
    expectTeamError(
      () =>
        service.execute({
          type: 'team.teammate.archive',
          teammateId: scout.id,
          handoverTeammateId: 'ghost',
        }),
      'teammateNotFound',
    )
    // 已归档的交接目标：拒绝
    service.execute({ type: 'team.teammate.archive', teammateId: atlas.id })
    expectTeamError(
      () =>
        service.execute({
          type: 'team.teammate.archive',
          teammateId: scout.id,
          handoverTeammateId: atlas.id,
        }),
      'teammateArchived',
    )

    // 三次拒绝都不留半归档状态：队友仍活跃、执行归属不变、无审计记录
    expect(service.state().teammates.map((entry) => entry.id)).toEqual([scout.id])
    expect(assignmentTeammate(db, 'asg-open')).toBe(scout.id)
    expect(transferRows(db)).toEqual([])
  })

  it('rolls the whole archive back when the write fails mid-transaction', () => {
    const { service, db } = makeService(() => new Date('2026-12-04T08:00:00.000Z'))
    const scout = createTeammate(service, 'Scout')
    seedTicket(db, 'ticket-1', 'open')
    seedAssignment(db, 'asg-open', 'ticket-1', scout.id, 'pending')

    // 审计表中途不可写：事务内的执行归属更新必须一并回滚
    db.connection.exec('DROP TABLE assignment_transfers')

    expectTeamError(
      () => service.execute({ type: 'team.teammate.archive', teammateId: scout.id }),
      'databaseUnavailable',
    )

    // 未出现半归档：队友仍活跃、执行归属未被改写
    expect(service.state().teammates.map((entry) => entry.id)).toEqual([scout.id])
    expect(assignmentTeammate(db, 'asg-open')).toBe(scout.id)
  })
})
