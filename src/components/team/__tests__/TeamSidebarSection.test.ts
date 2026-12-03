/**
 * 侧边栏团队分区（PA-05 #134）的关键交互挂载测试：
 *
 * 1. 挂载即从投影加载队友，渲染非归档队友行（名字 + title 角色标签 + 头像 + 状态点）。
 * 2. 点击行调用 openTeammateTab(id, name)，激活行有选中态。
 * 3. 归档队友不渲染。
 * 4. 投影事件回流后行随增删实时更新。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { reactive } from 'vue'

const H = vi.hoisted(() => ({
  listeners: [] as Array<(event: Record<string, unknown>) => void>,
  teammates: [] as Array<Record<string, unknown>>,
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${Object.values(params).join(',')}` : key,
    locale: { value: 'en-US' },
  }),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    team: {
      state: vi.fn(async () => ({
        ok: true as const,
        value: { seq: 1, asOf: 0, teams: [], teammates: H.teammates },
      })),
      onProjection: vi.fn((listener: (event: Record<string, unknown>) => void) => {
        H.listeners.push(listener)
        return () => {
          H.listeners = H.listeners.filter((entry) => entry !== listener)
        }
      }),
    },
  },
}))

const appProbe = vi.hoisted(() => ({
  store: null as unknown as {
    activeCenterTab: string
    openTeammateTab: (teammateId: string, label: string) => void
  },
}))

vi.mock('@/stores/app', () => ({
  useAppStore: () => appProbe.store,
}))

import TeamSidebarSection from '../TeamSidebarSection.vue'

function teammate(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    teamId: 'team-default',
    name: `Agent ${id}`,
    title: '',
    instructions: '',
    provider: '',
    model: 'm',
    reasoningEffort: 'high',
    avatarSeed: `teammate:${id}`,
    avatarHue: null,
    avatarColor: null,
    avatarUrl: null,
    directoryBindings: [],
    skills: [],
    mcpServers: [],
    permissionProfile: 'default',
    status: 'idle',
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

function rowOf(wrapper: ReturnType<typeof mount>, id: string) {
  return wrapper.find(`[data-testid="teammate-row-${id}"]`)
}

beforeEach(() => {
  setActivePinia(createPinia())
  H.listeners = []
  H.teammates = []
  // reactive：点击改 activeCenterTab 后选中态要即时反映
  appProbe.store = reactive({
    activeCenterTab: '',
    openTeammateTab: vi.fn((teammateId: string) => {
      appProbe.store.activeCenterTab = `teammate-${teammateId}`
    }),
  })
  vi.clearAllMocks()
})

describe('TeamSidebarSection', () => {
  it('renders a row per non-archived teammate from the projection', async () => {
    H.teammates = [
      teammate('tm-1', { name: 'Scout', title: 'Research', status: 'working' }),
      teammate('tm-2', { name: 'Atlas', title: 'Team lead' }),
      teammate('tm-3', { name: 'Ghost', archivedAt: '2026-12-02T00:00:00.000Z' }),
    ]
    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    expect(rowOf(wrapper, 'tm-1').exists()).toBe(true)
    expect(rowOf(wrapper, 'tm-2').exists()).toBe(true)
    // 归档队友不进侧边栏名单
    expect(rowOf(wrapper, 'tm-3').exists()).toBe(false)

    const row = rowOf(wrapper, 'tm-1')
    expect(row.text()).toContain('Scout')
    expect(row.find('.role-badge').text()).toBe('Research')
    // 状态点按状态映射样式类
    expect(row.find('.status-dot.status-working').exists()).toBe(true)
  })

  it('selects the teammate on row click and marks the row active', async () => {
    H.teammates = [teammate('tm-1', { name: 'Scout' })]
    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    await rowOf(wrapper, 'tm-1').trigger('click')

    expect(appProbe.store.openTeammateTab).toHaveBeenCalledWith('tm-1', 'Scout')
    expect(rowOf(wrapper, 'tm-1').classes()).toContain('active')
  })

  it('updates the roster in place when a projection event arrives', async () => {
    H.teammates = [teammate('tm-1', { name: 'Scout' })]
    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    // 服务端 publish（例如新建队友后的投影广播）
    H.listeners.forEach((notify) =>
      notify({
        reason: 'changed',
        seq: 2,
        asOf: 1,
        teams: [],
        teammates: [teammate('tm-1', { name: 'Scout' }), teammate('tm-2', { name: 'Forge' })],
      }),
    )
    await flushPromises()

    expect(rowOf(wrapper, 'tm-2').text()).toContain('Forge')
  })
})
