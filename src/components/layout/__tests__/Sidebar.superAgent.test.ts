/**
 * Sidebar Super Agent 入口移除验证（PA-15 #144）：
 *
 * Router 入口已从 feature-nav 移除，改为侧边栏团队分区固定第一位的
 * RouterSidebarRow（详见 RouterSidebarRow.test.ts）。旧的单例中心 tab
 * 入口（data-testid="super-agent-entry"）不再渲染。
 *
 * 本测试验证：
 *  - Sidebar 不再渲染 super-agent feature-nav 入口；
 *  - 旧的 attention 徽标（data-testid="super-agent-attention-badge"）不在 Sidebar 中。
 *
 * Router 行的交互测试由 RouterSidebarRow.test.ts 覆盖。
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

describe('Sidebar Super Agent entry removed (PA-15)', () => {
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

  it('does not render the old super-agent feature-nav entry', () => {
    const wrapper = mountSidebar(pinia)
    expect(wrapper.find('[data-testid="super-agent-entry"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('does not render the old super-agent attention badge in the feature-nav', () => {
    const wrapper = mountSidebar(pinia)
    expect(wrapper.find('[data-testid="super-agent-attention-badge"]').exists()).toBe(false)
    wrapper.unmount()
  })

  it('openRouterTab creates a teammate-router center tab', async () => {
    const appStore = useAppStore()
    appStore.openRouterTab()

    expect(appStore.activeCenterTab).toBe('teammate-router')
    expect(appStore.centerTabs.filter(tab => tab.id === 'teammate-router')).toHaveLength(1)
  })
})
