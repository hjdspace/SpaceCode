/**
 * BotLayout 创建频道后侧边栏刷新契约（SuperAgent Bot 修复）：
 *
 * CreateChannelModal 发出 created 后，BotLayout 必须重拉频道侧边栏投影
 * （channelStore.refresh），否则 ensureLoaded 的幂等缓存会跳过重拉，
 * 新建的频道不出现在侧边栏（用户需重启才能看到）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const mocks = vi.hoisted(() => ({
  api: {
    team: {
      command: vi.fn(async (cmd: { type: string }) => {
        if (cmd.type === 'team.channel.create') {
          return { ok: true, value: { id: 'ch-new', name: 'test-channel' } }
        }
        return { ok: true, value: {} }
      }),
    },
  },
  app: {
    centerTabs: [] as unknown[],
    activeCenterTab: 'teammate-router',
    openRouterTab: vi.fn(),
    openTeammateTopicTab: vi.fn(),
    closeCenterTab: vi.fn(),
    openTeammateTab: vi.fn(),
    openWorkerTab: vi.fn(),
    openChannelTab: vi.fn(),
    openTeammateSettings: vi.fn(),
    openChannelSettings: vi.fn(),
    closeInfoTab: vi.fn(),
    exitBotView: vi.fn(),
    infoPanelVisible: false,
    infoPanelTabs: [] as unknown[],
  },
  team: {
    teammates: [
      { id: 'tm-1', name: 'Scout', title: '', archivedAt: null },
    ] as unknown[],
    layout: { groups: [], memberAssignments: {}, memberOrder: [] },
    ensureLoaded: vi.fn(async () => {}),
    teammateById: vi.fn((): Record<string, unknown> | null => null),
    createTeammate: vi.fn(),
    archiveTeammate: vi.fn(),
    moveMember: vi.fn(),
  },
  teamDm: {
    ensureDmSession: vi.fn(async () => {}),
    sendDmWelcome: vi.fn(async () => {}),
    createDmTopic: vi.fn(async () => ({ id: 'topic-session-1' })),
    dmSessionByTeammate: vi.fn((): unknown => null),
    unreadCount: vi.fn(() => 0),
    markTeammateRead: vi.fn(),
    markTeammateUnread: vi.fn(),
  },
  session: {
    getSession: vi.fn(() => null),
  },
  channel: {
    channels: [] as unknown[],
    archivedChannels: [] as unknown[],
    channelById: vi.fn((_id?: string): unknown => null),
    ensureLoaded: vi.fn(async () => {}),
    refresh: vi.fn(async () => {}),
    markRead: vi.fn(),
    archiveChannel: vi.fn(),
    unarchiveChannel: vi.fn(),
  },
  superAgent: {
    attentionCount: 0,
    reviewRemindedCount: 0,
    healthProblemCount: 0,
    routerRunning: false,
    ticketBoard: null,
  },
  sidebarPrefs: {
    pinnedItems: vi.fn((): unknown[] => []),
    isPinned: vi.fn(() => false),
    isAgentHidden: vi.fn(() => false),
    togglePin: vi.fn(),
    hideAgent: vi.fn(),
    restoreAgent: vi.fn(),
    forget: vi.fn(),
  },
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
  createI18n: () => ({ global: { t: (key: string) => key } }),
}))
vi.mock('@/services/electronAPI', () => ({ api: mocks.api }))
vi.mock('@/stores/app', () => ({
  useAppStore: () => mocks.app,
  isBotBaseTabId: (id: string) =>
    id === 'teammate-router'
    || id === 'super-agent'
    || (id.startsWith('teammate-') && !id.startsWith('teammate-topic-'))
    || id.startsWith('channel-'),
}))
vi.mock('@/stores/team', () => ({ useTeamStore: () => mocks.team }))
vi.mock('@/stores/teamDm', () => ({ useTeamDmStore: () => mocks.teamDm }))
vi.mock('@/stores/channel', () => ({ useChannelStore: () => mocks.channel }))
vi.mock('@/stores/chatSession', () => ({ useChatSessionStore: () => mocks.session }))
vi.mock('@/stores/superAgent', () => ({ useSuperAgentStore: () => mocks.superAgent }))
vi.mock('@/stores/teamSidebarPrefs', () => ({ useTeamSidebarPrefsStore: () => mocks.sidebarPrefs }))
vi.mock('@/stores/turn', () => ({ useTurnStore: () => ({ getIsLoading: () => false }) }))

import BotLayout from '../BotLayout.vue'

async function mountBotLayout() {
  const wrapper = mount(BotLayout, {
    global: {
      stubs: {
        ChatPanel: true,
        TeammateAvatar: true,
        ChannelAvatar: true,
        CreateAgentModal: { name: 'CreateAgentModal', template: '<div />' },
      },
    },
  })
  await flushPromises()
  return wrapper
}

describe('BotLayout 创建频道后侧边栏刷新', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.channel.channels = []
  })

  it('创建频道成功后重拉频道投影并关闭弹窗', async () => {
    const wrapper = await mountBotLayout()

    // 打开「新建 → 新建频道」
    await wrapper.find('.new-button').trigger('click')
    const menuItems = wrapper.findAll('.new-menu-item')
    await menuItems[1].trigger('click') // 0: 新建队友, 1: 新建频道
    expect(wrapper.findComponent({ name: 'CreateChannelModal' }).exists()).toBe(true)

    // 填频道名 + 选一个成员 + 点创建（弹窗 Teleport 到 body，走 document 级 DOM 事件）
    const nameInput = document.querySelector('[data-testid="create-channel-name"]') as HTMLInputElement
    nameInput.value = 'test-channel'
    nameInput.dispatchEvent(new Event('input', { bubbles: true }))
    await flushPromises()

    const memberRow = document.querySelector('.member-row') as HTMLElement
    memberRow.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()

    const createBtn = document.querySelector('.btn-primary') as HTMLElement
    createBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()

    // 弹窗关闭（loading 结束、emit('created') 被处理）
    expect(wrapper.findComponent({ name: 'CreateChannelModal' }).exists()).toBe(false)
    // 必须重拉侧边栏投影，而不是幂等的 ensureLoaded
    expect(mocks.channel.refresh).toHaveBeenCalled()

    wrapper.unmount()
  })

  it('新建队友后打开 DM 并发送欢迎轮', async () => {
    const wrapper = await mountBotLayout()
    const teammate = {
      id: 'tm-new',
      name: 'Builder',
      archivedAt: null,
    }

    await wrapper.find('.new-button').trigger('click')
    await wrapper.findAll('.new-menu-item')[0].trigger('click')
    wrapper.findComponent({ name: 'CreateAgentModal' }).vm.$emit('created', teammate)
    await flushPromises()

    expect(mocks.team.ensureLoaded).toHaveBeenCalled()
    expect(mocks.teamDm.ensureDmSession).toHaveBeenCalledWith(teammate)
    expect(mocks.app.openTeammateTab).toHaveBeenCalledWith(teammate.id, teammate.name)
    expect(mocks.teamDm.sendDmWelcome).toHaveBeenCalledWith(teammate)

    wrapper.unmount()
  })
})

describe('BotLayout 新话题按钮', () => {
  it('队友对话时显示 +，点击为当前队友创建话题并打开话题 tab', async () => {
    mocks.app.activeCenterTab = 'teammate-tm-1'
    mocks.app.centerTabs = [{ id: 'teammate-tm-1', label: 'Scout', icon: null, closable: true }]
    mocks.team.teammateById = vi.fn(() => ({
      id: 'tm-1',
      name: 'Scout',
      instructions: '',
      directoryBindings: [],
      model: 'sonnet',
      reasoningEffort: 'medium',
      permissionProfile: 'default',
    }))

    const wrapper = await mountBotLayout()
    const button = wrapper.find('[data-testid="bot-new-topic-btn"]')
    expect(button.exists()).toBe(true)

    await button.trigger('click')
    await flushPromises()

    expect(mocks.teamDm.createDmTopic).toHaveBeenCalledTimes(1)
    expect(mocks.app.openTeammateTopicTab).toHaveBeenCalledWith(
      expect.stringContaining('Scout'),
      'topic-session-1',
    )
    wrapper.unmount()
  })

  it('Router 对话不显示 +（话题只属于队友 DM）', async () => {
    mocks.app.activeCenterTab = 'teammate-router'
    mocks.app.centerTabs = [{ id: 'teammate-router', label: 'Router', icon: null, closable: true }]

    const wrapper = await mountBotLayout()
    expect(wrapper.find('[data-testid="bot-new-topic-btn"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('BotLayout tab 再次点击打开设置', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('再次点击当前助手 tab 打开助手设置', async () => {
    mocks.app.activeCenterTab = 'teammate-tm-1'
    mocks.app.centerTabs = [{ id: 'teammate-tm-1', label: 'Scout', icon: null, closable: false }]
    mocks.team.teammateById = vi.fn((id?: string) =>
      (id === 'tm-1' ? { id: 'tm-1', name: 'Scout' } : null))

    const wrapper = await mountBotLayout()
    await wrapper.find('.bot-tab-select').trigger('click')

    expect(mocks.app.openTeammateSettings).toHaveBeenCalledWith('tm-1', 'Scout')
    wrapper.unmount()
  })

  it('再次点击当前频道 tab 打开频道设置', async () => {
    mocks.app.activeCenterTab = 'channel-ch-1'
    mocks.app.centerTabs = [{ id: 'channel-ch-1', label: 'test', icon: null, closable: false }]
    mocks.channel.channelById.mockReturnValue({
      channel: { id: 'ch-1', name: 'test' },
      members: [],
      lastMessage: null,
      unreadCount: 0,
    })

    const wrapper = await mountBotLayout()
    await wrapper.find('.bot-tab-select').trigger('click')

    expect(mocks.app.openChannelSettings).toHaveBeenCalledWith('ch-1', 'test')
    wrapper.unmount()
  })

  it('切换到别的 tab 不打开设置', async () => {
    mocks.app.activeCenterTab = 'teammate-router'
    mocks.app.centerTabs = [
      { id: 'teammate-router', label: 'Router', icon: null, closable: false },
      { id: 'teammate-tm-1', label: 'Scout', icon: null, closable: false },
    ]
    mocks.team.teammateById = vi.fn(() => ({ id: 'tm-1', name: 'Scout' }))

    const wrapper = await mountBotLayout()
    await wrapper.findAll('.bot-tab-select')[1].trigger('click')

    expect(mocks.app.openTeammateSettings).not.toHaveBeenCalled()
    wrapper.unmount()
  })
})

describe('BotLayout Router tab 行齿轮', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('Router 主页 tab 上显示齿轮并派发授权策略事件', async () => {
    mocks.app.activeCenterTab = 'teammate-router'
    mocks.app.centerTabs = [{ id: 'teammate-router', label: 'Router', icon: null, closable: false }]

    const wrapper = await mountBotLayout()
    const gear = wrapper.find('[data-testid="bot-tab-settings"]')
    expect(gear.exists()).toBe(true)

    const listener = vi.fn()
    window.addEventListener('bot:toggle-router-settings', listener)
    await gear.trigger('click')
    window.removeEventListener('bot:toggle-router-settings', listener)
    expect(listener).toHaveBeenCalledTimes(1)

    wrapper.unmount()
  })

  it('助手 tab 上不显示 Router 齿轮', async () => {
    mocks.app.activeCenterTab = 'teammate-tm-1'
    mocks.app.centerTabs = [{ id: 'teammate-tm-1', label: 'Scout', icon: null, closable: false }]
    mocks.team.teammateById = vi.fn(() => ({ id: 'tm-1', name: 'Scout' }))

    const wrapper = await mountBotLayout()
    expect(wrapper.find('[data-testid="bot-tab-settings"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('BotLayout 频道 tab 身份', () => {
  it('频道 tab 用成员头像堆叠替掉 # 图标', async () => {
    mocks.channel.channelById.mockReturnValue({
      channel: { id: 'ch-1', name: 'test' },
      members: [
        { memberId: 'tm-1', role: 'agent', addedAt: '' },
        { memberId: 'tm-2', role: 'agent', addedAt: '' },
      ],
      lastMessage: null,
      unreadCount: 0,
    })
    mocks.app.activeCenterTab = 'channel-ch-1'
    mocks.app.centerTabs = [{ id: 'channel-ch-1', label: 'test', icon: null, closable: false }]

    const wrapper = mount(BotLayout, {
      global: {
        stubs: {
          ChatPanel: true,
          TeammateAvatar: true,
          CreateAgentModal: { name: 'CreateAgentModal', template: '<div />' },
        },
      },
    })
    await flushPromises()

    const tab = wrapper.find('.bot-tab')
    expect(tab.find('.channel-avatar-stack').exists()).toBe(true)
    expect(tab.find('.channel-avatar-fallback').exists()).toBe(false)
    expect(tab.text()).toContain('test')

    wrapper.unmount()
  })
})
