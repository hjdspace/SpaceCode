import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

/**
 * 设置页不写模型配置（模型页 = Profile 卡片独占），onboarding 的修改要穿透到活跃方案。
 *
 * 分叉的现场：模型页显示 OpenAI（活跃方案），gui-settings 却是 anthropic——
 * 徽章写 ANTHROPIC、引擎直连 anthropic 端点。根因之一是设置页在挂载时拿一份
 * settingsData 快照，任何一次浅层保存都把它整块写回 store，用旧值盖掉刚应用的方案。
 */
vi.mock('@/services/electronAPI', () => ({
  api: {
    loadGuiSettings: vi.fn().mockResolvedValue({ success: true, data: null }),
    saveGuiSettings: vi.fn().mockResolvedValue({ success: true }),
    profilesLoad: vi.fn().mockResolvedValue({ success: true, data: null }),
    profilesSave: vi.fn().mockResolvedValue({ success: true }),
    profilesBackupCorrupt: vi.fn().mockResolvedValue({ success: true }),
    getEnv: vi.fn().mockResolvedValue(undefined),
  },
}))

import { api } from '@/services/electronAPI'
import { useSettingsStore } from '../settings'
import type { ModelProfile } from '@/types/profile'

function profile(): ModelProfile {
  return {
    id: 'p1',
    name: 'unisoc',
    authMethod: 'openai_compatible',
    anthropicConfig: { baseUrl: 'http://maas.unisoc.com', apiKey: 'sk-1', haikuModel: 'f', sonnetModel: 's', opusModel: 'o' },
    openaiConfig: { baseUrl: 'http://maas.unisoc.com/v1', apiKey: 'sk-1', haikuModel: 'f', sonnetModel: 's', opusModel: 'o' },
    geminiConfig: { baseUrl: '', apiKey: '', haikuModel: '', sonnetModel: '', opusModel: '' },
    modelContextWindows: {},
    modelCapabilities: {},
    createdAt: '2026-11-26T00:00:00.000Z',
    updatedAt: '2026-11-26T00:00:00.000Z',
  }
}

/** 活跃方案已加载、生效配置就是它。 */
async function activeOpenAiStore() {
  vi.mocked(api.profilesLoad).mockResolvedValue({
    success: true,
    data: JSON.stringify({ version: 1, activeProfileId: 'p1', profiles: [profile()] }),
  })
  const store = useSettingsStore()
  await store.loadProfiles()
  return store
}

beforeEach(() => {
  vi.clearAllMocks()
  localStorage.clear()
  setActivePinia(createPinia())
})

describe('设置页保存不碰模型配置', () => {
  it('只写 projectRoot / engineType，生效的 provider 与端点保持方案里的值', async () => {
    const store = await activeOpenAiStore()
    vi.mocked(api.saveGuiSettings).mockClear()

    store.updateFromSettingsPanel({ projectRoot: 'D:/repo', engineType: 'claude-code' })

    expect(store.projectRoot).toBe('D:/repo')
    expect(store.provider).toBe('openai')
    expect(store.authMethod).toBe('openai_compatible')
    expect(store.openaiConfig.baseUrl).toBe('http://maas.unisoc.com/v1')
    const sent = JSON.parse(String(vi.mocked(api.saveGuiSettings).mock.calls[0]?.[0]))
    expect(sent.authMethod).toBe('openai_compatible')
    expect(sent.openaiConfig.baseUrl).toBe('http://maas.unisoc.com/v1')
  })
})

describe('onboarding 的模型修改穿透到活跃方案', () => {
  it('改的是活跃方案本身，gui-settings 与 profiles.json 一起更新', async () => {
    const store = await activeOpenAiStore()
    vi.mocked(api.profilesSave).mockClear()

    store.openaiConfig = { ...store.openaiConfig, apiKey: 'sk-new', baseUrl: 'https://new.example/v1' }
    await store.commitActiveModelConfig()

    expect(store.profiles[0].openaiConfig.apiKey).toBe('sk-new')
    expect(store.profiles[0].openaiConfig.baseUrl).toBe('https://new.example/v1')
    const saved = vi.mocked(api.profilesSave).mock.calls
    const file = JSON.parse(String(saved[saved.length - 1]?.[0]))
    expect(file.profiles[0].openaiConfig.baseUrl).toBe('https://new.example/v1')
  })

  it('主进程写 gui-settings 失败时不动 profiles.json', async () => {
    const store = await activeOpenAiStore()
    vi.mocked(api.profilesSave).mockClear()
    vi.mocked(api.saveGuiSettings).mockResolvedValueOnce({ success: false, error: 'EPERM' })

    store.openaiConfig = { ...store.openaiConfig, apiKey: 'sk-new' }
    await store.commitActiveModelConfig()

    expect(store.profiles[0].openaiConfig.apiKey).toBe('sk-1')
    expect(api.profilesSave).not.toHaveBeenCalled()
  })
})
