/**
 * Router 侧边栏行（PA-15 #144）。
 *
 * Spec §F / §G：Router 是固定第一位、不可删除的队友。
 * 验收：
 *  - 渲染名字 + title 角色标签 + 头像 + 状态点；
 *  - 点击调用 openRouterTab()（不是 openTeammateTab）；
 *  - 不可拖拽（无 dragstart / 无 grip 把手）；
 *  - 无右键菜单 / 无移动到分组按钮 / 无归档入口；
 *  - Router 行始终在团队分区最前面，先于普通队友行。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { reactive } from 'vue'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('vue-i18n', () => ({
  createI18n: vi.fn(() => ({ global: { t: (k: string) => k } })),
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${Object.values(params).join(',')}` : key,
    locale: { value: 'en-US' },
  }),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {},
}))

const appProbe = vi.hoisted(() => ({
  store: null as unknown as {
    activeCenterTab: string
    openRouterTab: (teammateId: string, label: string) => void
    openTeammateTab: (teammateId: string, label: string) => void
  },
}))

vi.mock('@/stores/app', () => ({
  useAppStore: () => appProbe.store,
}))

vi.mock('@/stores/superAgent', () => ({
  useSuperAgentStore: () => ({
    boundRepoRoot: { value: null },
    routerRunning: { value: false },
    attentionCount: { value: 0 },
    healthProblemCount: { value: 0 },
    reviewRemindedCount: { value: 0 },
  }),
}))

import RouterSidebarRow from '../RouterSidebarRow.vue'

beforeEach(() => {
  setActivePinia(createPinia())
  appProbe.store = reactive({
    activeCenterTab: '',
    openRouterTab: vi.fn(() => {
      appProbe.store.activeCenterTab = 'teammate-router'
    }),
    openTeammateTab: vi.fn(),
  })
  vi.clearAllMocks()
})

describe('RouterSidebarRow', () => {
  it('renders the Router name, title badge, avatar and a status dot', () => {
    const wrapper = mount(RouterSidebarRow)
    const row = wrapper.find('[data-testid="router-sidebar-row"]')
    expect(row.exists()).toBe(true)
    expect(row.text()).toContain('team.routerName')
    expect(row.find('.role-badge').text()).toBe('team.routerTitle')
    expect(row.find('.teammate-avatar').exists()).toBe(true)
    expect(row.find('.status-dot').exists()).toBe(true)
  })

  it('calls openRouterTab on click and marks the row active', async () => {
    const wrapper = mount(RouterSidebarRow)
    const row = wrapper.find('[data-testid="router-sidebar-row"]')
    await row.trigger('click')
    expect(appProbe.store.openRouterTab).toHaveBeenCalledTimes(1)
    // active class follows activeCenterTab === 'teammate-router'
    expect(row.classes()).toContain('active')
  })

  it('does NOT call openTeammateTab', async () => {
    const wrapper = mount(RouterSidebarRow)
    await wrapper.find('[data-testid="router-sidebar-row"]').trigger('click')
    expect(appProbe.store.openTeammateTab).not.toHaveBeenCalled()
  })

  it('is not draggable — has no drag grip handle', () => {
    const wrapper = mount(RouterSidebarRow)
    expect(wrapper.find('.row-grip').exists()).toBe(false)
    expect(wrapper.find('[draggable]').exists()).toBe(false)
  })

  it('has no move-to-group menu button', () => {
    const wrapper = mount(RouterSidebarRow)
    expect(wrapper.find('.row-menu-btn').exists()).toBe(false)
  })

  it('has no archive menu item', () => {
    const wrapper = mount(RouterSidebarRow)
    expect(wrapper.find('[data-testid="archive-teammate"]').exists()).toBe(false)
  })
})
