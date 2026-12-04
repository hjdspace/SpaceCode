/**
 * localStorage 快照对 DM 会话的口径（PA-09 #138）：只留索引，不留消息。
 *
 * DM 消息的真相在团队域 SQLite（appendMessages upsert + 分页水合），
 * 旧快照路径继续承载会话索引（标题/目录/模型），但消息再进快照就是
 * 双份真相 —— 加载时会与 SQLite 水合页互相干扰。
 */
import { describe, expect, it } from 'vitest'
import { prepareSessionsForStorage } from '../sessionPersistence'
import type { Message, Session } from '@/types'

function message(n: number): Message {
  return { id: `m-${n}`, role: 'user', content: `消息 ${n}`, timestamp: n }
}

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 's-1',
    title: 'Scout',
    messages: [message(1), message(2)],
    createdAt: 1,
    updatedAt: 2,
    workingDirectory: 'D:/repo',
    processStatus: 'none',
    isTabOpen: true,
    lastActivityAt: 2,
    mode: 'code',
    ...overrides,
  }
}

describe('prepareSessionsForStorage with teammate DM sessions', () => {
  it('keeps only the session index for DM sessions: messages live in SQLite', () => {
    const dm = session({ id: 'dm-1', sessionType: 'teammateDm' })

    const prepared = prepareSessionsForStorage([dm])

    expect(prepared[0].messages).toEqual([])
    // 索引字段保留：侧边栏与下次打开仍能找回会话
    expect(prepared[0].title).toBe('Scout')
    expect(prepared[0].sessionType).toBe('teammateDm')
  })

  it('keeps messages for normal sessions untouched by the DM rule', () => {
    const normal = session({ id: 'chat-1', sessionType: 'chat' })

    const prepared = prepareSessionsForStorage([normal])

    expect(prepared[0].messages.map(m => m.id)).toEqual(['m-1', 'm-2'])
  })

  it('does not mutate the live session objects while stripping DM messages', () => {
    const dm = session({ id: 'dm-1', sessionType: 'teammateDm' })

    prepareSessionsForStorage([dm])

    // store 里的活消息不受落盘动作牵连（落盘只写副本）
    expect(dm.messages).toHaveLength(2)
  })
})
