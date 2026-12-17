/**
 * 右侧面板终端页签与面板页签合并在一行：
 * 容器页签（id 'terminal-panel'）激活时展开成每个终端一个页签，
 * + 新建终端在同一行，关掉最后一个终端时容器页签一起收。
 */
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import InfoPanelTabBar from '../InfoPanelTabBar.vue'
import { useAppStore } from '@/stores/app'
import { useTerminalStore } from '@/stores/terminal'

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
    terminal: { onExit: vi.fn(), kill: vi.fn() },
  },
}))

function openTerminalContainer() {
  useAppStore().openInfoTab({
    id: 'terminal-panel',
    type: 'terminal',
    title: 'Terminal',
    icon: null,
    data: null,
    closeable: true,
  })
}

describe('InfoPanelTabBar 终端页签合并', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
  })

  it('容器页签激活时展开成每个终端一行页签，且不再渲染容器页签本身', () => {
    openTerminalContainer()
    const terminalStore = useTerminalStore()
    terminalStore.createTab()
    terminalStore.createTab()

    const wrapper = mount(InfoPanelTabBar)
    const labels = wrapper.findAll('.info-tab .tab-label').map(n => n.text())

    expect(labels).toEqual(['Terminal 1', 'Terminal 2'])
    expect(wrapper.find('.new-terminal-btn').exists()).toBe(true)
  })

  it('点终端页签切换终端，面板仍停在终端容器上', async () => {
    openTerminalContainer()
    const terminalStore = useTerminalStore()
    const first = terminalStore.createTab()
    terminalStore.createTab()

    const wrapper = mount(InfoPanelTabBar)
    await wrapper.findAll('.info-tab')[0].trigger('click')

    expect(useAppStore().activeInfoTabId).toBe('terminal-panel')
    expect(terminalStore.activeTabId).toBe(first)
  })

  it('+ 在同一行新建终端，关掉最后一个终端时容器页签一起关闭', async () => {
    openTerminalContainer()
    const terminalStore = useTerminalStore()
    terminalStore.createTab()

    const wrapper = mount(InfoPanelTabBar)
    await wrapper.find('.new-terminal-btn').trigger('click')
    expect(terminalStore.tabs).toHaveLength(2)

    while (terminalStore.tabs.length > 0) {
      await wrapper.findAll('.info-tab')[0].find('.tab-close').trigger('click')
    }

    expect(useAppStore().infoPanelTabs).toHaveLength(0)
    expect(wrapper.find('.new-terminal-btn').exists()).toBe(false)
  })
})
