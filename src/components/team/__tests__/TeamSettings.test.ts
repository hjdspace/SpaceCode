/**
 * 最小 Team 设置界面（PA-04 #133）。
 *
 * 只钉关键交互：空白创建会发出 create 命令，选中已有队友再保存会发出 update 命令。
 * 真实持久化语义由 electron/team 的服务测试覆盖，这里不重复造后端。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const H = vi.hoisted(() => ({
  teammates: [] as Array<Record<string, unknown>>,
  locale: 'en-US',
}))

interface DraftLike {
  avatarSeed?: string
  avatarHue?: number | null
  avatarColor?: string | null
  [key: string]: unknown
}

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${Object.values(params).join(',')}` : key,
    locale: { value: H.locale },
  }),
}))

vi.mock('@/stores/settings', () => ({
  useSettingsStore: () => ({
    provider: 'anthropic',
    effortLevel: 'high',
    getSonnetModel: () => 'claude-sonnet-4-20250514',
  }),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    team: {
      state: vi.fn(async () => ({
        ok: true,
        value: { seq: 0, asOf: 0, teams: [], teammates: H.teammates },
      })),
      onProjection: vi.fn(() => () => {}),
      command: vi.fn(async (command: Record<string, unknown>) => {
        const at = '2026-12-02T00:00:00.000Z'
        if (command.type === 'team.teammate.create') {
          const draft = command.teammate as DraftLike
          const teammate = {
            id: 'tm-1',
            teamId: 'team-default',
            status: 'idle',
            archivedAt: null,
            createdAt: at,
            updatedAt: at,
            reasoningEffort: 'high',
            avatarUrl: null,
            instructions: '',
            skills: [],
            mcpServers: [],
            directoryBindings: [],
            permissionProfile: 'default',
            ...draft,
            avatarSeed: draft.avatarSeed || 'teammate:tm-1',
            avatarHue: draft.avatarHue ?? null,
            avatarColor: draft.avatarColor ?? null,
          }
          H.teammates = [teammate]
          return { ok: true, value: teammate }
        }
        if (command.type === 'team.teammate.update') {
          const patch = Object.fromEntries(
            Object.entries(command.patch as Record<string, unknown>).filter(([, value]) => value !== undefined),
          )
          const updated = { ...H.teammates[0], ...patch }
          H.teammates = [updated]
          return { ok: true, value: updated }
        }
        return { ok: false, error: { code: 'unavailable', known: true, i18nKey: '', params: {}, category: 'unavailable' } }
      }),
    },
    agents: {
      scanLibrary: vi.fn(async () => ({ agents: [] })),
      getInstalled: vi.fn(async () => ({ agents: [] })),
    },
    selectFolder: vi.fn(async () => ({ canceled: true, filePaths: [] })),
  },
}))

import { api } from '@/services/electronAPI'
import TeamSettings from '../TeamSettings.vue'

beforeEach(() => {
  setActivePinia(createPinia())
  H.teammates = []
  H.locale = 'en-US'
  vi.clearAllMocks()
})

describe('TeamSettings', () => {
  it('creates a blank teammate and then updates the selected one', async () => {
    const wrapper = mount(TeamSettings)
    await flushPromises()

    await wrapper.find('[data-testid="teammate-name"]').setValue('Scout')
    // 模型选择：点开下拉再点选项（PopoverPanel 渲染在 body 下）
    await wrapper.find('[data-testid="teammate-model"]').trigger('click')
    const modelOption = document.querySelector(
      '[data-testid="teammate-model-option-claude-sonnet-4-20250514"]',
    )
    expect(modelOption).not.toBeNull()
    modelOption!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    await wrapper.find('[data-testid="teammate-save"]').trigger('click')
    await flushPromises()

    expect(api.team.command).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'team.teammate.create',
        teammate: expect.objectContaining({
          name: 'Scout',
          model: 'claude-sonnet-4-20250514',
        }),
      }),
    )
    expect(wrapper.find('[data-testid="teammate-item-tm-1"]').exists()).toBe(true)

    await wrapper.find('[data-testid="teammate-name"]').setValue('Scout Prime')
    await wrapper.find('[data-testid="teammate-save"]').trigger('click')
    await flushPromises()

    expect(api.team.command).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'team.teammate.update',
        teammateId: 'tm-1',
        patch: expect.objectContaining({ name: 'Scout Prime' }),
      }),
    )
  })

  it('shows Chinese template names and category labels in zh locale', async () => {
    H.locale = 'zh-CN'
    vi.mocked(api.agents.scanLibrary).mockResolvedValueOnce({
      agents: [
        {
          name: 'a11y-architect',
          nameZh: '无障碍架构师',
          description: 'Accessibility Architect specializing in WCAG 2.2 compliance.',
          descriptionZh: '专精 WCAG 2.2 合规的无障碍架构专家。',
          content: '',
          sourceDir: '',
          agentPath: '',
          isInstalled: false,
          category: 'architect',
        },
      ],
    })

    const wrapper = mount(TeamSettings)
    await flushPromises()

    const importButton = wrapper.findAll('button').find(btn => btn.text().includes('team.importTemplate'))
    expect(importButton).toBeDefined()
    await importButton!.trigger('click')
    await flushPromises()

    await wrapper.find('[data-testid="template-picker"]').trigger('click')
    await flushPromises()

    const option = document.querySelector(
      '[data-testid="template-picker-option-chat-agent:a11y-architect"]',
    )
    expect(option).not.toBeNull()
    expect(option!.querySelector('.option-label')?.textContent).toContain('无障碍架构师')
    expect(option!.querySelector('.option-desc')?.textContent).toContain('专精 WCAG 2.2')
    expect(option!.querySelector('.option-tag')?.textContent).toBe('team.templateCategory.architect')
  })
})
