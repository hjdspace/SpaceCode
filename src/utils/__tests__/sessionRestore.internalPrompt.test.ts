import { describe, expect, it } from 'vitest'
import { wrapInternalEnginePrompt } from '@/shared/promptEnvelope'
import { buildMessagesFromHistory } from '../sessionRestore'

describe('internal assistant welcome history', () => {
  it('does not restore the hidden setup prompt as a user message', () => {
    const messages = buildMessagesFromHistory([
      {
        type: 'user',
        uuid: 'welcome-id',
        timestamp: '2026-12-07T00:00:00.000Z',
        message: { content: wrapInternalEnginePrompt('Introduce yourself briefly.') },
      },
      {
        type: 'assistant',
        uuid: 'reply-id',
        timestamp: '2026-12-07T00:00:01.000Z',
        message: { id: 'reply-id', content: [{ type: 'text', text: 'Hello, I am your assistant.' }] },
      },
    ])

    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({ role: 'assistant', content: 'Hello, I am your assistant.' })
  })
})
