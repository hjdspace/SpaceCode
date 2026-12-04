/**
 * DM 消息写同步（PA-09 #138）：turn 管线 → SQLite。
 *
 * 只钉可观察行为：
 *  - append（用户消息发出）立即作为单条批量落库，不带 base64 附件字节；
 *  - patch 只标脏，落库发生在 persist/flush 时点，重写同一 message id
 *    （upsert）→ 流式收尾最终内容只落一份；
 *  - 并发 flush 合并成一批，不丢脏标记；
 *  - 命令失败时脏标记保留，下一次 flush 重试；
 *  - 非普通（非 DM）会话完全旁路，不产生任何 team 命令。
 */
import { describe, expect, it, vi } from 'vitest'
import { createTeamDmMessageSync } from '../teamDmMessageSync'
import type { Message } from '@/types'

const DM_SESSION = '11111111-2222-5333-8444-555555555555'
const NORMAL_SESSION = 'normal-1'

function dmMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'm-1',
    role: 'user',
    content: '你好',
    timestamp: 1,
    ...overrides,
  }
}

function makeDm(messages: Message[]) {
  return { sessionId: DM_SESSION, teammateId: 'tm-scout', messages }
}

describe('createTeamDmMessageSync', () => {
  it('sends the appended user message immediately as a single-message batch', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const message = dmMessage()
    const sync = createTeamDmMessageSync({ getDm: () => makeDm([message]), send })

    sync.onAppend(DM_SESSION, message)
    await sync.flush(DM_SESSION)

    expect(send).toHaveBeenCalledTimes(1)
    const [command] = send.mock.calls[0]
    expect(command).toEqual({
      type: 'team.dm.appendMessages',
      sessionId: DM_SESSION,
      teammateId: 'tm-scout',
      messages: [message],
    })
  })

  it('strips base64 image payloads before persisting but keeps the full content', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const message = dmMessage({
      content: '长回复'.repeat(4000),
      imageAttachments: [
        { id: 'img-1', name: 'shot.png', type: 'image', mimeType: 'image/png', previewUrl: 'data:image/png;base64,AAA', data: 'data:image/png;base64,BBB' },
      ],
    })
    const sync = createTeamDmMessageSync({ getDm: () => makeDm([message]), send })

    sync.onAppend(DM_SESSION, message)
    await sync.flush(DM_SESSION)

    const [command] = send.mock.calls[0]
    const sent: Message = command.messages[0]
    // 内容不截断 —— SQLite 是全文真相，8KB 截断是旧 localStorage 快照的约束
    expect(sent.content).toBe('长回复'.repeat(4000))
    expect(sent.imageAttachments![0]).toEqual({
      id: 'img-1',
      name: 'shot.png',
      type: 'image',
      mimeType: 'image/png',
      contentUrl: undefined,
    })
  })

  it('upserts the patched assistant message at flush time: final content once', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const assistant = dmMessage({ id: 'm-a', role: 'assistant', content: '部分' })
    const sync = createTeamDmMessageSync({
      getDm: () => makeDm([assistant]),
      send,
    })

    // 流式过程中的两次 patch 都只标脏，不落库
    assistant.content = '部分 + 一半'
    sync.onPatch(DM_SESSION, assistant.id)
    assistant.content = '最终回答'
    sync.onPatch(DM_SESSION, assistant.id)

    // 收尾（turn end → persist）一次性 upsert 最终内容
    await sync.flush(DM_SESSION)

    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0].messages).toEqual([
      expect.objectContaining({ id: 'm-a', content: '最终回答' }),
    ])
  })

  it('coalesces concurrent flushes into a single batch', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const user = dmMessage()
    const assistant = dmMessage({ id: 'm-a', role: 'assistant', content: '回答' })
    const sync = createTeamDmMessageSync({
      getDm: () => makeDm([user, assistant]),
      send,
    })

    sync.onPatch(DM_SESSION, assistant.id)
    const first = sync.flush(DM_SESSION)
    const second = sync.flush(DM_SESSION)
    await Promise.all([first, second])

    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0][0].messages.map((m: Message) => m.id)).toEqual(['m-a'])
  })

  it('keeps dirty ids for the next flush when the command fails', async () => {
    const send = vi.fn()
      .mockRejectedValueOnce(new Error('ipc down'))
      .mockResolvedValueOnce(undefined)
    const message = dmMessage()
    const sync = createTeamDmMessageSync({ getDm: () => makeDm([message]), send })

    sync.onPatch(DM_SESSION, message.id)
    await sync.flush(DM_SESSION).catch(() => {})
    expect(send).toHaveBeenCalledTimes(1)

    // 失败不清脏：下一次 flush 重试并成功
    await sync.flush(DM_SESSION)
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1][0].messages).toEqual([message])
  })

  it('ignores dirty ids whose messages already left memory', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const message = dmMessage()
    let messages: Message[] = [message]
    const sync = createTeamDmMessageSync({ getDm: () => makeDm(messages), send })

    sync.onPatch(DM_SESSION, 'm-gone')
    await sync.flush(DM_SESSION)

    // 内存上限（500 条）淘汰后 flush 不应当崩溃或发送空批次
    expect(send).not.toHaveBeenCalled()
    messages = [message]
    sync.onAppend(DM_SESSION, message)
    await sync.flush(DM_SESSION)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('bypasses non-DM sessions entirely', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    const sync = createTeamDmMessageSync({ getDm: () => null, send })

    const message = dmMessage()
    sync.onAppend(NORMAL_SESSION, message)
    sync.onPatch(NORMAL_SESSION, message.id)
    await sync.flush(NORMAL_SESSION)

    expect(send).not.toHaveBeenCalled()
  })

  it('splits oversized dirty sets into batches within the command limit', async () => {
    const send = vi.fn().mockResolvedValue(undefined)
    // 单会话内存上限 500 条：整段历史回填 / 长任务的脏集合都可能超过单命令上限 200
    const messages = Array.from({ length: 250 }, (_, i) => dmMessage({ id: `m-${i}` }))
    const sync = createTeamDmMessageSync({ getDm: () => makeDm(messages), send })

    for (const message of messages) sync.onPatch(DM_SESSION, message.id)
    await sync.flush(DM_SESSION)

    // 250 条按上限切块：200 + 50，顺序保持
    expect(send).toHaveBeenCalledTimes(2)
    const [first, second] = send.mock.calls.map(call => call[0].messages)
    expect(first).toHaveLength(200)
    expect(second.map((m: Message) => m.id)).toEqual(messages.slice(200).map(m => m.id))
    expect(first[0].id).toBe('m-0')
  })
})
