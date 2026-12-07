/**
 * Sidebar 在 Bot 视图（全屏接管模式）下的图标栏行为（见 App.vue bot 分支）：
 *
 * Bot 视图激活时 App.vue 只渲染 collapsed Sidebar + BotLayout，
 * 图标栏原本的 handler 只改写被 bot 分支模板忽略的状态（activeTab /
 * sidebarCollapsed / showSettings / showTraceViewer），点击毫无可见反馈。
 *
 * 契约：图标栏动作在 Bot 视图内必须先 exitBotView 再执行原逻辑，
 * 让每个按钮都能一键退回对应功能；Bot 入口自身可 toggle。
 */
import { shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import Sidebar from '../Sidebar.vue'
import { useAppStore } from '@/stores/app'

vi.mock('vue-i18n', () => ({
  createI18n: () => ({
    global: {
      locale: { value: 'en-US' },
      t: (key: string) => key,
    },
  }),
  useI18n: () => ({
    t: (key: string) => key,
    locale: { value: 'en-US' },
    tm: () => undefined,
  }),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    claudeCode: null,
    image: null,
    trace: { event: vi.fn() },
    getCwd: vi.fn().mockResolvedValue('D:/repo'),
    loadGuiSettings: vi.fn().mockResolvedValue({ success: true, data: null }),
    saveGuiSettings: vi.fn().mockResolvedValue({ success: true }),
    getEnv: vi.fn().mockResolvedValue(''),
    notifyEngineSourceChanged: vi.fn().mockResolvedValue(undefined),
    terminal: { onExit: vi.fn() },
    todo: {
      list: vi.fn().mockResolvedValue([]),
      listGroups: vi.fn().mockResolvedValue([]),
      listActiveReminders: vi.fn().mockResolvedValue([]),
      getSyncState: vi.fn().mockResolvedValue({
        supported: false,
        permission: 'unsupported',
        config: { enabled: false, listId: null },
        lists: [],
        conflicts: [],
        syncing: false,
      }),
      onChanged: vi.fn(() => vi.fn()),
      onAgentOperation: vi.fn(() => vi.fn()),
      onReminderDue: vi.fn(() => vi.fn()),
      onSyncStateChanged: vi.fn(() => vi.fn()),
    },
  },
}))

function mountSidebar(pinia: Pinia) {
  return shallowMount(Sidebar, {
    props: { collapsed: false },
    global: { plugins: [pinia] },
  })
}

describe('Sidebar icon rail inside Bot view (fullscreen takeover)', () => {
  let pinia: Pinia

  beforeEach(() => {
    localStorage.clear()
    pinia = createPinia()
    setActivePinia(pinia)
    vi.stubGlobal('crypto', { randomUUID: vi.fn(() => `uuid-${Math.random().toString(36).slice(2)}`) })
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    })
  })

  it.each([
    ['history', 'button[aria-label="sidebar.chatHistory"]'],
    ['explorer', 'button[aria-label="sidebar.fileExplorer"]'],
    ['terminal', 'button[aria-label="sidebar.terminal"]'],
  ])('%s button exits Bot view', async (_name, selector) => {
    const appStore = useAppStore()
    appStore.enterBotView()
    const wrapper = mountSidebar(pinia)

    await wrapper.find(selector).trigger('click')

    expect(appStore.botViewActive).toBe(false)
    wrapper.unmount()
  })

  it('bot entry toggles: exits when active, enters when not', async () => {
    const appStore = useAppStore()
    appStore.enterBotView()
    const wrapper = mountSidebar(pinia)

    await wrapper.find('[data-testid="sidebar-bot-entry"]').trigger('click')
    expect(appStore.botViewActive).toBe(false)

    await wrapper.find('[data-testid="sidebar-bot-entry"]').trigger('click')
    expect(appStore.botViewActive).toBe(true)
    wrapper.unmount()
  })

  it('settings button keeps Bot view active and opens the settings overlay', async () => {
    const appStore = useAppStore()
    appStore.enterBotView()
    const wrapper = mountSidebar(pinia)

    await wrapper.find('button[aria-label="sidebar.settings"]').trigger('click')

    // 设置是整页覆盖层：不退出接管，返回设置后仍留在 super agent 工作台
    expect(appStore.botViewActive).toBe(true)
    expect(appStore.showSettings).toBe(true)
    wrapper.unmount()
  })

  it('settings button still toggles normally outside Bot view', async () => {
    const appStore = useAppStore()
    const wrapper = mountSidebar(pinia)

    await wrapper.find('button[aria-label="sidebar.settings"]').trigger('click')
    expect(appStore.showSettings).toBe(true)

    await wrapper.find('button[aria-label="sidebar.settings"]').trigger('click')
    expect(appStore.showSettings).toBe(false)
    wrapper.unmount()
  })

  it('trace viewer button exits Bot view and opens the trace viewer', async () => {
    const appStore = useAppStore()
    appStore.enterBotView()
    const wrapper = mountSidebar(pinia)

    await wrapper.find('button[aria-label="sidebar.debugTrace"]').trigger('click')

    expect(appStore.botViewActive).toBe(false)
    expect(appStore.showTraceViewer).toBe(true)
    wrapper.unmount()
  })
})
