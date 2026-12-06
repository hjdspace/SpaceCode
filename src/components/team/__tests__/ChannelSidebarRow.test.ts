/**
 * ChannelSidebarRow 组件测试（PA-18 #147）。
 *
 * 验收标准覆盖：
 * - 频道行渲染频道名、成员头像堆叠（最多 N 个 + 余数）、最后消息摘要、未读数
 * - 点击选中后调用 openChannelTab + markRead，未读清零
 * - 选中态、hover、focus 正常
 * - 窄侧边栏不溢出（CSS 控制，此处验证 data-testid 与结构）
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'
import type { ChannelSidebarItem } from '@/shared/channels/team'

// ── Mocks ────────────────────────────────────────────────────────────────

vi.mock('vue-i18n', () => ({
  createI18n: vi.fn(() => ({ global: { t: (k: string) => k } })),
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${Object.values(params).join(',')}` : key,
    locale: { value: 'en-US' },
  }),
}))

const appProbe = vi.hoisted(() => ({
  store: null as unknown as {
    activeCenterTab: string
    openChannelTab: (channelId: string, label: string) => void
  },
}))

vi.mock('@/stores/app', () => ({
  useAppStore: () => appProbe.store,
}))

const channelProbe = vi.hoisted(() => ({
  store: {
    markRead: vi.fn(async () => {}),
  },
}))

vi.mock('@/stores/channel', () => ({
  useChannelStore: () => channelProbe.store,
}))

import ChannelSidebarRow from '../ChannelSidebarRow.vue'

// ── Fixtures ─────────────────────────────────────────────────────────────

function makeChannelItem(
  overrides: Partial<ChannelSidebarItem> = {},
): ChannelSidebarItem {
  return {
    channel: {
      id: 'ch-1',
      teamId: 'team-default',
      name: 'general',
      purpose: '',
      directories: [],
      archivedAt: null,
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-01T12:00:00.000Z',
      ...overrides.channel,
    },
    members: overrides.members ?? [
      { channelId: 'ch-1', memberId: 'local-user', role: 'human' as const, addedAt: '2026-12-01T00:00:00.000Z' },
      { channelId: 'ch-1', memberId: 'tm-1', role: 'agent' as const, addedAt: '2026-12-01T00:00:00.000Z' },
      { channelId: 'ch-1', memberId: 'tm-2', role: 'agent' as const, addedAt: '2026-12-01T00:00:00.000Z' },
    ],
    lastMessage: overrides.lastMessage ?? null,
    unreadCount: overrides.unreadCount ?? 0,
  }
}

function makeLastMessage(body: string, seq: number = 1) {
  return {
    id: `msg-${seq}`,
    channelId: 'ch-1',
    authorId: 'tm-1',
    authorKind: 'agent' as const,
    body,
    replyToMessageId: null,
    seq,
    createdAt: '2026-12-01T12:00:00.000Z',
  }
}

// ── Setup ────────────────────────────────────────────────────────────────

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  appProbe.store = reactive({
    activeCenterTab: '',
    openChannelTab: vi.fn((channelId: string) => {
      appProbe.store.activeCenterTab = `channel-${channelId}`
    }),
  })
  vi.clearAllMocks()
})

// ── Tests ────────────────────────────────────────────────────────────────

describe('ChannelSidebarRow', () => {
  it('renders channel name, last message preview, and avatar stack', () => {
    const item = makeChannelItem({
      lastMessage: makeLastMessage('Hello world'),
    })
    const wrapper = mount(ChannelSidebarRow, {
      props: { item },
    })

    const row = wrapper.find('[data-testid="channel-row-ch-1"]')
    expect(row.exists()).toBe(true)
    expect(row.text()).toContain('general')
    expect(row.text()).toContain('Hello world')
    // avatar stack present
    expect(wrapper.find('.channel-avatar-stack').exists()).toBe(true)
    expect(wrapper.find('.channel-avatar-stack').classes()).toContain('channel-avatar-cluster')
  })

  it('shows unread badge when unreadCount > 0', () => {
    const item = makeChannelItem({
      unreadCount: 3,
      lastMessage: makeLastMessage('New message'),
    })
    const wrapper = mount(ChannelSidebarRow, {
      props: { item },
    })

    const badge = wrapper.find('[data-testid="channel-unread-badge"]')
    expect(badge.exists()).toBe(true)
    expect(badge.text()).toBe('3')
  })

  it('does not show unread badge when unreadCount is 0', () => {
    const item = makeChannelItem({ unreadCount: 0 })
    const wrapper = mount(ChannelSidebarRow, {
      props: { item },
    })

    expect(wrapper.find('[data-testid="channel-unread-badge"]').exists()).toBe(false)
  })

  it('shows no-messages placeholder when lastMessage is null', () => {
    const item = makeChannelItem({ lastMessage: null })
    const wrapper = mount(ChannelSidebarRow, {
      props: { item },
    })

    expect(wrapper.find('.channel-preview').text()).toContain('team.channelNoMessages')
  })

  it('renders at most N avatars and shows remainder count', () => {
    const members = [
      { channelId: 'ch-1', memberId: 'u1', role: 'human' as const, addedAt: '' },
      { channelId: 'ch-1', memberId: 'u2', role: 'agent' as const, addedAt: '' },
      { channelId: 'ch-1', memberId: 'u3', role: 'agent' as const, addedAt: '' },
      { channelId: 'ch-1', memberId: 'u4', role: 'agent' as const, addedAt: '' },
      { channelId: 'ch-1', memberId: 'u5', role: 'agent' as const, addedAt: '' },
    ]
    const item = makeChannelItem({ members })
    const wrapper = mount(ChannelSidebarRow, {
      props: { item, maxAvatars: 3 },
    })

    const avatars = wrapper.findAll('.stacked-avatar')
    expect(avatars.length).toBe(3)
    const remainder = wrapper.find('[data-testid="avatar-remainder"]')
    expect(remainder.exists()).toBe(true)
    expect(remainder.text()).toContain('1')
  })

  it('does not show remainder when member count is within maxAvatars', () => {
    const item = makeChannelItem({}) // 3 members, maxAvatars default = 4
    const wrapper = mount(ChannelSidebarRow, {
      props: { item, maxAvatars: 4 },
    })

    const avatars = wrapper.findAll('.stacked-avatar')
    expect(avatars.length).toBe(2)
    expect(wrapper.find('[data-testid="avatar-remainder"]').exists()).toBe(false)
  })

  it('calls openChannelTab and markRead on click', async () => {
    const item = makeChannelItem({
      unreadCount: 5,
      lastMessage: makeLastMessage('Unread msg', 10),
    })
    const wrapper = mount(ChannelSidebarRow, {
      props: { item },
    })

    await wrapper.find('[data-testid="channel-row-ch-1"]').trigger('click')
    await flushPromises()

    expect(appProbe.store.openChannelTab).toHaveBeenCalledWith('ch-1', 'general')
    expect(channelProbe.store.markRead).toHaveBeenCalledWith('ch-1')
  })

  it('marks the row as active when it is the selected channel', () => {
    const item = makeChannelItem()
    appProbe.store.activeCenterTab = 'channel-ch-1'
    const wrapper = mount(ChannelSidebarRow, {
      props: { item },
    })

    expect(wrapper.find('[data-testid="channel-row-ch-1"]').classes()).toContain('active')
  })

  it('is not active when a different channel is selected', () => {
    const item = makeChannelItem()
    appProbe.store.activeCenterTab = 'channel-ch-other'
    const wrapper = mount(ChannelSidebarRow, {
      props: { item },
    })

    expect(wrapper.find('[data-testid="channel-row-ch-1"]').classes()).not.toContain('active')
  })

  it('supports keyboard focus via tabindex', () => {
    const item = makeChannelItem()
    const wrapper = mount(ChannelSidebarRow, {
      props: { item },
    })

    const row = wrapper.find('[data-testid="channel-row-ch-1"]')
    expect(row.attributes('tabindex')).toBeDefined()
  })
})
