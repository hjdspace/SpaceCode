// 临时复现测试：验证「绑定会话的 pane 点击 Super Agent 入口后不切换」的根因。
import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useAppStore } from '@/stores/app'
import { useChatSessionStore } from '@/stores/chatSession'
import { useSplitLayoutStore } from '@/stores/splitLayout'

vi.mock('vue-i18n', () => ({
  createI18n: () => ({ global: { locale: { value: 'en-US' }, t: (key: string) => key } }),
  useI18n: () => ({ t: (key: string) => key, locale: { value: 'en-US' }, tm: () => undefined }),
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
    git: { getStatus: vi.fn().mockResolvedValue(null), getFullDiff: vi.fn().mockResolvedValue(null), getRoot: vi.fn().mockResolvedValue(null), isRepo: vi.fn().mockResolvedValue(false) },
    artifacts: { list: vi.fn().mockResolvedValue({ artifacts: [] }) },
  },
}))

vi.mock('@/services/llm', () => ({
  initLLMService: vi.fn().mockResolvedValue(undefined),
  updateConfig: vi.fn(),
  llmState: { provider: { value: 'anthropic' }, isConfigured: { value: true } },
}))

// 被测逻辑在 SplitContainer 自身的 store 同步 watcher 上，子组件树全部打桩，
// 避免把 ChatPanel / xterm 的整棵依赖图拖进测试。
vi.mock('../PaneNodeView.vue', () => ({ default: { name: 'PaneNodeView', template: '<div />' } }))
vi.mock('../TerminalHost.vue', () => ({ default: { name: 'TerminalHost', template: '<div />' } }))

describe('SplitContainer global tab → active pane sync', () => {
  let pinia: Pinia

  beforeEach(() => {
    localStorage.clear()
    pinia = createPinia()
    setActivePinia(pinia)
    vi.stubGlobal('crypto', { randomUUID: vi.fn(() => `uuid-${Math.random().toString(36).slice(2)}`) })
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  })

  it('session 绑定的 pane 点击 Super Agent 后应切到 Super Agent', async () => {
    const { default: SplitContainer } = await import('../SplitContainer.vue')
    const appStore = useAppStore()
    const splitLayout = useSplitLayoutStore()
    const sessionStore = useChatSessionStore()

    const session = sessionStore.createSession('A')
    const tabId = `session-${session.id}`
    appStore.activeCenterTab = tabId
    splitLayout.setPaneContent(splitLayout.activePaneId as string, { kind: 'session', tabId })

    const wrapper = shallowMount(SplitContainer, { global: { plugins: [pinia] } })
    appStore.openSuperAgentTab()
    await flushPromises()

    expect(splitLayout.activePane?.content).toEqual({ kind: 'session', tabId: 'super-agent' })
    expect(sessionStore.currentSessionId).toBe(session.id)
    wrapper.unmount()
  })

  it('从 Super Agent 切回会话 tab 时 pane 恢复会话绑定', async () => {
    const { default: SplitContainer } = await import('../SplitContainer.vue')
    const appStore = useAppStore()
    const splitLayout = useSplitLayoutStore()
    const sessionStore = useChatSessionStore()

    const session = sessionStore.createSession('B')
    const tabId = `session-${session.id}`
    appStore.activeCenterTab = 'super-agent'
    splitLayout.setPaneContent(splitLayout.activePaneId as string, { kind: 'session', tabId: 'super-agent' })

    const wrapper = shallowMount(SplitContainer, { global: { plugins: [pinia] } })
    appStore.activeCenterTab = tabId
    await flushPromises()

    expect(splitLayout.activePane?.content).toEqual({ kind: 'session', tabId })
    expect(sessionStore.currentSessionId).toBe(session.id)
    wrapper.unmount()
  })
})
