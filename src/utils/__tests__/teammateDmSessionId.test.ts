/**
 * 队友 DM 会话 id 派生（PA-08 #137）。
 *
 * DM 是特殊类型的 chat session，id 必须跨重启稳定（引擎按 id 落 JSONL，
 * `--session-id` / `--resume` 才能接上历史）。同时 claude-code CLI 只接受
 * UUID 形态的会话 id，所以从 teammateId 派生稳定 UUID —— 与 Super Agent
 * 的 UUIDv5 做法（electron/superAgent/sessionId.ts）同一思路，只是渲染端
 * 只能用 Web Crypto 的 SHA-1（异步）。
 */
import { describe, expect, it } from 'vitest'
import { teammateDmSessionId } from '../teammateDmSessionId'

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('teammateDmSessionId', () => {
  it('derives a UUID-shaped id for a teammate', async () => {
    const id = await teammateDmSessionId('tm-1')
    expect(id).toMatch(UUID_SHAPE)
  })

  it('is stable across calls and restarts of the derivation', async () => {
    const first = await teammateDmSessionId('tm-scout')
    const second = await teammateDmSessionId('tm-scout')
    expect(second).toBe(first)
  })

  it('derives distinct ids for distinct teammates', async () => {
    const ids = await Promise.all([
      teammateDmSessionId('tm-scout'),
      teammateDmSessionId('tm-atlas'),
    ])
    expect(ids[0]).not.toBe(ids[1])
  })
})
