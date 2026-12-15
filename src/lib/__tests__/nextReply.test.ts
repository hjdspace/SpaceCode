// nextReply 纯规则引擎特征化测试：候选选择只看最后一条 assistant 消息的
// 错误/工具报错/警告与结尾问号，不发任何请求（PiBot next-reply 同款约束）。
import { describe, expect, it } from 'vitest'
import { nextReply } from '@/lib/nextReply'
import type { Message } from '@/types'

const SID = 's1'

function msg(partial: Partial<Message> & { id: string; role: Message['role'] }): Message {
  return { content: '', timestamp: 1, ...partial }
}

describe('nextReply · 前置条件', () => {
  it('空会话 / 无会话 id 返回 null', () => {
    expect(nextReply(SID, [])).toBeNull()
    expect(nextReply(null, [msg({ id: 'a1', role: 'assistant' })])).toBeNull()
  })

  it('最后一条是 user 消息（回合进行中）返回 null', () => {
    const messages = [
      msg({ id: 'u1', role: 'user', content: 'hi' }),
      msg({ id: 'a1', role: 'assistant', content: 'hello' }),
      msg({ id: 'u2', role: 'user', content: 'again' }),
    ]
    expect(nextReply(SID, messages)).toBeNull()
  })

  it('会话里没有 user 消息返回 null', () => {
    const messages = [msg({ id: 'a1', role: 'assistant', content: 'welcome' })]
    expect(nextReply(SID, messages)).toBeNull()
  })
})

describe('nextReply · 候选选择', () => {
  it('metadata.error → investigate', () => {
    const messages = [
      msg({ id: 'u1', role: 'user', content: 'do it' }),
      msg({ id: 'a1', role: 'assistant', content: 'failed', metadata: { error: { message: 'boom' } } as Message['metadata'] }),
    ]
    expect(nextReply(SID, messages)?.key).toBe('investigate')
  })

  it('工具调用报错 → investigate', () => {
    const messages = [
      msg({ id: 'u1', role: 'user', content: 'run tests' }),
      msg({
        id: 'a1',
        role: 'assistant',
        content: 'done-ish',
        toolCalls: [{ id: 't1', name: 'Bash', input: {}, status: 'error' }],
      }),
    ]
    expect(nextReply(SID, messages)?.key).toBe('investigate')
  })

  it('metadata.warning → investigate', () => {
    const messages = [
      msg({ id: 'u1', role: 'user', content: 'go' }),
      msg({ id: 'a1', role: 'assistant', content: 'partially', metadata: { warning: 'tool still running' } }),
    ]
    expect(nextReply(SID, messages)?.key).toBe('investigate')
  })

  it('结尾问号（中英文）→ clarify', () => {
    const base = [msg({ id: 'u1', role: 'user', content: 'hi' })]
    expect(nextReply(SID, [...base, msg({ id: 'a1', role: 'assistant', content: '要用哪种方案?' })])?.key).toBe('clarify')
    expect(nextReply(SID, [...base, msg({ id: 'a2', role: 'assistant', content: 'Which one do you prefer? ' })])?.key).toBe('clarify')
  })

  it('默认 → nextSteps', () => {
    const messages = [
      msg({ id: 'u1', role: 'user', content: 'hi' }),
      msg({ id: 'a1', role: 'assistant', content: 'All checks passed.' }),
    ]
    expect(nextReply(SID, messages)?.key).toBe('nextSteps')
  })

  it('错误优先于问号：报错且以问号结尾仍选 investigate', () => {
    const messages = [
      msg({ id: 'u1', role: 'user', content: 'hi' }),
      msg({ id: 'a1', role: 'assistant', content: '要继续吗?', metadata: { error: { message: 'x' } } as Message['metadata'] }),
    ]
    expect(nextReply(SID, messages)?.key).toBe('investigate')
  })
})

describe('nextReply · 候选 id', () => {
  it('id = sessionId:lastMessageId，随最后一条消息变化', () => {
    const messages = [
      msg({ id: 'u1', role: 'user', content: 'hi' }),
      msg({ id: 'a1', role: 'assistant', content: 'ok' }),
    ]
    expect(nextReply(SID, messages)).toMatchObject({ id: 's1:a1', key: 'nextSteps' })

    messages.push(msg({ id: 'u2', role: 'user', content: 'more' }), msg({ id: 'a2', role: 'assistant', content: 'done' }))
    expect(nextReply(SID, messages)?.id).toBe('s1:a2')
  })
})
