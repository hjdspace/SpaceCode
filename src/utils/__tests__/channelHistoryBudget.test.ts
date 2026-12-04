/**
 * 频道历史上下文预算测试（PA-19 #148）。
 *
 * 验收标准：频道历史注入有预算上限，不无限拼接。
 */
import { describe, expect, it } from 'vitest'
import { buildChannelHistoryContext, CHANNEL_HISTORY_BUDGET_CHARS } from '../channelHistoryBudget'
import type { ChannelMessageSummary } from '@/shared/channels/team'

function makeMsg(seq: number, body: string, authorId = 'tm-1'): ChannelMessageSummary {
  return {
    id: `msg-${seq}`,
    channelId: 'ch-1',
    authorId,
    authorKind: 'agent',
    body,
    replyToMessageId: null,
    seq,
    createdAt: `2026-12-01T00:00:${String(seq).padStart(2, '0')}.000Z`,
  }
}

describe('buildChannelHistoryContext', () => {
  it('returns empty string for empty messages', () => {
    expect(buildChannelHistoryContext([])).toBe('')
  })

  it('returns the full conversation when within budget', () => {
    const messages = [
      makeMsg(1, 'Hello'),
      makeMsg(2, 'World'),
    ]
    const ctx = buildChannelHistoryContext(messages)
    expect(ctx).toContain('Hello')
    expect(ctx).toContain('World')
  })

  it('truncates oldest messages when over budget', () => {
    // Create enough messages to exceed budget
    const longBody = 'x'.repeat(500)
    const messages: ChannelMessageSummary[] = []
    for (let i = 1; i <= 100; i++) {
      messages.push(makeMsg(i, `Msg ${i}: ${longBody}`))
    }
    const ctx = buildChannelHistoryContext(messages)
    // The result should be within budget (plus some overhead for formatting)
    expect(ctx.length).toBeLessThanOrEqual(CHANNEL_HISTORY_BUDGET_CHARS * 1.1)
    // Should keep the most recent messages
    expect(ctx).toContain('Msg 100')
    // Should not keep the oldest (Msg 1: but not Msg 10/11/100 which contain 'Msg 1')
    expect(ctx).not.toContain('Msg 1: ')
  })

  it('respects the budget constant', () => {
    expect(CHANNEL_HISTORY_BUDGET_CHARS).toBeGreaterThan(0)
    expect(CHANNEL_HISTORY_BUDGET_CHARS).toBeLessThanOrEqual(50000)
  })

  it('includes author identity in context', () => {
    const messages = [
      makeMsg(1, 'Hello', 'tm-1'),
      makeMsg(2, 'Hi there', 'tm-2'),
    ]
    const ctx = buildChannelHistoryContext(messages)
    expect(ctx).toContain('tm-1')
    expect(ctx).toContain('tm-2')
  })

  it('includes a header explaining the context', () => {
    const ctx = buildChannelHistoryContext([makeMsg(1, 'Hello')])
    expect(ctx.length).toBeGreaterThan(0)
    // Context should have some structural header
    expect(ctx).toContain('channel')
  })
})
