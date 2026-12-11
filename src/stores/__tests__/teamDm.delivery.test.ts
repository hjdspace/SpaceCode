/**
 * 队友投递接线（#160）：主进程事件 → 收件人 DM 唤醒 → 回合收口自动回流。
 *
 * 只钉 store 层可观察行为：投递事件把「折叠交接消息 + 信封正文」送进 turn 管线；
 * settled 后未显式回复就把本轮答案以 expectsReply:false 回传（确定性 id + 通知）；
 * 显式 send_message 回复则只标记已答；expectsReply:false 的投递不唤醒。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { TeamDeliveryEvent } from '@/shared/channels/team'
import type { Message, MessageMetadata } from '@/types'

const mocks = vi.hoisted(() => ({
  stop: vi.fn().mockResolvedValue(undefined),
  suspendSession: vi.fn().mockResolvedValue(undefined),
  startSession: vi.fn().mockResolvedValue(undefined),
  getSessionStatus: vi.fn().mockResolvedValue({ isRunning: false }),
  teamCommands: vi.fn(),
  onDelivery: vi.fn(),
}))

const turnMocks = vi.hoisted(() => ({
  sendMessage: vi.fn().mockResolvedValue(undefined),
  abort: vi.fn().mockResolvedValue(undefined),
  getIsLoading: vi.fn(() => false),
  flushDmMessages: vi.fn().mockResolvedValue(undefined),
  onTurnOutcome: vi.fn(),
  // #160：投递消息与 answered 标记都走 turn store 的 sink seam；测试桩把它转发给会话
  appendSessionMessage: vi.fn(),
  patchSessionMessage: vi.fn(),
}))

const teamMocks = vi.hoisted(() => ({
  teammateById: vi.fn(),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    claudeCode: mocks,
    image: null,
    trace: { event: vi.fn() },
    session: { getTurnCheckpoints: vi.fn().mockResolvedValue({ ok: false, checkpoints: [] }) },
    getCwd: vi.fn().mockResolvedValue(''),
    loadGuiSettings: vi.fn().mockResolvedValue({ success: true, data: null }),
    saveGuiSettings: vi.fn().mockResolvedValue({ success: true }),
    getEnv: vi.fn().mockResolvedValue(undefined),
    notifyEngineSourceChanged: vi.fn().mockResolvedValue(undefined),
    team: { command: mocks.teamCommands, onDelivery: mocks.onDelivery },
  },
}))

vi.mock('../turn', () => ({
  useTurnStore: () => turnMocks,
}))

vi.mock('../team', () => ({
  useTeamStore: () => ({ teammateById: teamMocks.teammateById, ensureLoaded: vi.fn() }),
}))

import { useChatSessionStore } from '../chatSession'
import { useTeamDmStore } from '../teamDm'
import type { TeammateSummary } from '@/shared/channels/team'

function teammate(): TeammateSummary {
  return {
    id: 'tm-bob',
    teamId: 'team-default',
    name: 'Bob',
    title: 'Builder',
    instructions: '你是 Bob。',
    provider: 'anthropic',
    model: 'sonnet',
    reasoningEffort: 'medium',
    avatarSeed: 'seed-bob',
    avatarHue: null,
    avatarColor: null,
    avatarUrl: null,
    avatarShape: null,
    avatarFace: null,
    directoryBindings: ['D:/repo'],
    skills: [],
    mcpServers: [],
    permissionProfile: 'default',
    status: 'idle',
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  }
}

function delivery(overrides: Partial<TeamDeliveryEvent> = {}): TeamDeliveryEvent {
  return {
    messageId: 'mbx-1',
    teamId: 'team-default',
    fromTeammateId: 'tm-alice',
    fromTeammateName: 'Alice',
    toTeammateId: 'tm-bob',
    sessionId: '',
    body: 'Please summarize the docs',
    expectsReply: true,
    replyToMessageId: null,
    relayDepth: 0,
    createdAt: '2026-12-05T09:00:00.000Z',
    ...overrides,
  }
}

describe('teamDm delivery wiring (#160)', () => {
  let onDeliveryListener: ((event: TeamDeliveryEvent) => void) | null
  let onOutcome: ((sessionId: string, outcome: 'settled' | 'failed' | 'aborted') => void) | null

  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.clearAllMocks()
    onDeliveryListener = null
    onOutcome = null
    mocks.onDelivery.mockImplementation((listener: (event: TeamDeliveryEvent) => void) => {
      onDeliveryListener = listener
      return () => {}
    })
    turnMocks.onTurnOutcome.mockImplementation((listener: never) => {
      onOutcome = listener
      return () => {}
    })
    mocks.teamCommands.mockResolvedValue({ ok: true, value: { message: { id: 'auto-1' }, relayBlocked: false } })
    teamMocks.teammateById.mockReturnValue(teammate())
    // sink seam 的桩：转发给会话 store，等价于生产里 turn sink 的 append/patch。
    const sessionStore = useChatSessionStore()
    turnMocks.appendSessionMessage.mockImplementation((sessionId: string, message: never) =>
      sessionStore.addMessage(message, sessionId))
    turnMocks.patchSessionMessage.mockImplementation((sessionId: string, messageId: string, patch: never) =>
      sessionStore.updateMessage(messageId, patch, sessionId))
  })

  async function settle(sessionId: string) {
    onOutcome?.(sessionId, 'settled')
    await vi.waitFor(() => expect(mocks.teamCommands).toHaveBeenCalled())
  }

  it('wakes the recipient DM with the delivery envelope and a collapsed handoff metadata', async () => {
    const teamDm = useTeamDmStore()
    teamDm.ensureDeliveryWiring()
    expect(onDeliveryListener).not.toBeNull()

    const sessionStore = useChatSessionStore()
    const session = await teamDm.ensureDmSession(teammate())
    onDeliveryListener!(delivery({ sessionId: session.id }))

    await vi.waitFor(() => expect(turnMocks.sendMessage).toHaveBeenCalledTimes(1))
    const [content, , , options] = turnMocks.sendMessage.mock.calls[0]
    expect(content).toContain('Message from teammate Alice (tm-alice).')
    expect(content).toContain('Please summarize the docs')
    expect(options).toMatchObject({ sessionId: session.id, hideUserMessage: true })

    // 可见的交接消息单独落进会话：折叠块展示，正文为空
    const deliveryMessage = sessionStore.getSession(session.id)?.messages.find(message =>
      message.metadata?.teamDelivery?.mailboxMessageId === 'mbx-1')
    expect(deliveryMessage).toMatchObject({ role: 'user', content: '' })
    expect(deliveryMessage?.metadata?.handoffMessages?.[0]).toMatchObject({
      sourceName: 'Alice',
      body: 'Please summarize the docs',
      expectsReply: true,
    })
    expect(deliveryMessage?.metadata?.teamDelivery).toMatchObject({
      mailboxMessageId: 'mbx-1',
      fromTeammateId: 'tm-alice',
      expectsReply: true,
    })
  })

  it('auto-replies with the settled turn answer when the recipient did not call send_message', async () => {
    const teamDm = useTeamDmStore()
    teamDm.ensureDeliveryWiring()
    const sessionStore = useChatSessionStore()
    const session = await teamDm.ensureDmSession(teammate())
    onDeliveryListener!(delivery({ sessionId: session.id }))
    await vi.waitFor(() => expect(turnMocks.sendMessage).toHaveBeenCalledTimes(1))

    // 投递消息已在会话里；再落一条本轮答案
    sessionStore.addMessage({
      id: 'a-1',
      role: 'assistant',
      content: 'The docs cover installation and usage.',
    }, session.id)
    await settle(session.id)

    // 投递落地时会 markRead 把消息移出未交付收件箱；这里只看回传命令。
    const command = mocks.teamCommands.mock.calls
      .map(call => call[0] as Record<string, unknown>)
      .find(entry => entry.type === 'team.mailbox.send')!
    expect(command).toMatchObject({
      type: 'team.mailbox.send',
      fromTeammateId: 'tm-bob',
      toTeammateId: 'tm-alice',
      expectsReply: false,
      replyToMessageId: 'mbx-1',
      body: 'The docs cover installation and usage.',
      notifyRecipient: true,
    })
    expect(command.messageId).toMatch(/^auto-result-/)
    // 投递标记为已答，后续 settle 不会重复回流
    const deliveryMessage = sessionStore.getSession(session.id)?.messages.find(message =>
      message.metadata?.teamDelivery?.mailboxMessageId === 'mbx-1')
    expect(deliveryMessage?.metadata?.teamDelivery?.answered).toBe(true)
  })

  it('does not auto-reply when the recipient already replied with send_message', async () => {
    const teamDm = useTeamDmStore()
    teamDm.ensureDeliveryWiring()
    const sessionStore = useChatSessionStore()
    const session = await teamDm.ensureDmSession(teammate())
    onDeliveryListener!(delivery({ sessionId: session.id }))
    await vi.waitFor(() => expect(turnMocks.sendMessage).toHaveBeenCalledTimes(1))

    sessionStore.addMessage({
      id: 'a-1',
      role: 'assistant',
      content: '',
      toolCalls: [{
        id: 't-1',
        name: 'mcp__spacecode-team__send_message',
        input: { recipientAgentIds: ['tm-alice'], replyToMessageId: 'mbx-1', expectsReply: false },
        status: 'completed',
      }],
    }, session.id)

    onOutcome?.(session.id, 'settled')
    // 只应标记已答，不产生第二封邮件
    await vi.waitFor(() => {
      const message = sessionStore.getSession(session.id)?.messages.find(candidate =>
        candidate.metadata?.teamDelivery?.mailboxMessageId === 'mbx-1')
      expect(message?.metadata?.teamDelivery?.answered).toBe(true)
    })
    expect(mocks.teamCommands.mock.calls
      .map(call => call[0] as Record<string, unknown>)
      .some(entry => entry.type === 'team.mailbox.send')).toBe(false)
  })

  it('never wakes or auto-replies for an info-only delivery', async () => {
    const teamDm = useTeamDmStore()
    teamDm.ensureDeliveryWiring()
    const sessionStore = useChatSessionStore()
    const session = await teamDm.ensureDmSession(teammate())

    onDeliveryListener!(delivery({ sessionId: session.id, expectsReply: false }))
    await vi.waitFor(() => {
      expect(sessionStore.getSession(session.id)?.messages.some(message =>
        message.metadata?.teamDelivery?.mailboxMessageId === 'mbx-1')).toBe(true)
    })
    expect(turnMocks.sendMessage).not.toHaveBeenCalled()

    sessionStore.addMessage({ id: 'a-1', role: 'assistant', content: 'noted' }, session.id)
    onOutcome?.(session.id, 'settled')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(mocks.teamCommands.mock.calls
      .map(call => call[0] as Record<string, unknown>)
      .some(entry => entry.type === 'team.mailbox.send')).toBe(false)
  })
})

// 让 MessageMetadata 的导入被使用，避免 lint 因类型仅用于契约而报警。
export type _Meta = MessageMetadata
export type _Message = Message