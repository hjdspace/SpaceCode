// @vitest-environment node
/**
 * 频道上下文包构建器（#165）。
 *
 * 纯函数：输入频道事实 / 任务 / 成员 / 游标 / 消息 / 摘要，输出结构化 prompt 文本。
 * 这里用表驱动覆盖预算边界、摘要与转录互斥、单条截断引用、per-member 差异。
 */
import { describe, expect, it } from 'vitest'
import {
  CHANNEL_CONTEXT_BUDGET_CHARS,
  CHANNEL_CONTEXT_MESSAGE_TRUNCATE_CHARS,
  CHANNEL_CONTEXT_TRANSCRIPT_BUDGET_CHARS,
  CHANNEL_CONTEXT_TRANSCRIPT_SHARE,
  buildChannelContextPackage,
  type ChannelContextFacts,
  type ChannelContextMessage,
  type ChannelContextSummary,
  type ChannelContextTask,
} from '../channelContextPackage'

const facts: ChannelContextFacts = {
  id: 'ch-1',
  name: 'general',
  purpose: 'PURPOSE_UNIQUE 协同落地',
  instructions: 'INSTRUCTIONS_UNIQUE 先说结论',
  coordinatorId: 'tm-a',
  members: [
    { id: 'local-user', name: '我', title: '', role: 'human', archivedAt: null },
    { id: 'tm-a', name: 'Alice', title: '项目经理', role: 'agent', archivedAt: null },
    { id: 'tm-b', name: 'Bob', title: '前端', role: 'agent', archivedAt: null },
  ],
}

const task: ChannelContextTask = {
  id: 'task-1',
  title: '修复登录',
  body: '排查登录失败并给出结论',
  assigneeId: 'tm-a',
  requestMessageId: null,
}

const member = { id: 'tm-a', name: 'Alice' }

function makeMessages(
  count: number,
  options: { bodyLength?: number; startSeq?: number; authorId?: string } = {},
): ChannelContextMessage[] {
  const { bodyLength = 40, startSeq = 1, authorId = 'tm-b' } = options
  return Array.from({ length: count }, (_, index) => {
    const seq = startSeq + index
    return {
      id: `msg-${seq}`,
      seq,
      authorId,
      authorKind: 'agent' as const,
      body: `消息${seq}-${'x'.repeat(Math.max(0, bodyLength - 6))}`,
      replyToMessageId: null,
      createdAt: '2026-12-05T10:00:00.000Z',
    }
  })
}

describe('buildChannelContextPackage', () => {
  it('没有消息时只给出频道事实与当前任务', () => {
    const pkg = buildChannelContextPackage({
      facts,
      task,
      member,
      cursor: 0,
      messages: [],
      summaries: [],
    })
    expect(pkg.text).toContain('## 频道事实')
    expect(pkg.text).toContain('## 当前任务')
    expect(pkg.text).toContain('修复登录')
    expect(pkg.text).toContain('排查登录失败并给出结论')
    expect(pkg.includedMessageIds).toEqual([])
    expect(pkg.summaryRange).toBeNull()
    expect(pkg.text.length).toBeLessThanOrEqual(CHANNEL_CONTEXT_BUDGET_CHARS)
  })

  it('500 条长消息的频道：上下文不超预算，且最新 10 条与任务指派都在', () => {
    const messages = makeMessages(500, { bodyLength: 200 })
    const pkg = buildChannelContextPackage({
      facts,
      task,
      member,
      cursor: 0,
      messages,
      summaries: [],
    })

    expect(pkg.text.length).toBeLessThanOrEqual(CHANNEL_CONTEXT_BUDGET_CHARS)
    expect(pkg.text).toContain('指派给：tm-a（Alice）')
    expect(pkg.text).toContain('排查登录失败并给出结论')

    const latestTen = messages.slice(-10).map((message) => message.id)
    for (const id of latestTen) {
      expect(pkg.includedMessageIds).toContain(id)
    }
    // 转录被预算截住：更旧的消息既没有原文，也被登记为待摘要范围。
    expect(pkg.droppedMessageIds.length).toBeGreaterThan(0)
    expect(pkg.summaryRange).not.toBeNull()
    expect(pkg.summaryRange?.fromSeq).toBe(1)
  })

  it('成员自己的上一条回复不重复注入', () => {
    const messages = makeMessages(6, { startSeq: 1 })
    // tm-a 自己的最后一条回复
    messages.push({
      id: 'msg-7',
      seq: 7,
      authorId: 'tm-a',
      authorKind: 'agent',
      body: 'OWN_LAST_REPLY 我已经看完',
      replyToMessageId: null,
      createdAt: '2026-12-05T10:00:01.000Z',
    })
    messages.push({
      id: 'msg-8',
      seq: 8,
      authorId: 'tm-b',
      authorKind: 'agent',
      body: '别人说的新消息',
      replyToMessageId: null,
      createdAt: '2026-12-05T10:00:02.000Z',
    })

    const pkg = buildChannelContextPackage({
      facts,
      task,
      member,
      cursor: 0,
      messages,
      summaries: [],
    })

    expect(pkg.text).not.toContain('OWN_LAST_REPLY')
    expect(pkg.includedMessageIds).not.toContain('msg-7')
    expect(pkg.includedMessageIds).toContain('msg-8')
  })

  it('超长消息按单条阈值截断，并给出 messageId + offset 供按需读全文', () => {
    const longBody = 'L'.repeat(CHANNEL_CONTEXT_MESSAGE_TRUNCATE_CHARS + 6_000)
    const messages: ChannelContextMessage[] = [
      {
        id: 'msg-long',
        seq: 12,
        authorId: 'tm-b',
        authorKind: 'agent',
        body: longBody,
        replyToMessageId: null,
        createdAt: '2026-12-05T10:00:00.000Z',
      },
    ]

    const pkg = buildChannelContextPackage({
      facts,
      task,
      member,
      cursor: 0,
      messages,
      summaries: [],
    })

    expect(pkg.truncated).toHaveLength(1)
    expect(pkg.truncated[0]).toMatchObject({
      messageId: 'msg-long',
      seq: 12,
      offset: CHANNEL_CONTEXT_MESSAGE_TRUNCATE_CHARS,
      totalLength: longBody.length,
    })
    expect(pkg.text).toContain('messageId=msg-long')
    expect(pkg.text).toContain(`offset=${CHANNEL_CONTEXT_MESSAGE_TRUNCATE_CHARS}`)
    // 上下文里只保留截断段，不携带全文。
    expect(pkg.text.length).toBeLessThan(longBody.length)
    expect(pkg.includedMessageIds).toContain('msg-long')
  })

  it('被摘要覆盖的消息不再以原文出现（摘要与转录互斥）', () => {
    const messages = makeMessages(20, { startSeq: 1 })
    const summaries: ChannelContextSummary[] = [
      {
        sequence: 1,
        throughSeq: 15,
        sourceMessageIds: messages.slice(0, 15).map((message) => message.id),
        summary: 'SUMMARY_UNIQUE 前 15 条达成的决定',
      },
    ]

    const pkg = buildChannelContextPackage({
      facts,
      task,
      member,
      cursor: 0,
      messages,
      summaries,
    })

    expect(pkg.text).toContain('SUMMARY_UNIQUE')
    expect(pkg.summarizedMessageIds).toHaveLength(15)
    for (const id of pkg.summarizedMessageIds) {
      expect(pkg.includedMessageIds).not.toContain(id)
    }
    expect(pkg.text).not.toContain(messages[0].body)
    // 摘要边界之后的消息仍是原文。
    expect(pkg.includedMessageIds).toContain('msg-20')
    // 已覆盖区间不再要求补摘要。
    expect(pkg.summaryRange).toBeNull()
  })

  it('频道事实未变化时只给指纹指针，不重复展开事实块', () => {
    const first = buildChannelContextPackage({
      facts,
      task,
      member,
      cursor: 0,
      messages: [],
      summaries: [],
    })
    expect(first.text).toContain('PURPOSE_UNIQUE')

    const second = buildChannelContextPackage({
      facts,
      task,
      member,
      cursor: 0,
      messages: [],
      summaries: [],
      lastFactsFingerprint: first.factsFingerprint,
    })
    expect(second.factsFingerprint).toBe(first.factsFingerprint)
    expect(second.text).toContain('与上一轮一致')
    expect(second.text).not.toContain('PURPOSE_UNIQUE')
  })

  it('游标之后的消息标记为新消息', () => {
    const messages = makeMessages(3, { startSeq: 8 })
    const pkg = buildChannelContextPackage({
      facts,
      task,
      member,
      cursor: 9,
      messages,
      summaries: [],
    })

    const lines = pkg.text.split('\n')
    const lineFor = (seq: number) => lines.find((line) => line.includes(`seq ${seq} `)) ?? ''
    expect(lineFor(8)).not.toContain('| 新')
    expect(lineFor(10)).toContain('| 新')
  })

  it('转录预算固定为总预算的四分之一，并据此给出待摘要区间', () => {
    expect(CHANNEL_CONTEXT_TRANSCRIPT_SHARE).toBe(0.25)
    expect(CHANNEL_CONTEXT_TRANSCRIPT_BUDGET_CHARS).toBe(
      Math.floor(CHANNEL_CONTEXT_BUDGET_CHARS * CHANNEL_CONTEXT_TRANSCRIPT_SHARE),
    )

    const messages = makeMessages(30, { bodyLength: 5_000 })
    const pkg = buildChannelContextPackage({
      facts,
      task,
      member,
      cursor: 0,
      messages,
      summaries: [],
    })

    const oldestIncluded = Math.min(
      ...messages
        .filter((message) => pkg.includedMessageIds.includes(message.id))
        .map((message) => message.seq),
    )
    expect(pkg.summaryRange).toEqual({ fromSeq: 1, toSeq: oldestIncluded - 1 })
    expect(pkg.includedMessageIds.length).toBeLessThan(messages.length)
  })
})
