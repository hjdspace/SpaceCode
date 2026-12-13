// @vitest-environment node
/**
 * Teammate 实体与模板快照导入（PA-04 #133）。
 *
 * 测试只打团队服务门面：命令进、投影出。断言的是持久化后重读、快照语义与
 * 稳定错误码，不直连 teammates 表内部实现。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService, type TeamService } from '../service'
import { TeamDomainError, type TeamErrorCode } from '../errors'
import {
  TEAMMATE_NAME_MAX_LENGTH,
  TEAMMATE_TITLE_MAX_LENGTH,
  type TeammateDraft,
  type TeammateTemplateDraft,
  type TeammateSummary,
} from '@/shared/channels/team'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-teammate-'))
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
}): TeamService {
  return createTeamService({
    db: options?.db ?? openDatabase(makeTempDir()),
    now: options?.now,
    newTeammateId: options?.newTeammateId,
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

const BASE_DRAFT: TeammateDraft = {
  name: 'Scout',
  title: 'Signals',
  provider: 'anthropic',
  model: 'claude-sonnet-4-20250514',
  instructions: 'Watch the signals and report back.',
}

function createTeammate(
  service: TeamService,
  draft: TeammateDraft = BASE_DRAFT,
): TeammateSummary {
  const result = service.execute({ type: 'team.teammate.create', teammate: draft })
  return result as TeammateSummary
}

describe('teammate create', () => {
  it('creates a blank teammate, persists it, and survives a restart', () => {
    const dir = makeTempDir()
    const first = openDatabase(dir)
    const service = makeService({
      db: first,
      now: () => new Date('2026-12-02T08:00:00.000Z'),
      newTeammateId: () => 'tm-1',
    })

    const teammate = createTeammate(service, { name: 'Scout', model: 'claude-sonnet-4-20250514' })

    expect(teammate).toMatchObject({
      id: 'tm-1',
      teamId: 'team-default',
      name: 'Scout',
      title: '',
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
      instructions: '',
      status: 'idle',
      archivedAt: null,
      directoryBindings: [],
      skills: [],
      mcpServers: [],
      permissionProfile: 'default',
      createdAt: '2026-12-02T08:00:00.000Z',
      updatedAt: '2026-12-02T08:00:00.000Z',
    })
    expect(teammate.avatarSeed).toMatch(/^teammate:tm-1$/)
    expect(teammate.avatarHue).toBeNull()
    expect(teammate.avatarColor).toBeNull()
    expect(teammate.avatarUrl).toBeNull()

    expect(service.state().teams).toHaveLength(1)
    expect(service.state().teammates).toEqual([teammate])

    first.close()
    const reopened = createTeamService({ db: openDatabase(dir) })
    expect(reopened.state().teammates).toEqual([teammate])
  })

  it('persists explicitly picked avatar shape/face and clears them back to null', () => {
    const dir = makeTempDir()
    const service = makeService({ db: openDatabase(dir) })
    const created = createTeammate(service, {
      ...BASE_DRAFT,
      avatarShape: 'meduse',
      avatarFace: 'timide',
    })
    expect(created.avatarShape).toBe('meduse')
    expect(created.avatarFace).toBe('timide')

    const cleared = service.execute({
      type: 'team.teammate.update',
      teammateId: created.id,
      patch: { avatarShape: null, avatarFace: null },
    }) as TeammateSummary
    expect(cleared.avatarShape).toBeNull()
    expect(cleared.avatarFace).toBeNull()
  })

  it('round-trips ordered backup models and defaults to an empty list', () => {
    const dir = makeTempDir()
    const db = openDatabase(dir)
    const service = makeService({ db })
    const backupModels = [
      { provider: 'openai', model: 'gpt-5', effort: 'medium' as const },
      { provider: 'anthropic', model: 'claude-opus-4-1', effort: 'max' as const },
    ]

    const plain = createTeammate(service, { ...BASE_DRAFT })
    expect(plain.backupModels).toEqual([])

    const created = createTeammate(service, { ...BASE_DRAFT, name: 'Backup', backupModels })
    expect(created.backupModels).toEqual(backupModels)

    // 重开数据库后顺序与内容不变（JSON 列表列）
    db.close()
    openDatabases.splice(openDatabases.indexOf(db), 1)
    const reopened = createTeamService({ db: openDatabase(dir) })
    expect(reopened.state().teammates.find(row => row.id === created.id)?.backupModels)
      .toEqual(backupModels)
  })

  it('keeps existing backups when a patch does not mention them', () => {
    const service = makeService()
    const backupModels = [{ provider: 'openai', model: 'gpt-5', effort: 'high' as const }]
    const created = createTeammate(service, { ...BASE_DRAFT, backupModels })

    const renamed = service.execute({
      type: 'team.teammate.update',
      teammateId: created.id,
      patch: { name: 'Renamed' },
    }) as TeammateSummary

    expect(renamed.name).toBe('Renamed')
    expect(renamed.backupModels).toEqual(backupModels)
  })

  it('dedupes backup models by provider/model and rejects invalid or oversized lists', () => {
    const service = makeService()
    const created = createTeammate(service, {
      ...BASE_DRAFT,
      backupModels: [
        { provider: 'openai', model: 'gpt-5', effort: 'high' },
        { provider: 'openai', model: 'gpt-5', effort: 'max' },
      ],
    })
    expect(created.backupModels).toEqual([{ provider: 'openai', model: 'gpt-5', effort: 'high' }])

    expectTeamError(
      () => createTeammate(service, {
        ...BASE_DRAFT,
        backupModels: [{ provider: 'openai', model: 'gpt-5', effort: 'turbo' as never }],
      }),
      'invalidTeammateInput',
    )

    const tooMany = Array.from({ length: 9 }, (_, index) => ({
      provider: 'openai',
      model: `gpt-${index}`,
      effort: 'high' as const,
    }))
    expectTeamError(
      () => createTeammate(service, { ...BASE_DRAFT, backupModels: tooMany }),
      'invalidTeammateInput',
    )
  })

  it('keeps the explicit teamId and rejects a team that does not exist', () => {
    const service = makeService()
    expectTeamError(
      () =>
        service.execute({
          type: 'team.teammate.create',
          teamId: 'missing-team',
          teammate: BASE_DRAFT,
        }),
      'teamNotFound',
    )
  })

  it('validates name, title, model, directory bindings, avatar and list fields', () => {
    const service = makeService()
    const cases: Array<[Record<string, unknown>, TeamErrorCode]> = [
      [{ ...BASE_DRAFT, name: '' }, 'invalidTeammateName'],
      [{ ...BASE_DRAFT, name: '   ' }, 'invalidTeammateName'],
      [{ ...BASE_DRAFT, name: 'x'.repeat(TEAMMATE_NAME_MAX_LENGTH + 1) }, 'invalidTeammateName'],
      [{ ...BASE_DRAFT, title: 'x'.repeat(TEAMMATE_TITLE_MAX_LENGTH + 1) }, 'invalidTeammateTitle'],
      [{ ...BASE_DRAFT, model: '' }, 'invalidTeammateModel'],
      [{ ...BASE_DRAFT, model: 'bad model with spaces' }, 'invalidTeammateModel'],
      [{ ...BASE_DRAFT, provider: '' }, 'invalidTeammateProvider'],
      [{ ...BASE_DRAFT, directoryBindings: ['relative/dir'] }, 'invalidDirectoryBinding'],
      [{ ...BASE_DRAFT, directoryBindings: [resolve('ok'), ''] }, 'invalidDirectoryBinding'],
      [{ ...BASE_DRAFT, avatarHue: 12 }, 'invalidAvatar'],
      [{ ...BASE_DRAFT, avatarColor: 'blue' }, 'invalidAvatar'],
      [{ ...BASE_DRAFT, avatarSeed: 'Upper Case' }, 'invalidAvatar'],
      [{ ...BASE_DRAFT, avatarShape: 'etoile' }, 'invalidAvatar'],
      [{ ...BASE_DRAFT, avatarFace: 'frisse' }, 'invalidAvatar'],
      [{ ...BASE_DRAFT, skills: 'officecli' }, 'invalidTeammateInput'],
      [{ ...BASE_DRAFT, mcpServers: [42] }, 'invalidTeammateInput'],
      [{ ...BASE_DRAFT, permissionProfile: 'trusted' }, 'invalidTeammateInput'],
    ]

    for (const [teammate, code] of cases) {
      expectTeamError(
        () => service.execute({ type: 'team.teammate.create', teammate }),
        code,
      )
    }

    expectTeamError(
      () => service.execute({ type: 'team.teammate.create', teammate: null }),
      'invalidTeammateInput',
    )
  })
})

describe('teammate update and archive', () => {
  it('edits an existing teammate and keeps the change after re-reading', () => {
    let clock = new Date('2026-12-02T08:00:00.000Z')
    const service = makeService({
      now: () => clock,
      newTeammateId: () => 'tm-1',
    })
    const created = createTeammate(service)

    clock = new Date('2026-12-02T09:00:00.000Z')
    const updated = service.execute({
      type: 'team.teammate.update',
      teammateId: created.id,
      patch: {
        name: 'Scout Prime',
        title: 'Team lead',
        reasoningEffort: 'max',
        directoryBindings: [resolve('workspace-a'), resolve('workspace-b')],
        skills: ['officecli'],
        mcpServers: ['mcp-docs'],
        permissionProfile: 'acceptEdits',
      },
    }) as TeammateSummary

    expect(updated).toMatchObject({
      id: created.id,
      name: 'Scout Prime',
      title: 'Team lead',
      reasoningEffort: 'max',
      directoryBindings: [resolve('workspace-a'), resolve('workspace-b')],
      skills: ['officecli'],
      mcpServers: ['mcp-docs'],
      permissionProfile: 'acceptEdits',
      createdAt: '2026-12-02T08:00:00.000Z',
      updatedAt: '2026-12-02T09:00:00.000Z',
    })
    expect(service.state().teammates).toEqual([updated])
  })

  it('resets the avatar seed to the teammate default when the seed is cleared', () => {
    const service = makeService({ newTeammateId: () => 'tm-1' })
    const created = createTeammate(service)

    service.execute({
      type: 'team.teammate.update',
      teammateId: created.id,
      patch: { avatarSeed: 'custom-seed' },
    })
    const reset = service.execute({
      type: 'team.teammate.update',
      teammateId: created.id,
      patch: { avatarSeed: '' },
    }) as TeammateSummary

    expect(reset.avatarSeed).toBe('teammate:tm-1')
  })

  it('rejects updates for unknown or archived teammates', () => {
    const service = makeService({ newTeammateId: () => 'tm-1' })

    expectTeamError(
      () => service.execute({ type: 'team.teammate.update', teammateId: 'ghost', patch: { name: 'x' } }),
      'teammateNotFound',
    )

    const created = createTeammate(service)
    service.execute({ type: 'team.teammate.archive', teammateId: created.id })

    expectTeamError(
      () => service.execute({ type: 'team.teammate.update', teammateId: created.id, patch: { name: 'x' } }),
      'teammateArchived',
    )
  })

  it('archives a teammate, hides it from the projection, and rejects a second archive', () => {
    const service = makeService({
      now: () => new Date('2026-12-02T08:00:00.000Z'),
      newTeammateId: () => 'tm-1',
    })
    const created = createTeammate(service)

    const archived = service.execute({
      type: 'team.teammate.archive',
      teammateId: created.id,
    }) as TeammateSummary

    expect(archived.archivedAt).toBe('2026-12-02T08:00:00.000Z')
    expect(service.state().teammates).toEqual([])
    expectTeamError(
      () => service.execute({ type: 'team.teammate.archive', teammateId: created.id }),
      'teammateArchived',
    )
  })
})

describe('teammate template import', () => {
  it('copies template fields as a snapshot and ignores later template changes', () => {
    const service = makeService({ newTeammateId: () => 'tm-atlas' })
    const template: TeammateTemplateDraft = {
      source: 'chat-agent',
      name: 'Atlas',
      title: 'Builder',
      instructions: 'Build the thing.',
      provider: 'anthropic',
      model: 'claude-sonnet-4-20250514',
      skills: ['officecli'],
      mcpServers: ['mcp-docs'],
      permissionProfile: 'bypassPermissions',
    }

    const imported = service.execute({
      type: 'team.teammate.import',
      template,
    }) as TeammateSummary

    expect(imported).toMatchObject({
      name: 'Atlas',
      title: 'Builder',
      instructions: 'Build the thing.',
      skills: ['officecli'],
      mcpServers: ['mcp-docs'],
      permissionProfile: 'bypassPermissions',
    })

    template.instructions = 'Changed after import.'
    template.skills!.push('rogue-skill')
    template.name = 'Renamed template'

    const [persisted] = service.state().teammates
    expect(persisted).toMatchObject({
      name: 'Atlas',
      instructions: 'Build the thing.',
      skills: ['officecli'],
    })
  })

  it('accepts Work Assistant sources and rejects unknown sources', () => {
    const service = makeService()
    const imported = service.execute({
      type: 'team.teammate.import',
      template: {
        source: 'work-assistant',
        name: 'Docx Writer',
        model: 'claude-sonnet-4-20250514',
        instructions: 'Write documents.',
      },
    }) as TeammateSummary

    expect(imported.name).toBe('Docx Writer')

    expectTeamError(
      () =>
        service.execute({
          type: 'team.teammate.import',
          template: { source: 'mystery', name: 'Nope', model: 'm' },
        }),
      'invalidTeammateTemplate',
    )
  })
})

describe('teammate projection', () => {
  it('publishes a projection event after each write', () => {
    const service = makeService({ newTeammateId: () => 'tm-1' })
    const events: Array<{ seq: number; reason: string; teammates: TeammateSummary[] }> = []
    service.subscribe((event) => events.push(event))

    expect(events[0]).toMatchObject({ seq: 0, reason: 'snapshot', teammates: [] })

    createTeammate(service)

    expect(events).toHaveLength(2)
    expect(events[1]).toMatchObject({ seq: 1, reason: 'changed' })
    expect(events[1].teammates).toHaveLength(1)
  })
})
