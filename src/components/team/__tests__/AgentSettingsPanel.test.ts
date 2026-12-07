/**
 * 助手设置面板（AgentSettingsPanel）测试。
 *
 * 只钉关键交互：补全的四个设置项（权限档位 / 工作目录 / 技能 / MCP）
 * 能从队友投影渲染出来，编辑后以正确的 patch 走 updateTeammate。
 * 持久化语义由 electron/team 服务测试覆盖，这里不重复造后端。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DOMWrapper, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { TeammateSummary } from '@/shared/channels/team'

const H = vi.hoisted(() => ({
  teammate: null as TeammateSummary | null,
  updateTeammate: vi.fn(async () => null),
  selectFolder: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${Object.values(params).join(',')}` : key,
  }),
}))

vi.mock('@/stores/app', () => ({
  useAppStore: () => ({ closeInfoTab: vi.fn() }),
}))

vi.mock('@/stores/team', () => ({
  useTeamStore: () => ({
    teammateById: (id: string) => (H.teammate && H.teammate.id === id ? H.teammate : undefined),
    updateTeammate: H.updateTeammate,
  }),
}))

vi.mock('@/stores/settings', () => ({
  useSettingsStore: () => ({
    anthropicConfig: { sonnetModel: 'claude-sonnet-4-5', haikuModel: null, opusModel: null },
    openaiConfig: null,
    geminiConfig: null,
  }),
}))

vi.mock('@/services/electronAPI', () => ({
  api: { selectFolder: H.selectFolder },
}))

import AgentSettingsPanel from '../AgentSettingsPanel.vue'

function fixtureTeammate(): TeammateSummary {
  return {
    id: 'tm-1',
    teamId: 'team-default',
    name: 'Scout',
    title: 'Signals',
    instructions: 'watch the market',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    reasoningEffort: 'high',
    avatarSeed: 'seed',
    avatarHue: null,
    avatarColor: null,
    avatarUrl: null,
    avatarShape: null,
    avatarFace: null,
    directoryBindings: ['/repo/docs'],
    skills: ['officecli'],
    mcpServers: ['github'],
    permissionProfile: 'default',
    status: 'idle',
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  }
}

function mountPanel(): ReturnType<typeof mount> {
  return mount(AgentSettingsPanel, { props: { teammateId: 'tm-1' } })
}

beforeEach(() => {
  setActivePinia(createPinia())
  H.teammate = fixtureTeammate()
  H.updateTeammate.mockClear()
  H.selectFolder.mockClear()
  H.selectFolder.mockResolvedValue({ canceled: true, filePaths: [] })
})

describe('AgentSettingsPanel', () => {
  it('渲染补全的四个设置项', () => {
    const wrapper = mountPanel()
    expect(wrapper.find('[data-testid="agent-permission"]').text()).toContain(
      'permission.modeSelector.default',
    )
    expect(wrapper.find('[data-testid="agent-skills"]').text()).toContain('officecli')
    expect(wrapper.find('[data-testid="agent-mcp"]').text()).toContain('github')
    expect(wrapper.find('.list-text').text()).toBe('/repo/docs')
  })

  it('切换权限档位发出 permissionProfile patch', async () => {
    const wrapper = mountPanel()
    await wrapper.find('[data-testid="agent-permission"]').trigger('click')
    // TeamSelectField 的弹层 teleport 到 body，不在 wrapper DOM 内
    const option = document.querySelector<HTMLElement>(
      '[data-testid="agent-permission-option-acceptEdits"]',
    )
    expect(option).not.toBeNull()
    await new DOMWrapper(option).trigger('click')
    expect(H.updateTeammate).toHaveBeenCalledWith('tm-1', { permissionProfile: 'acceptEdits' })
  })

  it('技能 chip 回车添加、点 X 移除', async () => {
    const wrapper = mountPanel()
    const input = wrapper.find('[data-testid="agent-skills-input"]')
    await input.setValue('browser-use')
    await input.trigger('keydown', { key: 'Enter' })
    expect(H.updateTeammate).toHaveBeenCalledWith('tm-1', {
      skills: ['officecli', 'browser-use'],
    })

    H.updateTeammate.mockClear()
    const remove = wrapper.find('[data-testid="agent-skills"] .chip-remove')
    await remove.trigger('click')
    expect(H.updateTeammate).toHaveBeenCalledWith('tm-1', { skills: ['browser-use'] })
  })

  it('MCP chip 失焦提交、空值与重复项被忽略', async () => {
    const wrapper = mountPanel()
    const input = wrapper.find('[data-testid="agent-mcp-input"]')
    await input.setValue('  ')
    await input.trigger('blur')
    await input.setValue('github')
    await input.trigger('blur')
    expect(H.updateTeammate).not.toHaveBeenCalled()
  })

  it('添加与移除工作目录发出 directoryBindings patch', async () => {
    H.selectFolder.mockResolvedValue({ canceled: false, filePaths: ['/repo/assets'] })
    const wrapper = mountPanel()
    await wrapper.find('.list-add').trigger('click')
    expect(H.updateTeammate).toHaveBeenCalledWith('tm-1', {
      directoryBindings: ['/repo/docs', '/repo/assets'],
    })

    H.updateTeammate.mockClear()
    await wrapper.find('.list-remove').trigger('click')
    expect(H.updateTeammate).toHaveBeenCalledWith('tm-1', {
      directoryBindings: ['/repo/assets'],
    })
  })
})
