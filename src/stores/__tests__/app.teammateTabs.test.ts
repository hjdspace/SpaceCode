/**
 * app store 队友中置 tab 行为契约（PA-05 #134）：
 *
 * 1. openTeammateTab 打开 `teammate-<id>` tab 并激活；重复打开同一队友只激活，不重复 push。
 * 2. 队友改名后再打开同一 tab，标签随最新名字更新。
 * 3. teammate tab 可关闭；关闭后激活相邻 tab（沿用 closeCenterTab 语义）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

const probe = vi.hoisted(() => ({
  api: {
    cron: { setProjectRoot: vi.fn() },
    readFile: vi.fn(),
    preview: { getUrl: vi.fn() },
  },
  session: null as unknown as { sessions: unknown[]; currentSessionId: string | null; workingDirectory: string },
  terminal: null as unknown as { tabs: unknown[] },
  split: null as unknown as { leaves: unknown[]; clearLeavesForTab: () => void },
}))

vi.mock('@/services/electronAPI', () => ({ api: probe.api }))

vi.mock('../chatSession', () => ({
  useChatSessionStore: () => probe.session,
}))

vi.mock('../terminal', () => ({
  useTerminalStore: () => probe.terminal,
}))

vi.mock('../splitLayout', () => ({
  useSplitLayoutStore: () => probe.split,
}))

vi.mock('@/i18n', () => ({
  i18n: { global: { t: (key: string) => key } },
}))

vi.mock('../superAgent', () => ({
  useSuperAgentStore: () => ({}),
}))

import { useAppStore } from '../app'

beforeEach(() => {
  setActivePinia(createPinia())
  probe.session = { sessions: [] as any[], currentSessionId: null, workingDirectory: '' }
  probe.terminal = { tabs: [] as any[] }
  probe.split = { leaves: [] as any[], clearLeavesForTab: vi.fn() }
  vi.clearAllMocks()
})

describe('openTeammateTab', () => {
  it('opens and activates a closable teammate tab, reusing it on repeat clicks', () => {
    const app = useAppStore()
    app.showSettings = true

    app.openTeammateTab('tm-1', 'Scout')
    expect(app.activeCenterTab).toBe('teammate-tm-1')
    const opened = app.centerTabs.find((tab) => tab.id === 'teammate-tm-1')
    expect(opened).toMatchObject({ label: 'Scout', closable: true })
    // 全屏视图（如设置）要让位给中置 tab
    expect(app.showSettings).toBe(false)

    app.openTeammateTab('tm-1', 'Scout')
    expect(app.centerTabs.filter((tab) => tab.id === 'teammate-tm-1')).toHaveLength(1)
    expect(app.activeCenterTab).toBe('teammate-tm-1')
  })

  it('refreshes the tab label with the latest teammate name', () => {
    const app = useAppStore()

    app.openTeammateTab('tm-1', 'Scout')
    app.openTeammateTab('tm-1', 'Scout Prime')

    expect(app.centerTabs.find((tab) => tab.id === 'teammate-tm-1')?.label).toBe('Scout Prime')
  })

  it('closes the teammate tab and falls back to an adjacent tab', () => {
    const app = useAppStore()

    app.openTeammateTab('tm-1', 'Scout')
    app.closeCenterTab('teammate-tm-1')

    expect(app.centerTabs.find((tab) => tab.id === 'teammate-tm-1')).toBeUndefined()
    expect(app.activeCenterTab).toBe('chat')
  })
})
