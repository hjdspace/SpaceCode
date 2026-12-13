/**
 * app store Bot 视图中置 tab 关闭回退契约（SuperAgent Bot 修复）：
 *
 * Bot 视图（botViewActive）下关闭激活的队友/频道 tab 时，不应回退到
 * 主三栏布局的默认 'chat' tab —— 'chat' 不属于 Bot 视图，回退会在
 * Bot 布局里突然渲染默认聊天页。
 *
 * 1. 关闭激活的队友 tab 后，激活同视图内其余 tab（Router 或其他队友）。
 * 2. Bot 视图内再无其他 tab 时，回退到 Router DM（teammate-router）。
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

describe('Bot 视图关闭 tab 回退', () => {
  it('关闭激活的队友 tab 时回退到 Router tab，而不是默认 chat 页', () => {
    const app = useAppStore()
    app.enterBotView()
    app.openRouterTab()
    app.openTeammateTab('tm-1', 'Scout')
    app.openTeammateTab('tm-2', 'Nova')

    app.closeCenterTab('teammate-tm-2')

    expect(app.centerTabs.find((tab) => tab.id === 'teammate-tm-2')).toBeUndefined()
    expect(app.activeCenterTab).not.toBe('chat')
    expect(app.activeCenterTab).toBe('teammate-router')
  })

  it('Router tab 已关闭时，关闭最后一个队友 tab 仍回退到 Router，而不是 chat', () => {
    const app = useAppStore()
    app.enterBotView()
    app.openRouterTab()
    app.openTeammateTab('tm-1', 'Scout')
    app.closeCenterTab('teammate-router')

    app.closeCenterTab('teammate-tm-1')

    expect(app.activeCenterTab).not.toBe('chat')
    expect(app.centerTabs.find((tab) => tab.id === 'teammate-router')).toBeDefined()
    expect(app.activeCenterTab).toBe('teammate-router')
  })

  it('非 Bot 视图保持既有回退语义（首个 tab / chat）', () => {
    const app = useAppStore()
    app.openTeammateTab('tm-1', 'Scout')

    app.closeCenterTab('teammate-tm-1')

    expect(app.activeCenterTab).toBe('chat')
  })

  it('工作流页签是 Bot 主页 tab：打开时原地替换，不叠 tab', () => {
    const app = useAppStore()
    app.enterBotView()
    app.openRouterTab()

    app.openWorkflowTab()

    expect(app.activeCenterTab).toBe('workflow')
    expect(app.centerTabs.filter((tab) => tab.id === 'workflow')).toHaveLength(1)
    expect(app.centerTabs.find((tab) => tab.id === 'teammate-router')).toBeUndefined()

    // 从工作流切回助手：同一位置换回 Router，不会出现两个主页 tab
    app.openRouterTab()
    expect(app.activeCenterTab).toBe('teammate-router')
    expect(app.centerTabs.find((tab) => tab.id === 'workflow')).toBeUndefined()
  })
})

describe('队友新话题 tab', () => {
  it('每个话题会话一个 tab：重复打开只激活，不重复入列', () => {
    const app = useAppStore()
    app.enterBotView()
    app.openRouterTab()

    app.openTeammateTopicTab('Scout · New topic 1', 'topic-session-1')
    app.openRouterTab()
    app.openTeammateTopicTab('Scout · New topic 1', 'topic-session-1')

    const topicTabs = app.centerTabs.filter((tab) => tab.id.startsWith('teammate-topic-'))
    expect(topicTabs).toHaveLength(1)
    expect(topicTabs[0].id).toBe('teammate-topic-topic-session-1')
    expect(app.activeCenterTab).toBe('teammate-topic-topic-session-1')
  })

  it('关闭激活的话题 tab 回退到视图内其余 tab，而不是 chat', () => {
    const app = useAppStore()
    app.enterBotView()
    app.openRouterTab()
    app.openTeammateTopicTab('Scout · New topic 1', 'topic-session-1')

    app.closeCenterTab('teammate-topic-topic-session-1')

    expect(app.activeCenterTab).toBe('teammate-router')
  })
})

describe('退出 Bot 视图恢复进入前的中置标签', () => {
  it('会话 tab：bot 视图切到 Router 后退出，恢复之前的会话聊天页', () => {
    const app = useAppStore()
    app.activeCenterTab = 'session-before-bot'
    app.enterBotView()
    app.openRouterTab()
    expect(app.activeCenterTab).toBe('teammate-router')

    app.exitBotView()

    expect(app.activeCenterTab).toBe('session-before-bot')
  })

  it('默认 chat：退出后回到 chat', () => {
    const app = useAppStore()
    app.enterBotView()
    app.openRouterTab()

    app.exitBotView()

    expect(app.activeCenterTab).toBe('chat')
  })

  it('进入前的 tab 已在 bot 视图里被关闭时，回退到 chat', () => {
    const app = useAppStore()
    app.openTeammateTab('tm-1', 'Scout')
    expect(app.activeCenterTab).toBe('teammate-tm-1')

    app.enterBotView()
    app.openRouterTab()
    app.closeCenterTab('teammate-tm-1')
    app.exitBotView()

    expect(app.activeCenterTab).toBe('chat')
  })

  it('再进入 bot 视图时重新记录当前标签，重复退出不复活旧值', () => {
    const app = useAppStore()
    app.activeCenterTab = 'session-first'
    app.enterBotView()
    app.exitBotView()
    expect(app.activeCenterTab).toBe('session-first')

    // 第二次进入后切到别的会话，退出应恢复第二段的标签而不是 session-first
    app.activeCenterTab = 'session-second'
    app.enterBotView()
    app.openRouterTab()
    app.exitBotView()

    expect(app.activeCenterTab).toBe('session-second')
  })
})
