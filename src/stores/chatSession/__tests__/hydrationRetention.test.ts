import { describe, expect, it } from 'vitest'
import type { Message, Session } from '@/types'
import {
  DEFAULT_HYDRATION_KEEP_RECENT,
  selectHydrationEvictions,
  slimSessionForHydrationEviction,
} from '../hydrationRetention'

function candidate(overrides: Partial<Parameters<typeof selectHydrationEvictions>[0][number]> = {}) {
  return {
    id: 's',
    hydrated: true,
    canRehydrate: true,
    pinned: false,
    lastAccessedAt: 1,
    ...overrides,
  }
}

describe('selectHydrationEvictions', () => {
  it('只在可再水合、未钉住的已水合会话里淘汰最久未访问的，保留最近 K 个', () => {
    const picked = selectHydrationEvictions([
      candidate({ id: 'old', lastAccessedAt: 1 }),
      candidate({ id: 'mid', lastAccessedAt: 2 }),
      candidate({ id: 'new', lastAccessedAt: 3 }),
      candidate({ id: 'mid2', lastAccessedAt: 4 }),
    ], 2)

    expect(picked).toEqual(['old', 'mid'])
  })

  it('钉住会话 / 不可再水合 / 未水合 / 正在水合（pinned）永不淘汰', () => {
    const picked = selectHydrationEvictions([
      candidate({ id: 'pinned', pinned: true, lastAccessedAt: 0 }),
      candidate({ id: 'no-source', canRehydrate: false, lastAccessedAt: 0 }),
      candidate({ id: 'not-hydrated', hydrated: false, lastAccessedAt: 0 }),
      candidate({ id: 'new', lastAccessedAt: 4 }),
    ], 1)

    expect(picked).toEqual([])
  })

  it('数量不超过 K 时不淘汰', () => {
    const picked = selectHydrationEvictions([
      candidate({ id: 'a', lastAccessedAt: 1 }),
      candidate({ id: 'b', lastAccessedAt: 2 }),
    ], DEFAULT_HYDRATION_KEEP_RECENT)

    expect(picked).toEqual([])
  })
})

describe('slimSessionForHydrationEviction', () => {
  function makeSession(overrides: Partial<Session> = {}): Session {
    const messages: Message[] = Array.from({ length: 10 }, (_, i) => ({
      id: `m${i}`,
      role: i === 1 ? 'assistant' : 'user',
      content: `content-${i}-` + 'x'.repeat(500),
      timestamp: i,
      ...(i === 1
        ? {
            metadata: { duration: 1234, genUiCards: [{ id: 'card-1' }] },
          }
        : {}),
      ...(i === 9
        ? {
            toolCalls: [
              {
                id: 'tc1',
                name: 'Bash',
                input: { command: 'ls' },
                output: 'o'.repeat(9000),
                status: 'completed',
              },
            ],
            imageAttachments: [
              { id: 'img1', name: 'a.png', type: 'image/png', previewUrl: 'data:image/png;base64,AAA', data: 'data:image/png;base64,AAA' },
            ],
          }
        : {}),
    })) as Message[]
    return {
      id: 'session-1',
      title: 't',
      messages,
      createdAt: 1,
      updatedAt: 10,
      workingDirectory: '/tmp',
      transcriptBacked: true,
      ...overrides,
    } as Session
  }

  it('transcriptBacked 会话替换为瘦身视图：保留骨架 metadata 与尾部，剥离旧正文与图片 base64', () => {
    const session = makeSession()
    const snapshot = slimSessionForHydrationEviction(session)

    expect(snapshot).not.toBeNull()
    expect(snapshot!.messages).toHaveLength(10)
    // 头部旧消息被瘦身：正文清空但 metadata 保留
    expect(snapshot!.messages[0].content).toBe('')
    expect(snapshot!.messages[1].content).toBe('')
    expect(snapshot!.messages[1].metadata?.duration).toBe(1234)
    expect(snapshot!.messages[1].metadata?.genUiCards?.[0]?.id).toBe('card-1')
    // 尾部保留正文，但工具输出已截断、图片 base64 已剥离
    expect(snapshot!.messages[9].content.length).toBeGreaterThan(0)
    expect(snapshot!.messages[9].toolCalls?.[0].output?.length).toBeLessThan(9000)
    const tailImages = snapshot!.messages[9].imageAttachments as unknown as Array<Record<string, unknown>>
    expect(tailImages[0].previewUrl).toBeUndefined()
    expect(tailImages[0].data).toBeUndefined()
    // 原会话对象不被修改
    expect(session.messages[0].content.length).toBeGreaterThan(0)
    expect((session.messages[9].imageAttachments as unknown as Array<Record<string, unknown>>)[0].data).toBeDefined()
  })

  it('没有转录真相源的会话返回 null（不能丢失唯一消息）', () => {
    const session = makeSession({ transcriptBacked: false, engineSessionId: undefined })
    expect(slimSessionForHydrationEviction(session)).toBeNull()
  })

  it('引擎会话（engineSessionId）即使未打标 transcriptBacked 也可瘦身', () => {
    const session = makeSession({ transcriptBacked: false, engineSessionId: 'engine-1' })
    expect(slimSessionForHydrationEviction(session)).not.toBeNull()
  })
})
