/**
 * 队友投递落地与自动回流（#160）— 纯函数与编排，不依赖 Pinia / Electron。
 *
 * 这里钉的是 DM 里「队友交接触发什么」：
 *  - 投递消息长什么样（展示全部交给 HandoffBlock 的折叠块）；
 *  - 收件人的引擎看到什么正文（来源、消息 id、是否要回、回复协议）；
 *  - 回合收口后是否要把答案自动回传给请求方（对应 OpenBot
 *    `auto-result:<turnId>:<messageId>`）：显式 send_message 优先，其次自动回流，
 *    `expectsReply:false` 永远不回流。
 */
import { describe, expect, it } from 'vitest'
import type { Message } from '@/types'
import type { TeamDeliveryEvent } from '@/shared/channels/team'
import {
  buildDeliveryPrompt,
  buildTeamDeliveryMessage,
  createTeamDeliveryOrchestrator,
  resolveDeliveryReply,
} from '../teamAgentDelivery'
import { teamAgentDeliveryMessageId } from '@/shared/teamAgentTools'

function event(overrides: Partial<TeamDeliveryEvent> = {}): TeamDeliveryEvent {
  return {
    messageId: 'mbx-1',
    teamId: 'team-default',
    fromTeammateId: 'tm-alice',
    fromTeammateName: 'Alice',
    toTeammateId: 'tm-bob',
    sessionId: 'sess-bob',
    body: 'Please summarize the docs',
    expectsReply: true,
    replyToMessageId: null,
    relayDepth: 0,
    createdAt: '2026-12-05T09:00:00.000Z',
    ...overrides,
  }
}

describe('buildTeamDeliveryMessage', () => {
  it('renders the delivery as a collapsed handoff block with the reply protocol', () => {
    const message = buildTeamDeliveryMessage(event())
    expect(message.id).toBe(teamAgentDeliveryMessageId('mbx-1'))
    expect(message.role).toBe('user')
    expect(message.content).toBe('')
    expect(message.metadata?.handoffMessages).toEqual([
      expect.objectContaining({
        sourceName: 'Alice',
        body: 'Please summarize the docs',
        expectsReply: true,
      }),
    ])
    expect(message.metadata?.teamDelivery).toEqual({
      mailboxMessageId: 'mbx-1',
      teamId: 'team-default',
      fromTeammateId: 'tm-alice',
      fromTeammateName: 'Alice',
      expectsReply: true,
      replyToMessageId: null,
    })
  })

  it('marks info-only deliveries so the block shows the right expectation', () => {
    const message = buildTeamDeliveryMessage(event({ expectsReply: false }))
    expect(message.metadata?.handoffMessages?.[0]?.expectsReply).toBe(false)
  })
})

describe('buildDeliveryPrompt', () => {
  it('tells the recipient the whole request and the reply protocol', () => {
    const prompt = buildDeliveryPrompt(event({ messageId: 'mbx-42' }))
    expect(prompt).toContain('Message from teammate Alice (tm-alice).')
    expect(prompt).toContain('Message ID: mbx-42')
    expect(prompt).toContain('replyToMessageId "mbx-42"')
    expect(prompt).toContain('expectsReply false')
    expect(prompt).toContain('--- teammate message ---')
    expect(prompt.endsWith('Please summarize the docs')).toBe(true)
  })

  it('does not ask for a reply on an info-only delivery', () => {
    const prompt = buildDeliveryPrompt(event({ expectsReply: false }))
    expect(prompt).toContain('This message expects no reply')
    expect(prompt).not.toContain('replyToMessageId "mbx-1"')
  })
})

function deliveryMessage(overrides: Partial<Message['metadata']> = {}): Message {
  const message = buildTeamDeliveryMessage(event())
  message.metadata = { ...message.metadata, ...overrides }
  return message
}

describe('resolveDeliveryReply', () => {
  it('auto-replies with this turn answer when no send_message was used', () => {
    const decision = resolveDeliveryReply([
      deliveryMessage(),
      { id: 'a-1', role: 'assistant', content: 'The docs cover instal', timestamp: 1 },
    ])
    expect(decision).toMatchObject({
      kind: 'auto-reply',
      turnId: 'a-1',
      recipientTeammateId: 'tm-alice',
      text: 'The docs cover instal',
    })
  })

  it('does not auto-reply when the recipient already called send_message back', () => {
    const decision = resolveDeliveryReply([
      deliveryMessage(),
      {
        id: 'a-1',
        role: 'assistant',
        content: '',
        timestamp: 1,
        toolCalls: [{
          id: 't-1',
          name: 'mcp__spacecode-team__send_message',
          input: { recipientAgentIds: ['tm-alice'], replyToMessageId: 'mbx-1', expectsReply: false },
          status: 'completed',
        }],
      },
    ])
    expect(decision).toMatchObject({ kind: 'answered' })
  })

  it('never auto-replies to an info-only delivery', () => {
    const decision = resolveDeliveryReply([
      deliveryMessage({ teamDelivery: { ...deliveryMessage().metadata!.teamDelivery!, expectsReply: false } }),
      { id: 'a-1', role: 'assistant', content: 'noted', timestamp: 1 },
    ])
    expect(decision).toBeNull()
  })

  it('answers an older unanswered request once the newest one is answered', () => {
    const first = buildTeamDeliveryMessage(event({ messageId: 'mbx-old' }))
    const second = buildTeamDeliveryMessage(event({ messageId: 'mbx-new' }))
    second.metadata = {
      ...second.metadata,
      teamDelivery: { ...second.metadata!.teamDelivery!, answered: true },
    }
    const decision = resolveDeliveryReply([
      first,
      second,
      { id: 'a-1', role: 'assistant', content: 'result for old', timestamp: 1 },
    ])
    expect(decision).toMatchObject({
      kind: 'auto-reply',
      recipientTeammateId: 'tm-alice',
      text: 'result for old',
    })
    if (decision?.kind === 'auto-reply') {
      expect(decision.delivery.mailboxMessageId).toBe('mbx-old')
    }
  })

  it('does not treat a new task to the same sender as a reply to the request', () => {
    const decision = resolveDeliveryReply([
      deliveryMessage(),
      {
        id: 'a-1',
        role: 'assistant',
        content: 'Here is the summary.',
        timestamp: 1,
        toolCalls: [{
          id: 't-1',
          name: 'mcp__spacecode-team__send_message',
          // 指向另一条消息：不是对本次请求的回复，所以本轮仍要自动回流
          input: { recipientAgentIds: ['tm-alice'], replyToMessageId: 'mbx-other', expectsReply: true },
          status: 'completed',
        }],
      },
    ])
    expect(decision).toMatchObject({ kind: 'auto-reply', text: 'Here is the summary.' })
  })

  it('never auto-replies twice for the same delivery', () => {
    const delivery = deliveryMessage()
    delivery.metadata = {
      ...delivery.metadata,
      teamDelivery: { ...delivery.metadata!.teamDelivery!, answered: true },
    }
    expect(resolveDeliveryReply([
      delivery,
      { id: 'a-1', role: 'assistant', content: 'done', timestamp: 1 },
    ])).toBeNull()
  })

  it('does nothing when the turn produced no answer', () => {
    expect(resolveDeliveryReply([deliveryMessage()])).toBeNull()
  })
})

describe('createTeamDeliveryOrchestrator', () => {
  it('appends the delivery message, then wakes the recipient DM with the enveloped prompt', async () => {
    const dispatched: Array<{ sessionId: string; prompt: string }> = []
    const appended: string[] = []
    const orchestrator = createTeamDeliveryOrchestrator({
      teammateById: () => ({
        id: 'tm-bob',
        name: 'Bob',
        title: '',
        teamId: 'team-default',
        instructions: '',
        provider: 'anthropic',
        model: 'm',
        reasoningEffort: 'medium',
        avatarSeed: 's',
        avatarHue: null,
        avatarColor: null,
        avatarUrl: null,
        avatarShape: null,
        avatarFace: null,
        directoryBindings: [],
        skills: [],
        mcpServers: [],
        permissionProfile: 'default',
        status: 'idle',
        archivedAt: null,
        createdAt: '',
        updatedAt: '',
      }),
      ensureDmSession: async () => ({ id: 'sess-bob', messages: [] }),
      isBusy: () => false,
      hasMessage: () => false,
      appendMessage: (_sessionId, message) => { appended.push(message.id) },
      dispatch: async (sessionId, prompt) => { dispatched.push({ sessionId, prompt }) },
    })

    await orchestrator.handle(event())

    expect(appended).toEqual(['team-delivery-mbx-1'])
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]!.sessionId).toBe('sess-bob')
    expect(dispatched[0]!.prompt).toContain('Please summarize the docs')
  })

  it('queues a delivery that arrives during a live turn and replays it afterwards', async () => {
    let busy = true
    const dispatched: string[] = []
    const orchestrator = createTeamDeliveryOrchestrator({
      teammateById: () => ({ id: 'tm-bob', name: 'Bob' } as never),
      ensureDmSession: async () => ({ id: 'sess-bob', messages: [] }),
      isBusy: () => busy,
      hasMessage: () => false,
      appendMessage: () => {},
      dispatch: async (_sessionId, prompt) => { dispatched.push(prompt) },
    })

    await orchestrator.handle(event())
    expect(dispatched).toHaveLength(0)

    busy = false
    await orchestrator.flushPending('sess-bob')
    expect(dispatched).toHaveLength(1)
  })

  it('does not wake the recipient for an info-only delivery and keeps it for the next turn', async () => {
    const dispatched: string[] = []
    const orchestrator = createTeamDeliveryOrchestrator({
      teammateById: () => ({ id: 'tm-bob', name: 'Bob' } as never),
      ensureDmSession: async () => ({ id: 'sess-bob', messages: [] }),
      isBusy: () => false,
      hasMessage: () => false,
      appendMessage: () => {},
      dispatch: async (_sessionId, prompt) => { dispatched.push(prompt) },
    })

    await orchestrator.handle(event({ expectsReply: false }))
    expect(dispatched).toHaveLength(0)
    expect(orchestrator.takeQueuedContext('sess-bob')).toHaveLength(1)
  })
})