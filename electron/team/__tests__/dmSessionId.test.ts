// @vitest-environment node
/**
 * DM 会话 id 的跨进程一致性（#160）。
 *
 * 主进程投递队友消息时要按 teammateId 找到收件人的 DM 会话；渲染层用会话 id
 * 建会话、引擎按它落转录。两边算出的字符串必须逐位相同，否则投递会落进一个
 * 永远不会被打开的会话。渲染端没有 Node crypto（Web Crypto 异步），所以这里
 * 用 node:crypto 复算一遍两侧，钉死共享规则。
 */
import { describe, expect, it } from 'vitest'
import { teammateDmEngineSessionId } from '../dmSessionId'
// 渲染层那一侧的真实实现：主进程投递必须与它逐位一致，所以直接 import 它，
// 而不是在测试里手抄一遍摘要算法。
import { teammateDmSessionId } from '@/utils/teammateDmSessionId'

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

describe('teammateDmEngineSessionId', () => {
  it('derives a stable UUID-shaped session id', () => {
    const id = teammateDmEngineSessionId('tm-scout')
    expect(id).toMatch(UUID_SHAPE)
    expect(teammateDmEngineSessionId('tm-scout')).toBe(id)
    expect(teammateDmEngineSessionId('tm-atlas')).not.toBe(id)
  })

  it('matches the renderer derivation byte for byte', async () => {
    expect(teammateDmEngineSessionId('tm-scout')).toBe(await teammateDmSessionId('tm-scout'))
  })
})