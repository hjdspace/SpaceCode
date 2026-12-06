import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const { command } = vi.hoisted(() => ({
  command: vi.fn(),
}))

vi.mock('@/services/electronAPI', () => ({
  api: { team: { command } },
}))

import { useChannelStore } from '../channel'

describe('channel store messages', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    command.mockReset()
    command.mockResolvedValue({
      ok: true,
      value: {
        id: 'message-1',
        channelId: 'channel-1',
        authorId: 'teammate-1',
        authorKind: 'agent',
        body: 'Reply from teammate',
        replyToMessageId: 'source-1',
        seq: 2,
        createdAt: '2026-12-06T00:00:00.000Z',
      },
    })
  })

  it('stores assistant replies with their author and source message', async () => {
    const store = useChannelStore()

    const sent = await store.sendAgentMessage(
      'channel-1',
      'Reply from teammate',
      'teammate-1',
      'source-1',
    )

    expect(command).toHaveBeenCalledWith(expect.objectContaining({
      type: 'team.channel.sendMessage',
      channelId: 'channel-1',
      authorId: 'teammate-1',
      authorKind: 'agent',
      body: 'Reply from teammate',
      replyToMessageId: 'source-1',
    }))
    expect(sent?.replyToMessageId).toBe('source-1')
    expect(store.getMessages('channel-1')).toMatchObject([
      { role: 'assistant', content: 'Reply from teammate' },
    ])
  })
})
