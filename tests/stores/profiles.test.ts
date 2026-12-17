import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

// Mock electronAPI：避免真实 IPC 调用。
// settings.ts 使用 `import { api } from '@/services/electronAPI'`（命名导入），
// 因此 mock 必须提供 `api` 作为命名导出。
vi.mock('@/services/electronAPI', () => ({
  api: {
    saveGuiSettings: vi.fn(() => Promise.resolve({ success: true })),
    loadGuiSettings: vi.fn(() => Promise.resolve({ success: true, data: null })),
    profilesLoad: vi.fn(() => Promise.resolve({ success: true, data: null })),
    profilesSave: vi.fn(() => Promise.resolve({ success: true })),
    profilesBackupCorrupt: vi.fn(() => Promise.resolve({ success: true })),
    getEnv: vi.fn(() => Promise.resolve(undefined)),
  },
}))

import { api } from '@/services/electronAPI'
import { useSettingsStore } from '@/stores/settings'
import type { AuthMethod } from '@/stores/settings'

function mockProfile(id: string, name: string, authMethod: AuthMethod = 'openai_compatible') {
  return {
    id,
    name,
    authMethod,
    anthropicConfig: { baseUrl: '', apiKey: '', haikuModel: '', sonnetModel: '', opusModel: '' },
    openaiConfig: { baseUrl: 'https://api.deepseek.com', apiKey: 'sk-test', haikuModel: '', sonnetModel: 'deepseek-chat', opusModel: '' },
    geminiConfig: { baseUrl: '', apiKey: '', haikuModel: '', sonnetModel: '', opusModel: '' },
    modelContextWindows: { 'deepseek-chat': 64000 },
    createdAt: '2026-07-15T00:00:00.000Z',
    updatedAt: '2026-07-15T00:00:00.000Z',
  }
}

describe('settings store — profile actions', () => {
  beforeEach(() => {
    // Profile 默认名走 i18n，必须钉住语言；否则 jsdom 的 en-US 会得到 "Default"。
    localStorage.clear()
    localStorage.setItem('claude_desktop_settings', JSON.stringify({ language: 'zh-CN' }))
    setActivePinia(createPinia())
    vi.clearAllMocks()
    // 启动时 settings store 会自行读一次 profiles.json（活跃方案是权威）；
    // 前一个用例的 mockResolvedValue 会泄漏到这里，必须复位，否则迁移/应用用的是别人的文件。
    vi.mocked(api.profilesLoad).mockResolvedValue({ success: true, data: null })
  })

  describe('loadProfiles', () => {
    it('并发或重复打开设置时只读取一次 profiles.json', async () => {
      vi.mocked(api.profilesLoad).mockImplementation(() => new Promise(resolve => {
        setTimeout(() => resolve({ success: true, data: null }), 5)
      }))

      const store = useSettingsStore()
      await Promise.all([store.loadProfiles(), store.loadProfiles()])
      await store.loadProfiles()

      expect(api.profilesLoad).toHaveBeenCalledOnce()
    })

    it('首次启动（profiles.json 不存在）触发迁移，创建"默认"Profile', async () => {
      const store = useSettingsStore()
      vi.mocked(api.profilesLoad).mockResolvedValue({ success: true, data: null })

      await store.loadProfiles()

      expect(store.profiles).toHaveLength(1)
      expect(store.profiles[0].name).toBe('默认')
      expect(store.activeProfileId).toBe(store.profiles[0].id)
      expect(api.profilesSave).toHaveBeenCalledOnce()
    })

    it('profiles.json 存在时加载 profiles 和 activeProfileId', async () => {
      const file = {
        version: 1 as const,
        activeProfileId: 'p1',
        profiles: [mockProfile('p1', '工作'), mockProfile('p2', '个人')],
      }
      vi.mocked(api.profilesLoad).mockResolvedValue({
        success: true,
        data: JSON.stringify(file),
      })

      const store = useSettingsStore()
      await store.loadProfiles()

      expect(store.profiles).toHaveLength(2)
      expect(store.activeProfileId).toBe('p1')
    })

    it('activeProfileId 指向不存在的 Profile 时重置为第一个', async () => {
      const file = {
        version: 1 as const,
        activeProfileId: 'nonexistent',
        profiles: [mockProfile('p1', '工作')],
      }
      vi.mocked(api.profilesLoad).mockResolvedValue({
        success: true,
        data: JSON.stringify(file),
      })

      const store = useSettingsStore()
      await store.loadProfiles()

      expect(store.activeProfileId).toBe('p1')
    })

    it('profiles.json 解析失败时备份损坏文件并触发迁移重建', async () => {
      vi.mocked(api.profilesLoad).mockResolvedValue({
        success: true,
        data: 'not-json{',
      })

      const store = useSettingsStore()
      await store.loadProfiles()

      expect(api.profilesBackupCorrupt).toHaveBeenCalledWith('not-json{')
      expect(store.profiles).toHaveLength(1)
      expect(store.profiles[0].name).toBe('默认')
    })

    // 模型页显示的是活跃方案，引擎读的是 gui-settings。两处分叉时徽章与模型页各说一套，
    // 所以加载后用方案纠正生效配置，并等主进程落地。
    it('活跃方案与 gui-settings 分叉时以方案为准并写回主进程', async () => {
      localStorage.setItem('claude_desktop_settings', JSON.stringify({
        language: 'zh-CN',
        authMethod: 'anthropic_compatible',
        anthropicConfig: { baseUrl: 'http://maas.unisoc.com', apiKey: 'sk-old', haikuModel: '', sonnetModel: '', opusModel: '' },
      }))
      vi.mocked(api.profilesLoad).mockResolvedValue({
        success: true,
        data: JSON.stringify({ version: 1, activeProfileId: 'p1', profiles: [mockProfile('p1', '工作')] }),
      })

      const store = useSettingsStore()
      await store.loadProfiles()

      expect(store.authMethod).toBe('openai_compatible')
      expect(store.openaiConfig.baseUrl).toBe('https://api.deepseek.com')
      expect(store.config.provider).toBe('openai')
      const saved = vi.mocked(api.saveGuiSettings).mock.calls
      expect(JSON.parse(String(saved[saved.length - 1]?.[0])).authMethod).toBe('openai_compatible')
    })

    it('生效配置已与活跃方案一致时不再重写主进程', async () => {
      localStorage.setItem('claude_desktop_settings', JSON.stringify({
        language: 'zh-CN',
        authMethod: 'openai_compatible',
        anthropicConfig: { baseUrl: '', apiKey: '', haikuModel: '', sonnetModel: '', opusModel: '' },
        openaiConfig: { baseUrl: 'https://api.deepseek.com', apiKey: 'sk-test', haikuModel: '', sonnetModel: 'deepseek-chat', opusModel: '' },
        geminiConfig: { baseUrl: '', apiKey: '', haikuModel: '', sonnetModel: '', opusModel: '' },
        modelContextWindows: { 'deepseek-chat': 64000 },
      }))
      vi.mocked(api.profilesLoad).mockResolvedValue({
        success: true,
        data: JSON.stringify({ version: 1, activeProfileId: 'p1', profiles: [mockProfile('p1', '工作')] }),
      })

      const store = useSettingsStore()
      await store.loadProfiles()

      expect(api.saveGuiSettings).not.toHaveBeenCalled()
    })
  })

  describe('applyProfile', () => {
    it('更新 config 字段 + 调用 saveSettings + 持久化 activeProfileId', async () => {
      const store = useSettingsStore()
      // 预置 profiles
      store.profiles = [mockProfile('p1', '工作'), mockProfile('p2', '个人')]
      store.activeProfileId = 'p1'

      await store.applyProfile('p2')

      expect(store.activeProfileId).toBe('p2')
      expect(store.authMethod).toBe('openai_compatible')
      expect(store.openaiConfig.baseUrl).toBe('https://api.deepseek.com')
      expect(api.saveGuiSettings).toHaveBeenCalled()
      expect(api.profilesSave).toHaveBeenCalled()
    })

    it('apply 失败时 activeProfileId 和 config 字段都回滚', async () => {
      const store = useSettingsStore()
      const p1 = mockProfile('p1', '工作')
      p1.openaiConfig = { baseUrl: 'https://p1.com', apiKey: 'sk-p1', haikuModel: '', sonnetModel: 'm1', opusModel: '' }
      store.profiles = [p1, mockProfile('p2', '个人', 'anthropic_compatible')]
      store.activeProfileId = 'p1'
      // 确保 p1 的 config 已应用
      store.authMethod = 'openai_compatible'
      store.openaiConfig = { ...p1.openaiConfig }

      vi.mocked(api.profilesSave).mockRejectedValueOnce(new Error('save failed'))

      await expect(store.applyProfile('p2')).rejects.toThrow('save failed')
      expect(store.activeProfileId).toBe('p1')
      expect(store.authMethod).toBe('openai_compatible')
      expect(store.openaiConfig.baseUrl).toBe('https://p1.com')
    })

    it('applyProfile 对不存在的 id 不做任何改变', async () => {
      const store = useSettingsStore()
      store.profiles = [mockProfile('p1', '工作')]
      store.activeProfileId = 'p1'
      vi.clearAllMocks()

      await store.applyProfile('nonexistent')

      expect(store.activeProfileId).toBe('p1')
      expect(api.profilesSave).not.toHaveBeenCalled()
    })

    /** p1 在用（baseUrl=https://p1.com），p2 是待切换的另一套上游（baseUrl=https://api.deepseek.com） */
    function activeP1Store() {
      const store = useSettingsStore()
      const p1 = mockProfile('p1', '工作')
      p1.openaiConfig = { baseUrl: 'https://p1.com', apiKey: 'sk-p1', haikuModel: '', sonnetModel: 'm1', opusModel: '' }
      store.profiles = [p1, mockProfile('p2', '个人')]
      store.activeProfileId = 'p1'
      store.authMethod = 'openai_compatible'
      store.openaiConfig = { ...p1.openaiConfig }
      return store
    }

    // issue #42 第 8 项：主进程那一份要等 IPC 回来才算生效，"切换成功"不能抢在它前面。
    it('主进程保存还没落地时不 resolve', async () => {
      const store = activeP1Store()
      let releaseSave: (value: { success: boolean }) => void = () => {}
      vi.mocked(api.saveGuiSettings).mockImplementationOnce(
        () => new Promise(resolve => { releaseSave = resolve }),
      )

      let settled = false
      const applied = store.applyProfile('p2').then(() => { settled = true })
      await Promise.resolve()

      expect(settled).toBe(false)
      expect(api.profilesSave).not.toHaveBeenCalled()

      releaseSave({ success: true })
      await applied
      expect(settled).toBe(true)
      expect(store.activeProfileId).toBe('p2')
    })

    it('主进程写 gui-settings 失败时判为失败，并把落盘的方案也退回 p1', async () => {
      const store = activeP1Store()
      vi.mocked(api.saveGuiSettings).mockResolvedValueOnce({ success: false, error: 'EPERM gui-settings.json' })

      const err = await store.applyProfile('p2').catch(e => e)

      expect(err.profileApplyFailure).toBe('settings_save_failed')
      expect(err.message).toContain('EPERM gui-settings.json')
      expect(store.activeProfileId).toBe('p1')
      expect(store.openaiConfig.baseUrl).toBe('https://p1.com')
      const savedCalls = vi.mocked(api.profilesSave).mock.calls
      const lastPersisted = JSON.parse(String(savedCalls[savedCalls.length - 1]?.[0]))
      expect(lastPersisted.activeProfileId).toBe('p1')
    })

    it('代理没按新配置起来时判为失败，而不是报成功', async () => {
      const store = activeP1Store()
      vi.mocked(api.saveGuiSettings).mockResolvedValueOnce({
        success: true,
        proxy: { state: 'failed', error: 'EADDRINUSE 34567' },
      })

      const err = await store.applyProfile('p2').catch(e => e)

      expect(err.profileApplyFailure).toBe('proxy_not_aligned')
      expect(store.activeProfileId).toBe('p1')
      expect(store.openaiConfig.baseUrl).toBe('https://p1.com')
    })

    it('主进程返回 { success: false } 而不是抛错时，同样判为失败并回滚', async () => {
      const store = activeP1Store()
      vi.mocked(api.profilesSave).mockResolvedValueOnce({ success: false, error: 'EACCES profiles.json' })

      const err = await store.applyProfile('p2').catch(e => e)

      expect(err.profileApplyFailure).toBe('profiles_save_failed')
      expect(err.message).toContain('EACCES profiles.json')
      expect(store.activeProfileId).toBe('p1')
      expect(store.openaiConfig.baseUrl).toBe('https://p1.com')
    })
  })

  describe('createProfile', () => {
    it('以当前 config 为模板创建新 Profile', async () => {
      const store = useSettingsStore()
      store.authMethod = 'openai_compatible'
      store.openaiConfig = { baseUrl: 'https://x.com', apiKey: 'sk-x', haikuModel: '', sonnetModel: 'm1', opusModel: '' }

      const id = await store.createProfile('测试配置')

      expect(id).toBeTruthy()
      expect(store.profiles).toHaveLength(1)
      expect(store.profiles[0].name).toBe('测试配置')
      expect(store.profiles[0].openaiConfig.baseUrl).toBe('https://x.com')
      expect(store.expandedProfileId).toBe(id)
      expect(api.profilesSave).toHaveBeenCalled()
    })

    it('name 为空时自动填"未命名"', async () => {
      const store = useSettingsStore()
      const id = await store.createProfile('   ')
      expect(id).toBeTruthy()
      expect(store.profiles[0].name).toBe('未命名')
    })
  })

  describe('updateProfile', () => {
    it('更新指定 Profile 的字段', async () => {
      const store = useSettingsStore()
      store.profiles = [mockProfile('p1', '工作')]
      const originalUpdatedAt = store.profiles[0].updatedAt

      await new Promise(r => setTimeout(r, 5)) // 确保 timestamp 不同
      await store.updateProfile('p1', { name: '工作-改' })

      expect(store.profiles[0].name).toBe('工作-改')
      expect(store.profiles[0].updatedAt).not.toBe(originalUpdatedAt)
    })

    it('更新 active profile 时同步到 config + saveSettings', async () => {
      const store = useSettingsStore()
      store.profiles = [mockProfile('p1', '工作')]
      store.activeProfileId = 'p1'

      await store.updateProfile('p1', {
        openaiConfig: { baseUrl: 'https://new.com', apiKey: 'sk-new', haikuModel: '', sonnetModel: 'm2', opusModel: '' },
      })

      expect(store.openaiConfig.baseUrl).toBe('https://new.com')
      expect(api.saveGuiSettings).toHaveBeenCalled()
    })

    it('更新非 active profile 时不同步 config', async () => {
      const store = useSettingsStore()
      store.profiles = [mockProfile('p1', '工作'), mockProfile('p2', '个人')]
      store.activeProfileId = 'p1'
      vi.clearAllMocks()

      await store.updateProfile('p2', { name: '个人-改' })

      expect(store.profiles[1].name).toBe('个人-改')
      expect(api.saveGuiSettings).not.toHaveBeenCalled()
    })

    it('updateProfile 对不存在的 id 不做任何改变', async () => {
      const store = useSettingsStore()
      store.profiles = [mockProfile('p1', '工作')]
      vi.clearAllMocks()

      await store.updateProfile('nonexistent', { name: '改' })

      expect(store.profiles[0].name).toBe('工作')
      expect(api.profilesSave).not.toHaveBeenCalled()
    })
  })

  describe('deleteProfile', () => {
    it('删除非 active 的 Profile', async () => {
      const store = useSettingsStore()
      store.profiles = [mockProfile('p1', '工作'), mockProfile('p2', '个人')]
      store.activeProfileId = 'p1'

      await store.deleteProfile('p2')

      expect(store.profiles).toHaveLength(1)
      expect(store.profiles[0].id).toBe('p1')
    })

    it('删除 active Profile 时自动切换到第一个', async () => {
      const store = useSettingsStore()
      store.profiles = [mockProfile('p1', '工作'), mockProfile('p2', '个人')]
      store.activeProfileId = 'p2'

      await store.deleteProfile('p2')

      expect(store.activeProfileId).toBe('p1')
    })

    it('只剩 1 个时拒绝删除', async () => {
      const store = useSettingsStore()
      store.profiles = [mockProfile('p1', '工作')]
      store.activeProfileId = 'p1'

      await store.deleteProfile('p1')

      expect(store.profiles).toHaveLength(1)
    })

    it('deleteProfile 对不存在的 id 保留原列表', async () => {
      const store = useSettingsStore()
      store.profiles = [mockProfile('p1', '工作'), mockProfile('p2', '个人')]
      store.activeProfileId = 'p1'

      await store.deleteProfile('nonexistent')

      expect(store.profiles).toHaveLength(2)
    })
  })

  describe('duplicateProfile', () => {
    it('复制一份为新 Profile，名称加"副本"后缀', async () => {
      const store = useSettingsStore()
      store.profiles = [mockProfile('p1', '工作')]

      const newId = await store.duplicateProfile('p1')

      expect(store.profiles).toHaveLength(2)
      expect(store.profiles[1].id).toBe(newId)
      expect(store.profiles[1].name).toBe('工作 副本')
      expect(store.profiles[1].openaiConfig.baseUrl).toBe('https://api.deepseek.com')
      expect(store.expandedProfileId).toBe(newId)
    })

    it('duplicateProfile 对不存在的 id 返回空字符串', async () => {
      const store = useSettingsStore()
      store.profiles = [mockProfile('p1', '工作')]

      const result = await store.duplicateProfile('nonexistent')

      expect(result).toBe('')
      expect(store.profiles).toHaveLength(1)
    })
  })
})
