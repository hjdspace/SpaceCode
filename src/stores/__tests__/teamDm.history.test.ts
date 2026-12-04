/**
 * DM 历史：SQLite 水合、合并去重、旧数据回填与翻页（PA-09 #138）。
 *
 * 只钉可观察行为：
 *  - 打开 DM 从 team.dm.loadMessages 拉最新一页合并进会话（不重复）；
 *  - SQLite 没有这份会话时（PA-09 之前的旧 DM）退回旧水合路径
 *    （refreshSessionHistory）并把结果回填进 SQLite，此后 SQLite 是唯一真相；
 *  - 翻页用上一页 oldestSeq 作锚点，向旧翻、不重复不丢；
 *  - 水合幂等：同一会话只拉一次。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { TeamDmMessagePage } from '@/shared/channels/team'

const mocks = vi.hoisted(() => ({
  listAllSessions: vi.fn().mockResolvedValue([]),
  getSessionStatus: vi.fn().mockResolvedValue({ isRunning: false }),
  stop: vi.fn().mockResolvedValue(undefined),
  startSession: vi.fn().mockResolvedValue(undefined),
  suspendSession: vi.fn().mockResolvedValue(undefined),
  getFullSession: vi.fn().mockResolvedValue(null),
  getTurnCheckpoints: vi.fn().mockResolvedValue({ ok: false, checkpoints: [] }),
  teamCommands: vi.fn(),
}))

const turnMocks = vi.hoisted(() => ({
  sendMessage: vi.fn().mockResolvedValue(undefined),
  abort: vi.fn().mockResolvedValue(undefined),
  flushDmMessages: vi.fn().mockResolvedValue(undefined),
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
    team: { command: mocks.teamCommands },
  },
}))

vi.mock('../turn', () => ({
  useTurnStore: () => turnMocks,
}))

import type { TeammateSummary } from '@/shared/channels/team'
import type { Message } from '@/types'

function teammate(overrides: Partial<TeammateSummary> = {}): TeammateSummary {
  return {
    id: 'tm-scout',
    teamId: 'team-default',
    name: 'Scout',
    title: 'Signals',
    instructions: '你是 Scout。',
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

function dmMessage(n: number, overrides: Partial<Message> = {}): Message {
  return {
    id: `m-${n}`,
    role: n % 2 === 0 ? 'assistant' : 'user',
    content: `消息 ${n}`,
    timestamp: n,
    ...overrides,
  }
}

function page(messages: Message[], overrides: Partial<TeamDmMessagePage> = {}): TeamDmMessagePage {
  return { messages, hasMore: false, oldestSeq: messages.length > 0 ? messages.length : null, ...overrides }
}

function teamCommandResult(value: unknown) {
  return { ok: true, value }
}

describe('teamDm history hydration (PA-09)', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.resetModules()
    setActivePinia(createPinia())
    vi.clearAllMocks()
    mocks.getFullSession.mockResolvedValue(null)
    turnMocks.getIsLoading.mockImplementation(() => false)
  })

  async function freshStores() {
    const { useChatSessionStore } = await import('../chatSession')
    const { useTeamDmStore } = await import('../teamDm')
    return { sessionStore: useChatSessionStore(), teamDm: useTeamDmStore() }
  }

  it('loads the latest SQLite page into the DM session on open', async () => {
    const { sessionStore, teamDm } = await freshStores()
    const session = await teamDm.ensureDmSession(teammate())
    const newest = [dmMessage(1), dmMessage(2)]
    mocks.teamCommands.mockResolvedValue(teamCommandResult(page(newest)))

    await teamDm.hydrateDmHistory('tm-scout')

    expect(mocks.teamCommands).toHaveBeenCalledWith({
      type: 'team.dm.loadMessages',
      sessionId: session.id,
      limit: 50,
    })
    expect(sessionStore.getSession(session.id)?.messages).toEqual(newest)
    expect(teamDm.dmHistoryHasMore('tm-scout')).toBe(false)
  })

  it('merges the SQLite page without duplicating in-memory messages', async () => {
    const { sessionStore, teamDm } = await freshStores()
    const session = await teamDm.ensureDmSession(teammate())
    // 在途消息已在内存（本回合的流式内容）：DB 页是更早历史
    const live = dmMessage(3)
    session.messages.push(live)
    const history = [dmMessage(1), dmMessage(2)]
    mocks.teamCommands.mockResolvedValue(teamCommandResult(page(history)))

    await teamDm.hydrateDmHistory('tm-scout')

    const messages = sessionStore.getSession(session.id)?.messages
    expect(messages?.map(m => m.id)).toEqual(['m-1', 'm-2', 'm-3'])
  })

  it('falls back to the legacy hydration path once and backfills its messages into SQLite', async () => {
    const { sessionStore, teamDm } = await freshStores()
    const session = await teamDm.ensureDmSession(teammate())
    // PA-09 之前的旧 DM：消息只在旧快照里，SQLite 是空的
    const legacy = [dmMessage(1), dmMessage(2)]
    session.messages.push(...legacy)
    mocks.teamCommands.mockResolvedValueOnce(teamCommandResult(page([])))
    const refreshSpy = vi
      .spyOn(sessionStore, 'refreshSessionHistory')
      .mockResolvedValue(undefined)

    await teamDm.hydrateDmHistory('tm-scout')

    // 没有消息被旧路径抹掉
    expect(sessionStore.getSession(session.id)?.messages).toEqual(legacy)
    expect(refreshSpy).toHaveBeenCalledWith(session.id)
    // 旧消息回填进 SQLite：此后 SQLite 是唯一真相
    expect(mocks.teamCommands).toHaveBeenLastCalledWith({
      type: 'team.dm.appendMessages',
      sessionId: session.id,
      teammateId: 'tm-scout',
      messages: legacy,
    })
  })

  it('pages older history by seq anchor without duplicates or losses', async () => {
    const { sessionStore, teamDm } = await freshStores()
    const session = await teamDm.ensureDmSession(teammate())
    const newest = [dmMessage(3), dmMessage(4)]
    const older = [dmMessage(1), dmMessage(2)]
    mocks.teamCommands
      .mockResolvedValueOnce(teamCommandResult(page(newest, { hasMore: true, oldestSeq: 4 })))
      .mockResolvedValueOnce(teamCommandResult(page(older, { hasMore: false, oldestSeq: 2 })))

    await teamDm.hydrateDmHistory('tm-scout')
    expect(teamDm.dmHistoryHasMore('tm-scout')).toBe(true)

    await teamDm.loadOlderDmHistory('tm-scout')

    expect(mocks.teamCommands).toHaveBeenLastCalledWith({
      type: 'team.dm.loadMessages',
      sessionId: session.id,
      limit: 50,
      beforeSeq: 4,
    })
    expect(sessionStore.getSession(session.id)?.messages.map(m => m.id)).toEqual([
      'm-1', 'm-2', 'm-3', 'm-4',
    ])
    expect(teamDm.dmHistoryHasMore('tm-scout')).toBe(false)
  })

  it('hydrates a session at most once per app run', async () => {
    const { teamDm } = await freshStores()
    await teamDm.ensureDmSession(teammate())
    mocks.teamCommands.mockResolvedValue(teamCommandResult(page([dmMessage(1)])))

    await teamDm.hydrateDmHistory('tm-scout')
    await teamDm.hydrateDmHistory('tm-scout')

    expect(mocks.teamCommands).toHaveBeenCalledTimes(1)
  })

  it('chunks a large legacy backfill within the single-command limit', async () => {
    const { sessionStore, teamDm } = await freshStores()
    const session = await teamDm.ensureDmSession(teammate())
    // PA-09 之前的旧 DM 带 250 条内存历史：单命令上限 200，必须分两块回填
    const legacy = Array.from({ length: 250 }, (_, i) => dmMessage(i + 1))
    session.messages.push(...legacy)
    mocks.teamCommands.mockResolvedValue(teamCommandResult(page([])))

    await teamDm.hydrateDmHistory('tm-scout')

    const appends = mocks.teamCommands.mock.calls
      .map(call => call[0])
      .filter(command => command?.type === 'team.dm.appendMessages')
    expect(appends).toHaveLength(2)
    expect(appends[0].messages).toHaveLength(200)
    expect(appends[1].messages).toHaveLength(50)
    expect(appends[1].messages.map((m: Message) => m.id)).toEqual(
      legacy.slice(200).map(m => m.id),
    )
    // 会话内容不被回填动作改动
    expect(sessionStore.getSession(session.id)?.messages).toEqual(legacy)
  })

  it('flushes DM messages to SQLite after each send completes', async () => {
    const { teamDm } = await freshStores()
    const session = await teamDm.ensureDmSession(teammate())

    await teamDm.sendDmMessage(teammate(), 'hi', 'hi', { files: [], images: [] })

    expect(turnMocks.sendMessage).toHaveBeenCalledTimes(1)
    expect(turnMocks.flushDmMessages).toHaveBeenCalledWith(session.id)
  })
})
