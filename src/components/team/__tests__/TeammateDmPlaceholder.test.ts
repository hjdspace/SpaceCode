/**
 * 队友 DM 就绪空态卡（PA-05 #134 落壳，PA-08 #137 升格为空态）：
 * 消息流为空时展示队友身份（头像 / 名字 / title / 模型）与就绪文案。
 *
 * 只钉关键行为：按 id 从投影找到队友并展示其身份；找不到队友（未加载或
 * 已删除）时退化为通用占位，不抛错。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const H = vi.hoisted(() => ({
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
      onProjection: vi.fn(() => () => {}),
    },
  },
}))

import TeammateDmPlaceholder from '../TeammateDmPlaceholder.vue'

function teammate(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    teamId: 'team-default',
    name: `Agent ${id}`,
    title: '',
    instructions: '',
    provider: '',
    model: 'claude-sonnet-4-20250514',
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

beforeEach(() => {
  setActivePinia(createPinia())
  H.teammates = []
  vi.clearAllMocks()
})

describe('TeammateDmPlaceholder', () => {
  it('shows the teammate identity and the coming-soon copy', async () => {
    H.teammates = [teammate('tm-1', { name: 'Scout', title: 'Research' })]
    const wrapper = mount(TeammateDmPlaceholder, { props: { teammateId: 'tm-1' } })
    await flushPromises()

    expect(wrapper.text()).toContain('Scout')
    expect(wrapper.text()).toContain('Research')
    expect(wrapper.text()).toContain('claude-sonnet-4-20250514')
    expect(wrapper.text()).toContain('team.dmPlaceholderTitle')
    expect(wrapper.text()).toContain('team.dmPlaceholderDesc:Scout')
  })

  it('falls back to generic copy when the teammate is unknown', async () => {
    const wrapper = mount(TeammateDmPlaceholder, { props: { teammateId: 'tm-missing' } })
    await flushPromises()

    expect(wrapper.text()).toContain('team.dmPlaceholderTitle')
    expect(wrapper.text()).not.toContain('team.dmPlaceholderDesc:Scout')
  })
})
