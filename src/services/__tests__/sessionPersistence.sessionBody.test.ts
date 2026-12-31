/**
 * 落盘分片：会话索引（chat_sessions_v2）与「有转录真相源的会话的消息骨架 + 队友转录」分开存。
 *
 * 索引里 383 个会话的消息骨架 + 队友转录尾部合计 12.3M 字符，每次保存都要整体
 * 序列化并重写（实测 1465ms，阻塞渲染主线程）。这部分数据按会话独立，一次操作
 * 通常只改动其中一个会话 —— 按会话分键、只写内容变化的键，写入量与变化的会话数
 * 成正比。非引擎会话没有转录真相源，消息仍完整留在索引里。
 */
import { nextTick, reactive, watchEffect } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { loadSessionsFromStorage, prepareSessionsForStorage, saveSessionsToStorage } from '../sessionPersistence'
import type { Message, Session } from '@/types'

const INDEX_KEY = 'chat_sessions_v2'
const BODY_PREFIX = 'chat_session_body_v1:'

function message(n: number, overrides: Partial<Message> = {}): Message {
  return { id: `m-${n}`, role: n % 2 ? 'user' : 'assistant', content: `消息 ${n}`, timestamp: n, ...overrides }
}

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 's-1',
    title: 'Engine chat',
    messages: [message(1), message(2), message(3)],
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

function indexSessions(): Session[] {
  return JSON.parse(localStorage.getItem(INDEX_KEY) || '[]')
}

function bodyOf(id: string): { messages?: Message[]; teammateTranscripts?: Record<string, Message[]> } | null {
  const raw = localStorage.getItem(BODY_PREFIX + id)
  return raw ? JSON.parse(raw) : null
}

describe('saveSessionsToStorage session bodies', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.restoreAllMocks()
  })

  it('keeps message bodies of transcript-backed sessions out of the index', () => {
    const engine = session({ engineSessionId: 'eng-1' })

    expect(saveSessionsToStorage([engine])).toBe(true)

    expect(indexSessions()[0].messages).toEqual([])
    expect(bodyOf('s-1')?.messages?.map(m => m.id)).toEqual(['m-1', 'm-2', 'm-3'])
  })

  it('restores the slimmed skeleton and the tail from the session body on load', () => {
    const engine = session({
      engineSessionId: 'eng-1',
      messages: Array.from({ length: 8 }, (_, i) => message(i + 1)),
    })
    saveSessionsToStorage([engine])

    const [loaded] = loadSessionsFromStorage()

    // 骨架：JSONL 重建不了的前端 metadata 按位置合并回重建消息
    expect(loaded.messages.map(m => m.role)).toEqual(engine.messages.map(m => m.role))
    expect(loaded.messages[0].content).toBe('')
    // 尾部正文：转录缺失时的兜底显示
    expect(loaded.messages[7].content).toBe('消息 8')
  })

  it('round-trips teammate transcripts through the session body', () => {
    const engine = session({
      engineSessionId: 'eng-1',
      teammateTranscripts: { 'worker-1': [message(7), message(8)] },
    })
    saveSessionsToStorage([engine])

    expect(indexSessions()[0].teammateTranscripts).toBeUndefined()
    expect(bodyOf('s-1')?.teammateTranscripts?.['worker-1'].map(m => m.content)).toEqual(['消息 7', '消息 8'])
    expect(loadSessionsFromStorage()[0].teammateTranscripts?.['worker-1']).toHaveLength(2)
  })

  it('keeps full messages inline for sessions without a transcript source', () => {
    const local = session()

    saveSessionsToStorage([local])

    expect(indexSessions()[0].messages.map(m => m.content)).toEqual(['消息 1', '消息 2', '消息 3'])
    expect(bodyOf('s-1')).toBeNull()
  })

  it('writes only the changed session body on the next save', () => {
    const a = session({ id: 'a', engineSessionId: 'eng-a' })
    const b = session({ id: 'b', engineSessionId: 'eng-b' })
    saveSessionsToStorage([a, b])
    const setItem = vi.spyOn(Storage.prototype, 'setItem')

    a.messages[0].content = 'edited'
    expect(saveSessionsToStorage([a, b])).toBe(true)

    const writtenKeys = setItem.mock.calls.map(call => call[0])
    expect(writtenKeys).toContain(BODY_PREFIX + 'a')
    expect(writtenKeys).not.toContain(BODY_PREFIX + 'b')
    expect(writtenKeys).toContain(INDEX_KEY)
    // 会话体未变的会话同样不把消息骨架留在索引里
    expect(indexSessions().map(s => s.messages)).toEqual([[], []])
    expect(loadSessionsFromStorage().find(s => s.id === 'a')?.messages[0].content).toBe('edited')
  })

  it('does not rewrite a body that is already stored in the same form', async () => {
    // 上一次运行写出的会话体：本次启动后首次保存不应把全部会话体重写一遍
    const engine = session({ id: 'kept', engineSessionId: 'eng-1' })
    saveSessionsToStorage([engine])
    const stored = localStorage.getItem(BODY_PREFIX + 'kept')
    vi.resetModules()
    const freshPersistence = await import('../sessionPersistence')
    const fresh = freshPersistence.loadSessionsFromStorage()
    const setItem = vi.spyOn(Storage.prototype, 'setItem')

    expect(freshPersistence.saveSessionsToStorage(fresh)).toBe(true)

    expect(localStorage.getItem(BODY_PREFIX + 'kept')).toBe(stored)
    expect(setItem.mock.calls.map(call => call[0])).not.toContain(BODY_PREFIX + 'kept')
  })

  it('removes the body of a session that is no longer saved', () => {
    const gone = session({ id: 'gone', engineSessionId: 'eng-1' })
    saveSessionsToStorage([gone])
    expect(bodyOf('gone')).not.toBeNull()

    expect(saveSessionsToStorage([])).toBe(true)

    expect(bodyOf('gone')).toBeNull()
  })

  it('keeps transcript tails for only the most recent teammates of a session', () => {
    // 尾部只用于重开面板瞬间的显示连续性；按「每个队友 6 条」保留时，95 个队友的会话
    // 一个就有 3MB，每次保存都要把它们全部序列化一遍来比较
    const transcripts = Object.fromEntries(
      Array.from({ length: 6 }, (_, t) => [
        `worker-${t}`,
        Array.from({ length: 10 }, (_, i) => message(t * 100 + i)),
      ]),
    )
    const engine = session({ engineSessionId: 'eng-1', teammateTranscripts: transcripts })

    const out = prepareSessionsForStorage([engine])[0].teammateTranscripts!

    const withContent = Object.entries(out)
      .filter(([, msgs]) => msgs.some(m => m.content !== ''))
      .map(([id]) => id)
    expect(withContent).toEqual(['worker-2', 'worker-3', 'worker-4', 'worker-5'])
    // 未保留尾部的队友仍保留骨架（条数不变）
    expect(out['worker-0']).toHaveLength(10)
  })

  it('reads session data without tracking reactive dependencies', async () => {
    // 保存若经响应式代理逐层读取，会话体越大越慢（实测 383 个会话每次 700ms+），
    // 且在 effect 里调用时会订阅全部消息字段
    const engine = reactive(session({ id: 'reactive', engineSessionId: 'eng-1' }))
    let runs = 0
    const stop = watchEffect(() => {
      runs++
      saveSessionsToStorage([engine])
    })

    expect(runs).toBe(1)
    engine.messages[0].content = 'changed'
    await nextTick()
    expect(runs).toBe(1)
    stop()
  })

  it('loads legacy snapshots that keep message skeletons inline', () => {
    localStorage.setItem(INDEX_KEY, JSON.stringify([session({ engineSessionId: 'eng-1' })]))

    const [loaded] = loadSessionsFromStorage()

    expect(loaded.messages.map(m => m.content)).toEqual(['消息 1', '消息 2', '消息 3'])
  })
})
