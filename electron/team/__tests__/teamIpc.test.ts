// @vitest-environment node
/**
 * 团队 IPC 注册面（PA-03 #132）：
 *  - wire channel 与 shared 定义一致（preload 派生同名）；
 *  - 从 ipcMain 注册的真实回调往返命令，稳定错误码以结果信封返回；
 *  - 投影事件经 team:projection 广播到所有窗口并带 seq。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const probe = vi.hoisted(() => ({
  handlers: {} as Record<string, (...args: unknown[]) => unknown>,
  handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
    probe.handlers[channel] = handler
  }),
  send: vi.fn(),
}))

vi.mock('electron', () => ({
  ipcMain: { handle: probe.handle },
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: probe.send } }],
  },
}))

vi.mock('../../infra/logger', () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}))

import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService } from '../service'
import { registerTeamIPCHandlers } from '../teamIpc'
import {
  TEAM_PREFIX,
  type TeamHealthReport,
  type TeamResult,
  type TeamState,
} from '@/shared/channels/team'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeService() {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-ipc-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return createTeamService({ db })
}

function invoke(
  method: string,
  ...args: unknown[]
): Promise<TeamResult<TeamState | TeamHealthReport>> {
  const handler = probe.handlers[`${TEAM_PREFIX}${method}`] as (
    ...a: unknown[]
  ) => TeamResult<TeamState | TeamHealthReport>
  return Promise.resolve(handler(null, ...args))
}

beforeEach(() => {
  probe.handlers = {}
  probe.handle.mockClear()
  probe.send.mockClear()
})

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('registerTeamIPCHandlers', () => {
  it('registers state, health and command on the shared team prefix', () => {
    registerTeamIPCHandlers(makeService())

    expect(probe.handle).toHaveBeenCalledWith(`${TEAM_PREFIX}state`, expect.any(Function))
    expect(probe.handle).toHaveBeenCalledWith(`${TEAM_PREFIX}health`, expect.any(Function))
    expect(probe.handle).toHaveBeenCalledWith(`${TEAM_PREFIX}command`, expect.any(Function))
  })

  it('round-trips an empty state and health report through the handlers', async () => {
    registerTeamIPCHandlers(makeService())

    const state = await invoke('state')
    const health = await invoke('health')

    expect(state).toEqual({
      ok: true,
      value: {
        seq: 0,
        asOf: expect.any(Number),
        teams: [],
        teammates: [],
        layout: { revision: 0, groups: [], memberAssignments: {}, memberOrder: [] },
        dmUnread: {},
        automation: {},
      },
    })
    if (!health.ok) throw new Error(`unexpected health error: ${health.error.code}`)
    expect(health.value).toMatchObject({ ok: true, schemaVersion: expect.any(Number) })
  })

  it('returns stable error codes instead of leaking exceptions', async () => {
    registerTeamIPCHandlers(makeService())

    const invalidTeam = await invoke('state', '')
    const unknown = await invoke('command', { type: 'team.nope' })
    const invalid = await invoke('command', {})

    expect(invalidTeam).toMatchObject({
      ok: false,
      error: {
        code: 'invalidTeamId',
        category: 'refused',
        i18nKey: 'team.errors.invalidTeamId',
        known: true,
      },
    })
    expect(unknown).toMatchObject({ ok: false, error: { code: 'unknownCommand', known: true } })
    expect(invalid).toMatchObject({ ok: false, error: { code: 'invalidCommand', known: true } })
  })

  it('dispatches commands through the facade', async () => {
    registerTeamIPCHandlers(makeService())

    const state = await invoke('command', { type: 'team.state' })
    const health = await invoke('command', { type: 'team.health' })

    if (!state.ok) throw new Error(`unexpected state error: ${state.error.code}`)
    if (!health.ok) throw new Error(`unexpected health error: ${health.error.code}`)
    expect((state.value as TeamState).teams).toEqual([])
    expect(health.value).toMatchObject({ ok: true })
  })

  it('broadcasts projection snapshots with seq to all windows', () => {
    const service = makeService()
    registerTeamIPCHandlers(service)

    expect(probe.send).toHaveBeenCalledWith(
      `${TEAM_PREFIX}projection`,
      expect.objectContaining({ seq: 0, reason: 'snapshot', teams: [] }),
    )

    service.publish('changed')

    expect(probe.send).toHaveBeenCalledWith(
      `${TEAM_PREFIX}projection`,
      expect.objectContaining({ seq: 1, reason: 'changed', teams: [] }),
    )
  })
})
