/**
 * 迁移与模板文件入口的落点。
 *
 * 「设置 → 个人助手团队」页删除后，整队迁移导出/导入与模板文件导入只剩侧边栏
 * 溢出菜单这一个入口；这里钉住菜单真的打开对应对话框，避免入口随页面一起消失。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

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
vi.mock('@/services/electronAPI', () => ({
  api: {
    transferFile: {
      saveFile: vi.fn(async () => null),
      openFile: vi.fn(async () => null),
      revealFile: vi.fn(async () => {}),
    },
    team: { command: vi.fn(async () => ({ ok: true, value: null })) },
  },
}))

import BotSidebar from '../BotSidebar.vue'
import { api } from '@/services/electronAPI'

async function openMoreMenu() {
  const wrapper = mount(BotSidebar, { global: { stubs: { TeammateAvatar: true } } })
  await wrapper.find('[data-testid="bot-more-menu"]').trigger('click')
  await flushPromises()
  return wrapper
}

describe('BotSidebar 迁移与模板文件入口', () => {
  beforeEach(() => {
    stores.team.teammates = []
    stores.channel.channels = []
    vi.clearAllMocks()
  })

  it('溢出菜单打开整队迁移导出对话框', async () => {
    const wrapper = await openMoreMenu()
    await wrapper.find('[data-testid="bot-export-transfer"]').trigger('click')
    await flushPromises()
    expect(document.querySelector('[data-testid="team-transfer-dialog"]')).not.toBeNull()
    wrapper.unmount()
  })

  it('溢出菜单打开整队迁移导入对话框', async () => {
    const wrapper = await openMoreMenu()
    await wrapper.find('[data-testid="bot-import-transfer"]').trigger('click')
    await flushPromises()
    expect(document.querySelector('[data-testid="transfer-import-choose"]')).not.toBeNull()
    wrapper.unmount()
  })

  it('溢出菜单打开模板文件导入对话框并读取所选文件', async () => {
    const wrapper = await openMoreMenu()
    await wrapper.find('[data-testid="bot-import-template"]').trigger('click')
    await flushPromises()
    // 模板导入打开即弹文件选择；用例里取消选择，对话框随即关闭，
    // 因此用「确实发起了读取」证明入口接上了对话框。
    expect(api.transferFile.openFile).toHaveBeenCalled()
    wrapper.unmount()
  })
})
