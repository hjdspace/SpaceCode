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
    closeCenterTab: vi.fn(),
    infoPanelVisible: false,
    infoPanelTabs: [] as unknown[],
  },
  team: {
    teammates: [
      { id: 'tm-1', name: 'Scout', title: '', archivedAt: null },
    ] as unknown[],
    layout: { memberAssignments: {}, memberOrder: [] },
    ensureLoaded: vi.fn(async () => {}),
    teammateById: vi.fn(() => null),
  },
  teamDm: { ensureDmSession: vi.fn(async () => {}) },
  channel: {
    channels: [] as unknown[],
    ensureLoaded: vi.fn(async () => {}),
    refresh: vi.fn(async () => {}),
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
  createI18n: () => ({ global: { t: (key: string) => key } }),
}))
vi.mock('@/services/electronAPI', () => ({ api: mocks.api }))
vi.mock('@/stores/app', () => ({ useAppStore: () => mocks.app }))
vi.mock('@/stores/team', () => ({ useTeamStore: () => mocks.team }))
vi.mock('@/stores/teamDm', () => ({ useTeamDmStore: () => mocks.teamDm }))
vi.mock('@/stores/channel', () => ({ useChannelStore: () => mocks.channel }))
vi.mock('@/stores/superAgent', () => ({ useSuperAgentStore: () => mocks.superAgent }))

import BotLayout from '../BotLayout.vue'

async function mountBotLayout() {
  const wrapper = mount(BotLayout, {
    global: {
      stubs: { ChatPanel: true, TeammateAvatar: true, ChannelAvatar: true },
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
})
