/**
 * DM 发送 → SQLite 的端到端接缝（PA-09 #138）：真实 turn store + 真实 teamDm store，
 * 引擎桥接在模块边界替换。
 *
 * 钉住的验收行为：发送后用户消息立即经 team.dm.appendMessages 落库
 * （sessionId = 派生的稳定会话 id、teammateId 正确），不等回合收尾。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { TeammateSummary } from '@/shared/channels/team'

const mocks = vi.hoisted(() => {
  /** turn store 的事件订阅在 store 建立时注册：可空的订阅入口。 */
  const noopSubscribe = () => vi.fn(() => () => {})
  /** 模块级 api（electronAPI）与注入给 turn store 的 fake api 共用同一形状。 */
  const makeClaudeCodeApi = () => ({
    onStreamEvent: noopSubscribe(),
    onAssistant: noopSubscribe(),
    onToolUse: noopSubscribe(),
    onToolResult: noopSubscribe(),
    onUser: noopSubscribe(),
    onSystem: noopSubscribe(),
    onResult: noopSubscribe(),
    onExit: noopSubscribe(),
    onError: noopSubscribe(),
    onPermissionRequest: noopSubscribe(),
    onPermissionRequestCancelled: noopSubscribe(),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    abort: vi.fn().mockResolvedValue(undefined),
    startSession: vi.fn().mockResolvedValue(undefined),
    getSessionStatus: vi.fn().mockResolvedValue({ isRunning: false }),
    suspendSession: vi.fn().mockResolvedValue(undefined),
    getFullSession: vi.fn().mockResolvedValue(null),
    listAllSessions: vi.fn().mockResolvedValue([]),
  })
  const shared = {
    claudeCode: makeClaudeCodeApi(),
    teamCommand: vi.fn().mockResolvedValue({ ok: true, value: { sessionId: 'x', count: 1 } }),
  }
  return { ...shared, makeClaudeCodeApi }
})

vi.mock('@/services/electronAPI', () => ({
  api: {
    claudeCode: mocks.claudeCode,
    image: null,
    trace: { event: vi.fn() },
    session: { getTurnCheckpoints: vi.fn().mockResolvedValue({ ok: false, checkpoints: [] }) },
    getCwd: vi.fn().mockResolvedValue(''),
    loadGuiSettings: vi.fn().mockResolvedValue({ success: true, data: null }),
    saveGuiSettings: vi.fn().mockResolvedValue({ success: true }),
    getEnv: vi.fn().mockResolvedValue(undefined),
    notifyEngineSourceChanged: vi.fn().mockResolvedValue(undefined),
    team: { command: mocks.teamCommand },
  },
}))

function makeFakeApi() {
  return {
    claudeCode: mocks.makeClaudeCodeApi(),
    image: { save: vi.fn() },
    trace: { event: vi.fn() },
    team: { command: mocks.teamCommand },
  }
}

function teammate(): TeammateSummary {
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
  }
}

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
  vi.clearAllMocks()
})

describe('DM send → SQLite persistence seam', () => {
  it('persists the user message via team.dm.appendMessages immediately on send', async () => {
    const { useSettingsStore } = await import('@/stores/settings')
    const settings = useSettingsStore()
    settings.authMethod = 'anthropic_compatible'
    settings.anthropicConfig = {
      baseUrl: 'https://api.example/v1',
      apiKey: 'test-key',
      haikuModel: '',
      sonnetModel: 'sonnet',
      opusModel: '',
    }

    const { useTurnStore } = await import('@/stores/turn')
    useTurnStore(makeFakeApi())
    const { useTeamDmStore } = await import('../teamDm')
    const teamDm = useTeamDmStore()

    // turn 的 sendMessage 挂在回合收尾上（不等引擎事件），这里不等待它
    void teamDm.sendDmMessage(teammate(), '整理一下本周信号', '整理一下本周信号', {
      files: [],
      images: [],
    }).catch(() => {})

    // 发送链路含 crypto 摘要等多跳异步：等 appendMessages 落地而不是固定拍数
    await vi.waitFor(() => {
      const calls = mocks.teamCommand.mock.calls
        .map(call => call[0])
        .filter(command => command?.type === 'team.dm.appendMessages')
      expect(calls.length).toBeGreaterThanOrEqual(1)
    })

    const appendCalls = mocks.teamCommand.mock.calls
      .map(call => call[0])
      .filter(command => command?.type === 'team.dm.appendMessages')
    expect(appendCalls[0].sessionId).toMatch(/^[0-9a-f-]{36}$/)
    expect(appendCalls[0].teammateId).toBe('tm-scout')
    expect(appendCalls[0].messages[0]).toMatchObject({
      role: 'user',
      content: '整理一下本周信号',
    })
  })
})
