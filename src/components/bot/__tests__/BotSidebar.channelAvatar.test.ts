import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'

const stores = vi.hoisted(() => ({
  app: {
    activeCenterTab: '',
    exitBotView: vi.fn(),
    openTeammateTab: vi.fn(),
    openChannelTab: vi.fn(),
    openWorkerTab: vi.fn(),
    openRouterTab: vi.fn(),
    openTeammateSettings: vi.fn(),
    openChannelSettings: vi.fn(),
    closeCenterTab: vi.fn(),
    closeInfoTab: vi.fn(),
    centerTabs: [] as unknown[],
  },
  team: {
    teammates: [] as unknown[],
    layout: { memberAssignments: {}, memberOrder: [] as string[], groups: [] as unknown[] },
    ensureLoaded: vi.fn(async () => {}),
    teammateById: vi.fn(() => null),
    moveMember: vi.fn(async () => null),
    archiveTeammate: vi.fn(async () => null),
    createTeammate: vi.fn(),
  },
  channel: {
    channels: [] as unknown[],
    archivedChannels: [] as unknown[],
    ensureLoaded: vi.fn(async () => {}),
    channelById: vi.fn(() => undefined),
    markRead: vi.fn(async () => {}),
    unarchiveChannel: vi.fn(async () => null),
    archiveChannel: vi.fn(async () => null),
  },
  teamDm: {
    dmSessionByTeammate: vi.fn(() => null),
    unreadCount: vi.fn(() => 0),
    markTeammateRead: vi.fn(),
    markTeammateUnread: vi.fn(),
    createDmTopic: vi.fn(),
  },
  prefs: {
    pinnedItems: vi.fn(() => []),
    isAgentHidden: vi.fn(() => false),
    togglePin: vi.fn(),
    hideAgent: vi.fn(),
    restoreAgent: vi.fn(),
    forget: vi.fn(),
  },
  superAgent: {
    attentionCount: 0,
    reviewRemindedCount: 0,
    healthProblemCount: 0,
    routerRunning: false,
    ticketBoard: null,
  },
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))
vi.mock('@/stores/app', () => ({ useAppStore: () => stores.app }))
vi.mock('@/stores/team', () => ({ useTeamStore: () => stores.team }))
vi.mock('@/stores/channel', () => ({ useChannelStore: () => stores.channel }))
vi.mock('@/stores/teamDm', () => ({ useTeamDmStore: () => stores.teamDm }))
vi.mock('@/stores/teamSidebarPrefs', () => ({ useTeamSidebarPrefsStore: () => stores.prefs }))
vi.mock('@/stores/turn', () => ({ useTurnStore: () => ({ getIsLoading: () => false }) }))
vi.mock('@/stores/chatSession', () => ({ useChatSessionStore: () => ({ getSession: () => null }) }))
vi.mock('@/stores/superAgent', () => ({ useSuperAgentStore: () => stores.superAgent }))

import BotSidebar from '../BotSidebar.vue'

describe('BotSidebar channel avatars', () => {
  beforeEach(() => {
    stores.app.activeCenterTab = ''
    stores.team.teammates = []
    stores.channel.channels = [
      {
        channel: { id: 'ch-1', name: 'test', purpose: '' },
        members: [
          { channelId: 'ch-1', memberId: 'tm-1', role: 'agent', addedAt: '' },
          { channelId: 'ch-1', memberId: 'tm-2', role: 'agent', addedAt: '' },
          { channelId: 'ch-1', memberId: 'tm-3', role: 'agent', addedAt: '' },
        ],
        lastMessage: null,
        unreadCount: 0,
      },
    ]
  })

  it('keeps the channel avatar cluster out of the teammate horizontal row layout', () => {
    const wrapper = mount(BotSidebar, {
      global: { stubs: { TeammateAvatar: true } },
    })
    const avatar = wrapper.find('.channel-row .channel-avatar-stack')

    expect(avatar.classes()).toContain('channel-avatar-cluster')
    expect(avatar.classes()).not.toContain('row-avatar')
    expect(wrapper.findAll('.channel-row .stacked-avatar')).toHaveLength(3)

    wrapper.unmount()
  })
})
