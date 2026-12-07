/**
 * 队友 DM store（PA-08 #137）：DM 会话的按需创建、配置快照、发送委托与挂起。
 *
 * 只钉验收行为：打开/确保会话绝不 spawn 引擎（首条消息才走 turn 管线）；
 * 会话 id 稳定（复用不重建）；队友指令刷新进会话记录（下一次 spawn 生效）；
 DM 不抢主聊天的 currentSessionId；发送走 turnStore 且全程不产生任何
 * 工单副作用（不触碰 superAgent / team 写命令）；归档队友拒绝发送；
 * 切换挂起走 claudeCode.suspendSession 并标记 processStatus。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const mocks = vi.hoisted(() => ({
  listAllSessions: vi.fn().mockResolvedValue([]),
  getSessionStatus: vi.fn().mockResolvedValue({ isRunning: false }),
  stop: vi.fn().mockResolvedValue(undefined),
  startSession: vi.fn().mockResolvedValue(undefined),
  suspendSession: vi.fn().mockResolvedValue(undefined),
  getFullSession: vi.fn().mockResolvedValue(null),
  getTurnCheckpoints: vi.fn().mockResolvedValue({ ok: false, checkpoints: [] }),
  superAgentCommands: vi.fn(),
  teamCommands: vi.fn(),
}))

const turnMocks = vi.hoisted(() => ({
  sendMessage: vi.fn().mockResolvedValue(undefined),
  abort: vi.fn().mockResolvedValue(undefined),
  // 桩签名与 turn store 同口径（按 sessionId 查询），测试按会话注入忙态
  getIsLoading: vi.fn((_sessionId?: string | null) => false),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    claudeCode: mocks,
    image: null,
    trace: { event: vi.fn() },
    session: { getTurnCheckpoints: mocks.getTurnCheckpoints },
    getCwd: vi.fn().mockResolvedValue(''),
    loadGuiSettings: vi.fn().mockResolvedValue({ success: true, data: null }),
    saveGuiSettings: vi.fn().mockResolvedValue({ success: true }),
    getEnv: vi.fn().mockResolvedValue(undefined),
    notifyEngineSourceChanged: vi.fn().mockResolvedValue(undefined),
    superAgent: { command: mocks.superAgentCommands },
    team: { command: mocks.teamCommands },
  },
}))

vi.mock('../turn', () => ({
  useTurnStore: () => turnMocks,
}))

import type { TeammateSummary } from '@/shared/channels/team'

function teammate(overrides: Partial<TeammateSummary> = {}): TeammateSummary {
  return {
    id: 'tm-scout',
    teamId: 'team-default',
    name: 'Scout',
    title: 'Signals',
    instructions: '你是 Scout，负责情报收集。',
    provider: 'anthropic',
    model: 'sonnet',
    reasoningEffort: 'high',
    avatarSeed: 'seed',
    avatarHue: null,
    avatarColor: null,
    avatarUrl: null,
    avatarShape: null,
    avatarFace: null,
    directoryBindings: ['D:/repo'],
    skills: [],
    mcpServers: [],
    permissionProfile: 'acceptEdits',
    status: 'idle',
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

describe('teamDm store', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.resetModules()
    setActivePinia(createPinia())
    vi.clearAllMocks()
    turnMocks.getIsLoading.mockImplementation(() => false)
  })

  async function freshStores() {
    const { useChatSessionStore } = await import('../chatSession')
    const { useTeamDmStore } = await import('../teamDm')
    return { sessionStore: useChatSessionStore(), teamDm: useTeamDmStore() }
  }

  it('creates the DM session lazily on demand without spawning an engine', async () => {
    const { teamDm } = await freshStores()

    const session = await teamDm.ensureDmSession(teammate())

    expect(session.sessionType).toBe('teammateDm')
    expect(session.dmTeammateId).toBe('tm-scout')
    expect(session.systemPrompt).toBe('你是 Scout，负责情报收集。')
    expect(session.model).toBe('sonnet')
    expect(session.reasoningEffort).toBe('high')
    expect(session.permissionMode).toBe('acceptEdits')
    expect(session.workingDirectory).toBe('D:/repo')
    // 能力白名单（PA-08）：spawn 时经 --disallowedTools / --mcp-config 裁剪下发
    expect(session.skills).toEqual([])
    expect(session.mcpServers).toEqual([])
    // 打开队友对话不 spawn：没发消息就绝不触碰引擎
    expect(mocks.startSession).not.toHaveBeenCalled()
  })

  it('reuses the same stable session across calls and refreshes instructions', async () => {
    const { sessionStore, teamDm } = await freshStores()

    const first = await teamDm.ensureDmSession(teammate())
    const second = await teamDm.ensureDmSession(teammate())
    expect(second.id).toBe(first.id)
    expect(sessionStore.sessions.filter(s => s.sessionType === 'teammateDm')).toHaveLength(1)

    // 队友编辑指令：下一次 ensure 刷新到会话记录（下一次 spawn 生效）
    const edited = await teamDm.ensureDmSession(teammate({ instructions: '新指令' }))
    expect(edited.id).toBe(first.id)
    expect(sessionStore.getSession(first.id)?.systemPrompt).toBe('新指令')
  })

  it('refreshes the teammate capability allowlists on every ensure', async () => {
    const { sessionStore, teamDm } = await freshStores()

    const first = await teamDm.ensureDmSession(teammate({
      skills: ['officecli'],
      mcpServers: ['github'],
    }))
    expect(first.skills).toEqual(['officecli'])
    expect(first.mcpServers).toEqual(['github'])

    // 助手设置里改了技能/MCP 清单：下一次 ensure 刷新（经 startupFingerprint
    // 的 capabilities 漂移检测在下一次 init 重启生效）
    await teamDm.ensureDmSession(teammate({ skills: ['officecli', 'dataviz'], mcpServers: [] }))
    const session = sessionStore.getSession(first.id)!
    expect(session.skills).toEqual(['officecli', 'dataviz'])
    expect(session.mcpServers).toEqual([])
  })

  it('keeps a channel work thread separate from the teammate personal DM', async () => {
    const { teamDm } = await freshStores()

    const personal = await teamDm.ensureDmSession(teammate())
    const channel = await teamDm.ensureDmSession(teammate(), 'channel-ops')

    expect(channel.id).not.toBe(personal.id)
    expect(teamDm.dmSessionByTeammate('tm-scout')?.id).toBe(personal.id)
    expect(teamDm.dmSessionByTeammate('tm-scout', 'channel-ops')?.id).toBe(channel.id)
    expect(channel.dmChannelId).toBe('channel-ops')
  })

  it('keeps the DM away from the main chat current session', async () => {
    const { sessionStore, teamDm } = await freshStores()
    const main = sessionStore.createSession('Main chat', 'D:/repo', 'main-1')

    await teamDm.ensureDmSession(teammate())

    expect(sessionStore.currentSessionId).toBe(main.id)
    // DM 不进普通会话侧栏列表
    expect(sessionStore.normalSessions.map(s => s.id)).not.toContain(
      sessionStore.sessions.find(s => s.sessionType === 'teammateDm')?.id,
    )
  })

  it('sends the first message through the turn pipeline with the DM session id', async () => {
    const { teamDm } = await freshStores()
    await teamDm.sendDmMessage(teammate(), '整理一下本周信号', '整理一下本周信号', { files: [], images: [] })

    expect(turnMocks.sendMessage).toHaveBeenCalledTimes(1)
    const [content, , attachments, options] = turnMocks.sendMessage.mock.calls[0]
    expect(content).toBe('整理一下本周信号')
    expect(attachments).toEqual({ files: [], images: [] })
    expect(options.sessionId).toMatch(/^[0-9a-f-]{36}$/)
  })

  it('sends one hidden, role-specific AskUserQuestion welcome turn when a teammate is created', async () => {
    const { sessionStore, teamDm } = await freshStores()
    const created = teammate()

    await teamDm.sendDmWelcome(created)
    await teamDm.sendDmWelcome(created)

    expect(turnMocks.sendMessage).toHaveBeenCalledTimes(1)
    const [content, userMessageContent, attachments, options] = turnMocks.sendMessage.mock.calls[0]
    expect(content).toContain('<spacecode:internal-prompt>')
    expect(content).toContain('You are Scout, Signals.')
    expect(content).toContain('你是 Scout，负责情报收集。')
    expect(content).toContain('Call AskUserQuestion exactly once as your first response.')
    expect(content).toContain('Do not say you are Claude Code or a general coding assistant')
    expect(userMessageContent).toBeUndefined()
    expect(attachments).toBeUndefined()
    expect(options).toMatchObject({ sessionId: expect.any(String), hideUserMessage: true })
    expect(sessionStore.getSession(options.sessionId)?.assistantWelcomeStarted).toBe(true)
  })

  it('never creates tickets: no superAgent or team write commands during DM flows', async () => {
    const { teamDm } = await freshStores()
    await teamDm.ensureDmSession(teammate())
    await teamDm.sendDmMessage(teammate(), 'hi', 'hi', { files: [], images: [] })
    await teamDm.suspendDm('tm-scout')

    expect(mocks.superAgentCommands).not.toHaveBeenCalled()
    expect(mocks.teamCommands).not.toHaveBeenCalled()
  })

  it('refuses to send to an archived teammate', async () => {
    const { teamDm } = await freshStores()
    await teamDm.ensureDmSession(teammate())

    await teamDm.sendDmMessage(
      teammate({ archivedAt: '2026-12-02T00:00:00.000Z' }),
      '还听得到吗',
      '还听得到吗',
      { files: [], images: [] },
    )

    expect(turnMocks.sendMessage).not.toHaveBeenCalled()
  })

  it('suspends the engine process on switch-away and marks the session suspended', async () => {
    const { sessionStore, teamDm } = await freshStores()
    const session = await teamDm.ensureDmSession(teammate())
    // 首条消息发送后引擎已 spawn（idle sweeper 开始追踪）
    await teamDm.sendDmMessage(teammate(), 'hi', 'hi', { files: [], images: [] })

    await teamDm.suspendDm('tm-scout')

    // 挂起是 fire-and-forget 的引擎调用：等它落地再断言
    await vi.waitFor(() => expect(mocks.suspendSession).toHaveBeenCalledWith(session.id))
    expect(sessionStore.getSession(session.id)?.processStatus).toBe('suspended')
  })

  it('does not suspend while the teammate has a turn in flight', async () => {
    const { sessionStore, teamDm } = await freshStores()
    const session = await teamDm.ensureDmSession(teammate())
    await teamDm.sendDmMessage(teammate(), 'hi', 'hi', { files: [], images: [] })
    turnMocks.getIsLoading.mockImplementation((sessionId?: string | null) => sessionId === session.id)

    await teamDm.suspendDm('tm-scout')

    expect(mocks.suspendSession).not.toHaveBeenCalled()
    expect(sessionStore.getSession(session.id)?.processStatus).not.toBe('suspended')
  })

  it('aborts the running turn of a DM on request', async () => {
    const { teamDm } = await freshStores()
    const session = await teamDm.ensureDmSession(teammate())

    await teamDm.abortDm('tm-scout')

    expect(turnMocks.abort).toHaveBeenCalledWith(session.id)
  })

  // ── 新话题线程（openbot thread 语义）──

  it('creates a separate topic thread without stealing the canonical DM session', async () => {
    const { sessionStore, teamDm } = await freshStores()
    const canonical = await teamDm.ensureDmSession(teammate())
    const topic = await teamDm.createDmTopic(teammate())

    expect(topic.id).not.toBe(canonical.id)
    expect(topic.sessionType).toBe('teammateDm')
    expect(topic.dmTeammateId).toBe('tm-scout')
    expect(topic.dmTopic).toBe(true)
    expect(topic.model).toBe('sonnet')
    // 按队友寻址仍命中规范 DM 会话：话题会话（createSession 会 unshift 到最前）不抢占
    expect(teamDm.dmSessionByTeammate('tm-scout')?.id).toBe(canonical.id)
    expect(teamDm.dmSessionByTeammate('tm-scout', null, topic.id)?.id).toBe(topic.id)
    // 话题会话和规范 DM 一样不进普通会话侧栏列表
    expect(sessionStore.normalSessions.map(s => s.id)).not.toContain(topic.id)
  })

  it('ensures the canonical DM exists before creating a topic', async () => {
    const { teamDm } = await freshStores()
    const topic = await teamDm.createDmTopic(teammate())

    const canonical = teamDm.dmSessionByTeammate('tm-scout')
    expect(canonical).not.toBeNull()
    expect(canonical?.id).not.toBe(topic.id)
    expect(canonical?.dmTopic).toBeFalsy()
  })

  it('sends, aborts and suspends through the addressed topic session', async () => {
    const { teamDm } = await freshStores()
    const canonical = await teamDm.ensureDmSession(teammate())
    const topic = await teamDm.createDmTopic(teammate())

    await teamDm.sendDmMessage(
      teammate(),
      '新话题的第一句',
      '新话题的第一句',
      { files: [], images: [] },
      undefined,
      topic.id,
    )
    expect(turnMocks.sendMessage).toHaveBeenLastCalledWith(
      '新话题的第一句',
      '新话题的第一句',
      { files: [], images: [] },
      expect.objectContaining({ sessionId: topic.id }),
    )

    await teamDm.abortDm('tm-scout', undefined, topic.id)
    expect(turnMocks.abort).toHaveBeenLastCalledWith(topic.id)

    await teamDm.suspendDm('tm-scout', undefined, topic.id)
    await vi.waitFor(() => expect(mocks.suspendSession).toHaveBeenCalledWith(topic.id))
    expect(mocks.suspendSession).not.toHaveBeenCalledWith(canonical.id)
  })
})
