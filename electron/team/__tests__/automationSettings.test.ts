// @vitest-environment node
/**
 * 本地脚本开关命令（#168）。
 *
 * 门面只负责：校验队友身份 / 配额范围、写开关行、发投影、通知宿主重建服务。
 * 服务器的起停与凭据生命周期在 `@electron/automation/service` 的测试里覆盖。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService, type TeamService } from '../service'
import { TeamDomainError, type TeamErrorCode } from '../errors'
import type { TeammateSummary } from '@/shared/channels/team'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeService(options: {
  onAutomationSettingsChanged?: (teammateId: string) => void
} = {}): TeamService {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-automation-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return createTeamService({
    db,
    ...(options.onAutomationSettingsChanged
      ? { onAutomationSettingsChanged: options.onAutomationSettingsChanged }
      : {}),
  })
}

function expectTeamError(run: () => unknown, code: TeamErrorCode): void {
  try {
    run()
  } catch (err) {
    expect(err).toBeInstanceOf(TeamDomainError)
    expect((err as TeamDomainError).code).toBe(code)
    return
  }
  throw new Error(`expected TeamDomainError(${code})`)
}

function createTeammate(service: TeamService): TeammateSummary {
  return service.execute({
    type: 'team.teammate.create',
    teammate: { name: 'Scout', model: 'claude-sonnet-4-20250514' },
  }) as TeammateSummary
}

describe('team.automation.set', () => {
  it('默认未开启；开启后投影带上开关与配额，并通知宿主', () => {
    const onChanged = vi.fn()
    const service = makeService({ onAutomationSettingsChanged: onChanged })
    const teammate = createTeammate(service)

    expect(service.state().automation).toEqual({})

    const result = service.execute({
      type: 'team.automation.set',
      teammateId: teammate.id,
      enabled: true,
      runsPerHour: 5,
    })
    expect(result).toEqual({ enabled: true, runsPerHour: 5 })
    expect(service.state().automation[teammate.id]).toEqual({ enabled: true, runsPerHour: 5 })
    expect(onChanged).toHaveBeenCalledWith(teammate.id)
  })

  it('缺省 runsPerHour 保留既有值（首次落默认 30）', () => {
    const service = makeService()
    const teammate = createTeammate(service)

    service.execute({ type: 'team.automation.set', teammateId: teammate.id, enabled: true })
    expect(service.state().automation[teammate.id]).toEqual({ enabled: true, runsPerHour: 30 })

    service.execute({
      type: 'team.automation.set',
      teammateId: teammate.id,
      enabled: true,
      runsPerHour: 12,
    })
    service.execute({ type: 'team.automation.set', teammateId: teammate.id, enabled: false })
    expect(service.state().automation[teammate.id]).toEqual({ enabled: false, runsPerHour: 12 })
  })

  it('配额越界 / 类型错误是 invalidCommand', () => {
    const service = makeService()
    const teammate = createTeammate(service)

    expectTeamError(() => service.execute({
      type: 'team.automation.set',
      teammateId: teammate.id,
      enabled: true,
      runsPerHour: 0,
    }), 'invalidCommand')
    expectTeamError(() => service.execute({
      type: 'team.automation.set',
      teammateId: teammate.id,
      enabled: true,
      runsPerHour: 5000,
    }), 'invalidCommand')
    expectTeamError(() => service.execute({
      type: 'team.automation.set',
      teammateId: teammate.id,
      enabled: 'yes',
    } as unknown as Parameters<TeamService['execute']>[0]), 'invalidCommand')
  })

  it('未知队友 404；已归档队友拒绝开启', () => {
    const service = makeService()
    expectTeamError(() => service.execute({
      type: 'team.automation.set',
      teammateId: 'missing',
      enabled: true,
    }), 'teammateNotFound')

    const teammate = createTeammate(service)
    service.execute({ type: 'team.teammate.archive', teammateId: teammate.id })
    expectTeamError(() => service.execute({
      type: 'team.automation.set',
      teammateId: teammate.id,
      enabled: true,
    }), 'teammateArchived')
  })
})
