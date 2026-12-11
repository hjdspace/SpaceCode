/**
 * 办公模式右侧面板启动器：产物面板不再随消息发送自动弹出，
 * 用户需要从启动器的「产物」入口手动重开（排在「流水线」下方）。
 */
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import PanelLauncher from '../PanelLauncher.vue'
import { useAppStore } from '@/stores/app'

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
  createI18n: () => ({
    global: {
      locale: { value: 'en-US' },
      t: (key: string) => key,
    },
  }),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    claudeCode: null,
    trace: { event: vi.fn() },
    getCwd: vi.fn().mockResolvedValue('D:/repo'),
    cron: { setProjectRoot: vi.fn() },
    loadGuiSettings: vi.fn().mockResolvedValue({ success: true, data: null }),
    saveGuiSettings: vi.fn().mockResolvedValue({ success: true }),
    getEnv: vi.fn().mockResolvedValue(''),
  },
}))

describe('PanelLauncher artifacts entry', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    vi.stubGlobal('crypto', { randomUUID: vi.fn(() => 'uuid-test') })
  })

  it('办公模式下在「流水线」下方提供产物入口，点击打开产物面板', async () => {
    const appStore = useAppStore()
    appStore.mode = 'work'

    const wrapper = mount(PanelLauncher)
    const items = wrapper.findAll('.launcher-item')
    const labels = items.map(item => item.find('.item-label').text())
    const factoryIndex = labels.indexOf('panel.factory')
    const artifactsIndex = labels.indexOf('panel.artifacts')

    expect(factoryIndex).toBeGreaterThan(-1)
    // 新增入口紧跟「流水线」，作为手动查看产物的固定途径
    expect(artifactsIndex).toBe(factoryIndex + 1)

    await items[artifactsIndex].trigger('click')

    expect(appStore.infoPanelVisible).toBe(true)
    expect(appStore.activeInfoTabId).toBe('artifacts-panel')
  })
})
