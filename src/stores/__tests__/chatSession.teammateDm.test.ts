/**
 * DM 会话的引擎初始化接缝（PA-08 #137）。
 *
 * DM 是特殊类型的 chat session，队友的指令 / 推理档位在每次 spawn 前落到
 * 会话记录上（teammateDm store 的 ensureDmSession 负责），init 路径必须把
 * `session.systemPrompt` / `session.reasoningEffort` 送进 startSession ——
 * 否则空闲挂起后的重新 spawn、以及重启后的恢复都会丢掉队友人格。指令变化
 * 走既有 startupFingerprint 漂移检测：下一次 init 检测到漂移 → 重启引擎。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const mocks = vi.hoisted(() => ({
  listAllSessions: vi.fn().mockResolvedValue([]),
  getSessionStatus: vi.fn(),
  stop: vi.fn().mockResolvedValue(undefined),
  startSession: vi.fn().mockResolvedValue(undefined),
  getFullSession: vi.fn().mockResolvedValue(null),
  getTurnCheckpoints: vi.fn().mockResolvedValue({ ok: false, checkpoints: [] }),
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
  },
}))

describe('teammate DM session init seam', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.resetModules()
    setActivePinia(createPinia())
    vi.clearAllMocks()
  })

  it('spawns with the systemPrompt and reasoningEffort recorded on the session', async () => {
    const { useSettingsStore } = await import('../settings')
    const settings = useSettingsStore()
    settings.authMethod = 'anthropic_compatible'
    settings.anthropicConfig = { baseUrl: 'https://api.example/v1', apiKey: 'test-key', haikuModel: '', sonnetModel: 'kimi-k3', opusModel: '' }

    const { useChatSessionStore } = await import('../chatSession')
    const store = useChatSessionStore()
    const session = store.createSession('Scout', 'D:/repo', 'dm-scout-1')
    session.systemPrompt = '你是 Scout，负责情报收集。'
    session.reasoningEffort = 'high'
    mocks.getSessionStatus.mockResolvedValue({ isRunning: false })

    await store.initClaudeCodeSession(session.id)

    expect(mocks.startSession).toHaveBeenCalledWith(session.id, expect.objectContaining({
      systemPrompt: '你是 Scout，负责情报收集。',
      effortLevel: 'high',
    }))
  })

  it('restarts the engine when the teammate instructions drift on the session', async () => {
    const { useSettingsStore } = await import('../settings')
    const settings = useSettingsStore()
    settings.authMethod = 'anthropic_compatible'
    settings.anthropicConfig = { baseUrl: 'https://api.example/v1', apiKey: 'test-key', haikuModel: '', sonnetModel: 'kimi-k3', opusModel: '' }

    const { useChatSessionStore } = await import('../chatSession')
    const store = useChatSessionStore()
    const session = store.createSession('Scout', 'D:/repo', 'dm-scout-2')
    session.systemPrompt = '第一版指令'

    mocks.getSessionStatus.mockResolvedValue({ isRunning: false })
    await store.initClaudeCodeSession(session.id)
    expect(mocks.startSession).toHaveBeenCalledWith(session.id, expect.objectContaining({
      systemPrompt: '第一版指令',
    }))

    // 队友编辑指令 → ensureDmSession 已把新指令落到会话记录上；
    // 下一次 init（含空闲挂起后的重新 spawn）必须以新指令重启引擎
    session.systemPrompt = '第二版指令'
    mocks.getSessionStatus.mockResolvedValue({ isRunning: true, engineSessionId: 'engine-1' })
    await store.initClaudeCodeSession(session.id)

    expect(mocks.stop).toHaveBeenCalledWith(session.id)
    expect(mocks.startSession).toHaveBeenLastCalledWith(session.id, expect.objectContaining({
      systemPrompt: '第二版指令',
      resumeSessionId: 'engine-1',
    }))
  })

  it('keeps normal sessions unaffected: no systemPrompt is sent when the session has none', async () => {
    const { useSettingsStore } = await import('../settings')
    const settings = useSettingsStore()
    settings.authMethod = 'anthropic_compatible'
    settings.anthropicConfig = { baseUrl: 'https://api.example/v1', apiKey: 'test-key', haikuModel: '', sonnetModel: 'kimi-k3', opusModel: '' }

    const { useChatSessionStore } = await import('../chatSession')
    const store = useChatSessionStore()
    const session = store.createSession('Test', 'D:/repo', 'normal-1')
    mocks.getSessionStatus.mockResolvedValue({ isRunning: false })

    await store.initClaudeCodeSession(session.id)

    const config = mocks.startSession.mock.calls[0][1] as Record<string, unknown>
    expect(config.systemPrompt).toBeUndefined()
  })
})
