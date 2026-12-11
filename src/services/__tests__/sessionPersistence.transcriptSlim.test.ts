/**
 * localStorage 快照对引擎会话（有 engineSessionId = 引擎侧存在 JSONL 转录）的口径：
 * 消息体只保留 JSONL 重建不了的部分 —— 前端特有 metadata（hydrate 按助手位置合并
 * 回重建消息）+ 尾部 TRANSCRIPT_BACKED_TAIL 条正文（转录缺失时的兜底显示）。
 *
 * 全量深拷贝 + 序列化是渲染主线程上最大的长任务来源（实测 4 个已水合大会话
 * 每次保存 0.5-0.9s，切会话 / 打字 / 滚轮期间触发即全应用冻结），瘦身把落盘
 * 降回索引级成本。非引擎会话没有转录真相源，保持全量持久化。
 */
import { describe, expect, it } from 'vitest'
import { prepareSessionsForStorage, saveSessionsToStorage, loadSessionsFromStorage } from '../sessionPersistence'
import type { Message, Session } from '@/types'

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

describe('prepareSessionsForStorage with transcript-backed engine sessions', () => {
  it('slims non-tail messages to role+timestamp+metadata, keeping the array sequence for position-aligned metadata merge', () => {
    const msgs = Array.from({ length: 10 }, (_, i) => message(i))
    const engine = session({ engineSessionId: 'eng-1', messages: msgs })

    const prepared = prepareSessionsForStorage([engine])

    const out = prepared[0].messages
    // 序列完整保留：hydrate 的 metadata 按位置合并依赖完整的助手消息序列
    expect(out.map(m => m.id)).toEqual(msgs.map(m => m.id))
    // 尾部 TRANSCRIPT_BACKED_TAIL 条保留正文，其余只留骨架
    expect(out[0].content).toBe('')
    expect(out[3].content).toBe('')
    for (let i = 4; i < 10; i++) expect(out[i].content).toBe(`消息 ${i}`)
    // role/timestamp 保留（位置对齐与排序依赖）
    expect(out[0].role).toBe('assistant')
    expect(out[0].timestamp).toBe(0)
  })

  it('drops tool payloads and reasoning from slimmed messages', () => {
    const heavy = message(0, {
      toolCalls: [{ id: 'tc', name: 'Bash', input: {}, status: 'completed', output: 'x'.repeat(5000) }],
      toolResults: [{ id: 'tr', output: 'y'.repeat(5000) }],
      reasoning: { content: 'r'.repeat(3000), startTime: 0 },
      timelineEvents: [{ id: 'tl', type: 'text', timestamp: 0, status: 'completed', content: 'c' }],
    })
    const engine = session({ engineSessionId: 'eng-1', messages: [heavy, message(1), message(2), message(3), message(4), message(5), message(6), message(7)] })

    const out = prepareSessionsForStorage([engine])[0].messages
    expect(out[0].toolCalls).toBeUndefined()
    expect(out[0].toolResults).toBeUndefined()
    expect(out[0].reasoning).toBeUndefined()
    expect(out[0].timelineEvents).toBeUndefined()
  })

  it('keeps content of user messages carrying a genui submission (hydrate restores the fold marker by content match)', () => {
    const submission = message(0, {
      role: 'user',
      metadata: { genUiSubmission: { cardId: 'card-1', summary: '提交了卡片', payload: {}, collapsed: true } },
    })
    const filler = Array.from({ length: 10 }, (_, i) => message(i + 1))
    const engine = session({ engineSessionId: 'eng-1', messages: [submission, ...filler] })

    const out = prepareSessionsForStorage([engine])[0].messages
    expect(out[0].content).toBe('消息 0')
    expect(out[0].metadata?.genUiSubmission).toEqual({ cardId: 'card-1', summary: '提交了卡片', payload: {}, collapsed: true })
  })

  it('keeps frontend metadata (duration/genUiCards) on slimmed messages for the hydrate position merge', () => {
    const old = message(0, {
      role: 'assistant',
      metadata: { duration: 1234, genUiCards: [{ id: 'card-1', schema: {}, protocolVersion: 1 }] },
    })
    const filler = Array.from({ length: 8 }, (_, i) => message(i + 1))
    const engine = session({ engineSessionId: 'eng-1', messages: [old, ...filler] })

    const out = prepareSessionsForStorage([engine])[0].messages
    expect(out[0].metadata?.duration).toBe(1234)
    expect(out[0].metadata?.genUiCards).toEqual([{ id: 'card-1', schema: {}, protocolVersion: 1 }])
  })

  it('does not mutate the live store sessions while slimming', () => {
    const msgs = Array.from({ length: 10 }, (_, i) => message(i))
    const engine = session({ engineSessionId: 'eng-1', messages: msgs })

    prepareSessionsForStorage([engine])

    // store 里的活消息不受落盘瘦身牵连（卡片预算驱逐同理，见 slimPersistedMessage）
    expect(engine.messages[0].content).toBe('消息 0')
    expect(engine.messages[9].content).toBe('消息 9')
  })

  it('honors transcriptBacked=true for legacy sessions without engineSessionId (recoverSessionsFromHistory marks them at boot)', () => {
    const msgs = Array.from({ length: 10 }, (_, i) => message(i))
    const legacy = session({ messages: msgs })

    const out = prepareSessionsForStorage([{ ...legacy, transcriptBacked: true }])[0].messages
    expect(out[0].content).toBe('')
    expect(out[9].content).toBe('消息 9')
  })

  it('slims teammateTranscripts of backed sessions (hydrate rebuilds them from the transcript)', () => {
    const transcripts = {
      'worker-1': Array.from({ length: 10 }, (_, i) => message(i)),
    }
    const engine = session({ engineSessionId: 'eng-1', teammateTranscripts: transcripts })

    const out = prepareSessionsForStorage([engine])[0].teammateTranscripts!
    expect(out['worker-1'].length).toBe(10)
    expect(out['worker-1'][0].content).toBe('')
    expect(out['worker-1'][9].content).toBe('消息 9')
    // store 里的转录不受牵连
    expect(transcripts['worker-1'][0].content).toBe('消息 0')
  })
})

describe('prepareSessionsForStorage for sessions without a transcript source', () => {
  it('keeps full message payloads for non-engine sessions', () => {
    const heavy = message(0, { content: 'x'.repeat(20_000) })
    const local = session({ messages: [heavy, message(1)] })

    const out = prepareSessionsForStorage([local])[0].messages
    // 全量保留（仍受既有 8KB 截断规则约束）
    expect(out[0].content.startsWith('x')).toBe(true)
    expect(out[0].content.endsWith('[Truncated for storage]')).toBe(true)
    expect(out[1].content).toBe('消息 1')
  })

  it('keeps engine sessions with no engineSessionId and no transcriptBacked flag (engine never wrote a transcript) full', () => {
    const engine = session({ messages: [message(1), message(2), message(3)] })

    const out = prepareSessionsForStorage([engine])[0].messages
    expect(out.every(m => m.content !== '')).toBe(true)
  })

  it('keeps teammateTranscripts untouched for sessions without a transcript source', () => {
    const transcripts = { 'worker-1': [message(1), message(2)] }
    const local = session({ messages: [message(1)], teammateTranscripts: transcripts })

    const out = prepareSessionsForStorage([local])[0].teammateTranscripts!
    expect(out['worker-1'][0].content).toBe('消息 1')
    expect(out['worker-1'][1].content).toBe('消息 2')
  })
})

describe('saveSessionsToStorage �Ự������', () => {
  // ���α���֮��δ��ĻỰӦ�����ϴ����л������ stringify����
  // ���˵ĻỰ���������ݡ��� O(N) ȫ�������л��س���
  it('�ڶ��α���δ��Ự���л��棬�����Կ���������', () => {
    localStorage.clear()
    const mkSession = (id: string, content: string) => ({
      id,
      title: id,
      messages: [
        { id: `${id}-m1`, role: 'user', content, timestamp: 1 },
        { id: `${id}-m2`, role: 'assistant', content: 'ok', timestamp: 2 },
      ],
      createdAt: 1,
      updatedAt: 2,
      workingDirectory: 'D:/repo',
      processStatus: 'none',
      isTabOpen: true,
      lastActivityAt: 2,
      mode: 'code',
    })
    const a = mkSession('cache-a', 'first question')
    const b = mkSession('cache-b', 'second question')

    expect(saveSessionsToStorage([a, b] as never)).toBe(true)
    const meta1 = JSON.parse(localStorage.getItem('chat_sessions_v2_meta') || '{}')
    expect(meta1.count).toBe(2)

    // δ���ٴ棺���л���·������������һ��
    expect(saveSessionsToStorage([a, b] as never)).toBe(true)

    // a ����Ϣ���ˣ�����ʧЧ������������
    a.messages[0].content = 'edited question'
    expect(saveSessionsToStorage([a, b] as never)).toBe(true)

    const loaded = loadSessionsFromStorage()
    expect(loaded).toHaveLength(2)
    const aLoaded = loaded.find(s => s.id === 'cache-a')
    expect(aLoaded?.messages[0]?.content).toBe('edited question')
  })
})
