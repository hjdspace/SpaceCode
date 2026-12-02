/**
 * team renderer api 的两路行为：electronAPI 在场 → 直通主进程 / 缺席 → 保守默认。
 * 非桌面运行时没有团队库：读投影返回空状态，写命令返回 unavailable 信封而非抛错。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { teamNamespace } from '@/shared/channels/team'

const CHANNELS = Object.keys(teamNamespace.channels)
const EVENTS = Object.keys(teamNamespace.events)

const H = vi.hoisted(() => ({
  electronAPI: null as Record<string, Record<string, (...a: unknown[]) => unknown>> | null,
  isH5: false,
}))

vi.mock('../_context', () => ({
  get electronAPI() {
    return H.electronAPI
  },
  get _isH5Mode() {
    return H.isH5
  },
}))

type TeamModule = typeof import('../team')

async function importFresh(): Promise<TeamModule> {
  vi.resetModules()
  return import('../team')
}

function makeFake() {
  const m: Record<string, (...a: unknown[]) => unknown> = {}
  for (const k of CHANNELS) m[k] = vi.fn((...a: unknown[]) => Promise.resolve({ ok: true, __args: a }))
  for (const k of EVENTS) m[k] = vi.fn((..._a: unknown[]) => () => {})
  H.electronAPI = { team: m }
  return m
}

beforeEach(() => {
  H.electronAPI = null
  H.isH5 = false
})

describe('team renderer api', () => {
  it('electronAPI 在场时每个 invoke 方法按原参直通主进程', async () => {
    const fake = makeFake()
    const { team } = await importFresh()
    const arg = { type: 'team.state' }

    for (const k of CHANNELS) {
      ;(team as unknown as Record<string, (...a: unknown[]) => unknown>)[k](arg)
      expect(fake[k]).toHaveBeenCalledWith(arg)
    }
  })

  it('electronAPI 在场时事件订阅转发主进程并返回退订函数', async () => {
    const fake = makeFake()
    const { team } = await importFresh()

    for (const k of EVENTS) {
      const cb = vi.fn()
      const unsub = (team as unknown as Record<string, (cb: unknown) => () => void>)[k](cb)
      expect(fake[k]).toHaveBeenCalledWith(cb)
      expect(typeof unsub).toBe('function')
    }
  })

  it('electronAPI 缺席时读投影返回空状态与不可用健康报告', async () => {
    const { team } = await importFresh()
    const t = team as unknown as Record<string, (...a: unknown[]) => unknown>

    await expect(t.state()).resolves.toMatchObject({ ok: true, value: { seq: 0, teams: [] } })
    await expect(t.health()).resolves.toMatchObject({
      ok: true,
      value: { ok: false, integrity: 'unavailable' },
    })
    await expect(t.command({ type: 'team.state' })).resolves.toMatchObject({
      ok: false,
      error: { code: 'unavailable', i18nKey: 'team.errors.unavailable' },
    })
  })

  it('electronAPI 缺席时事件订阅退化为 noop 退订', async () => {
    const { team } = await importFresh()

    for (const k of EVENTS) {
      const unsub = (team as unknown as Record<string, (cb: unknown) => () => void>)[k](() => {})
      expect(typeof unsub).toBe('function')
      unsub()
    }
  })
})
