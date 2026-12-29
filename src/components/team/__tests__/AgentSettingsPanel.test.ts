/**
 * 助手设置面板（AgentSettingsPanel）测试。
 *
 * 只钉关键交互：补全的四个设置项（权限档位 / 工作目录 / 技能 / MCP）
 * 能从队友投影渲染出来，编辑后以正确的 patch 走 updateTeammate。
 * 技能 / MCP 走选择器弹窗（值域来自主进程清单，用户不手输）。
 * 持久化语义由 electron/team 服务测试覆盖，这里不重复造后端。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DOMWrapper, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import type { TeammateSummary } from '@/shared/channels/team'

/** skills:getSkills / skills:getBundledSkills 的响应最小形状 */
type SkillListPayload = { skills?: Array<{ name: string; description?: string; source?: string }> } | null

const H = vi.hoisted(() => ({
  teammate: null as TeammateSummary | null,
  updateTeammate: vi.fn(async () => null),
  automationEnabled: false,
  setAutomation: vi.fn(async (_teammateId: string, enabled: boolean) => {
    H.automationEnabled = enabled
    return null
  }),
  selectFolder: vi.fn(async () => ({ canceled: true, filePaths: [] as string[] })),
  selectAvatarImage: vi.fn(async (): Promise<{ canceled: boolean; dataUrl: string | null }> => ({
    canceled: true,
    dataUrl: null,
  })),
  getSkills: vi.fn(async (_cwd?: string): Promise<SkillListPayload> => null),
  getBundledSkills: vi.fn(async (): Promise<SkillListPayload> => null),
  fetchServers: vi.fn(async () => undefined),
  fetchClaudeState: vi.fn(async (_projectRoot?: string) => undefined),
  claudeState: null as { servers?: Array<{ name: string; enabled: boolean; config: { command?: string; url?: string } }> } | null,
  serverList: [] as Array<{
    name: string
    command: string
    enabled: boolean
    _source?: string
  }>,
  teamCommand: vi.fn(async (_command: unknown): Promise<unknown> => ({ ok: true, value: null })),
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${Object.values(params).join(',')}` : key,
  }),
}))

vi.mock('@/stores/app', () => ({
  useAppStore: () => ({ closeInfoTab: vi.fn(), projectRoot: '' }),
}))

vi.mock('@/stores/team', () => ({
  useTeamStore: () => ({
    teammateById: (id: string) => (H.teammate && H.teammate.id === id ? H.teammate : undefined),
    updateTeammate: H.updateTeammate,
    automationOf: (id: string) =>
      H.automationEnabled && H.teammate?.id === id ? { enabled: true, runsPerHour: 30 } : null,
    setAutomation: H.setAutomation,
  }),
}))

vi.mock('@/stores/settings', () => ({
  useSettingsStore: () => ({
    anthropicConfig: { sonnetModel: 'claude-sonnet-4-5', haikuModel: null, opusModel: null },
    openaiConfig: null,
    geminiConfig: null,
  }),
}))

vi.mock('@/stores/mcp', () => ({
  useMcpStore: () => ({
    fetchServers: H.fetchServers,
    fetchClaudeState: H.fetchClaudeState,
    claudeState: H.claudeState,
    serverList: H.serverList,
  }),
}))

vi.mock('@/lib/builtinMcp', () => ({
  // 与真实语义一致：按 _source 判定内置预设
  isBuiltinServer: (server: { _source?: string } | undefined | null) =>
    !!server && server._source === 'builtin',
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    selectFolder: H.selectFolder,
    selectAvatarImage: H.selectAvatarImage,
    skills: { getSkills: H.getSkills, getBundledSkills: H.getBundledSkills },
    team: { command: H.teamCommand },
  },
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
    avatarAnimal: null,
    directoryBindings: ['/repo/docs'],
    // legacy-gone：已选但当前清单里没有的历史值，必须原样保留
    skills: ['officecli', 'legacy-gone'],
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

/** 弹窗 Teleport 到 body：统一从 document 查（与 TeamSelectField 测试同法）。 */
function dom(testId: string): DOMWrapper<HTMLElement> {
  const el = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
  if (!el) throw new Error(`[data-testid="${testId}"] not found`)
  return new DOMWrapper(el)
}

beforeEach(() => {
  setActivePinia(createPinia())
  document.body.innerHTML = ''
  H.teammate = fixtureTeammate()
  H.updateTeammate.mockClear()
  H.automationEnabled = false
  H.setAutomation.mockClear()
  H.selectFolder.mockClear()
  H.selectFolder.mockResolvedValue({ canceled: true, filePaths: [] })
  H.selectAvatarImage.mockClear()
  H.selectAvatarImage.mockResolvedValue({ canceled: true, dataUrl: null })
  H.getSkills.mockReset()
  H.getSkills.mockResolvedValue(null)
  H.getBundledSkills.mockReset()
  H.getBundledSkills.mockResolvedValue(null)
  H.fetchServers.mockClear()
  H.serverList = []
  H.teamCommand.mockReset()
  H.teamCommand.mockResolvedValue({
    ok: true,
    value: { essential: [], searchable: [], usage: {
      essentialCount: 0,
      essentialBytes: 0,
      budgetBytes: 8192,
      overflow: false,
      searchableCount: 0,
    } },
  })
})

describe('AgentSettingsPanel', () => {
  it('渲染补全的四个设置项', () => {
    const wrapper = mountPanel()
    expect(wrapper.find('[data-testid="agent-permission"]').text()).toContain(
      'permission.modeSelector.default',
    )
    expect(wrapper.find('[data-testid="agent-skills"]').text()).toContain('team.assignedCount:2')
    expect(wrapper.find('[data-testid="agent-mcp"]').text()).toContain('team.assignedCount:1')
    expect(wrapper.find('[data-testid="agent-directories"]').text()).toContain('/repo/docs')
    expect(wrapper.find('[data-testid="agent-memory"]').text()).toContain('team.memory')
  })

  it('切换权限档位发出 permissionProfile patch', async () => {
    const wrapper = mountPanel()
    // TeamSelectField 的弹层 teleport 到 body，先点开下拉再取选项
    await wrapper.find('[data-testid="agent-permission"]').trigger('click')
    const option = document.querySelector<HTMLElement>(
      '[data-testid="agent-permission-option-acceptEdits"]',
    )
    expect(option).not.toBeNull()
    await new DOMWrapper(option).trigger('click')
    expect(H.updateTeammate).toHaveBeenCalledWith('tm-1', { permissionProfile: 'acceptEdits' })
  })

  it('技能选择器：按来源分组勾选，确认后以全量数组保存且保留历史值', async () => {
    H.getSkills.mockResolvedValue({
      skills: [
        { name: 'officecli', description: 'office tools', source: 'project' },
        { name: 'dataviz', description: 'charts', source: 'global' },
      ],
    })
    H.getBundledSkills.mockResolvedValue({
      skills: [{ name: 'web-search', description: 'search', source: 'builtin' }],
    })
    const wrapper = mountPanel()
    await wrapper.find('[data-testid="agent-skills"]').trigger('click')
    await vi.waitFor(() => {
      expect(H.getSkills).toHaveBeenCalledWith('/repo/docs')
      expect(dom('agent-skills-picker-item-dataviz')).toBeTruthy()
    })
    // 分组标签按来源给出，可选项含内置技能
    expect(document.body.textContent).toContain('team.skillSource.project')
    expect(document.body.textContent).toContain('team.skillSource.global')
    expect(document.body.textContent).toContain('team.skillSource.builtin')
    expect((dom('agent-skills-picker-check-officecli').element as HTMLInputElement).checked).toBe(true)
    expect((dom('agent-skills-picker-check-dataviz').element as HTMLInputElement).checked).toBe(false)

    await dom('agent-skills-picker-check-dataviz').trigger('change')
    await dom('agent-skills-picker-confirm').trigger('click')
    // legacy-gone 不在可选项里：确认后原样保留，不能被静默丢掉
    expect(H.updateTeammate).toHaveBeenCalledWith('tm-1', {
      skills: ['officecli', 'legacy-gone', 'dataviz'],
    })
    // 确认后弹窗关闭
    expect(document.querySelector('[data-testid="agent-skills-picker"]')).toBeNull()
  })

  it('技能行打开选择器，取消勾选后以全量数组保存', async () => {
    H.getSkills.mockResolvedValue({
      skills: [{ name: 'officecli', description: 'office tools', source: 'project' }],
    })
    const wrapper = mountPanel()
    await wrapper.find('[data-testid="agent-skills"]').trigger('click')
    await vi.waitFor(() => {
      expect(dom('agent-skills-picker-item-officecli')).toBeTruthy()
    })
    await dom('agent-skills-picker-check-officecli').trigger('change')
    await dom('agent-skills-picker-confirm').trigger('click')
    expect(H.updateTeammate).toHaveBeenCalledWith('tm-1', {
      skills: ['legacy-gone'],
    })
  })

  it('MCP 选择器：内置/用户自建分组，未启用仍可选，确认后全量保存', async () => {
    H.serverList = [
      { name: 'github', command: 'npx', enabled: true, _source: 'settings.json' },
      { name: 'browser-use', command: 'python', enabled: false, _source: 'builtin' },
    ]
    const wrapper = mountPanel()
    await wrapper.find('[data-testid="agent-mcp"]').trigger('click')
    await vi.waitFor(() => {
      expect(dom('agent-mcp-picker-item-browser-use')).toBeTruthy()
    })
    expect(document.body.textContent).toContain('team.mcpSource.builtin')
    expect(document.body.textContent).toContain('team.mcpSource.user')
    // 未启用的带状态标，但不禁止勾选（启用开关在 MCP 设置页）
    expect(dom('agent-mcp-picker-item-browser-use').text()).toContain('team.mcpDisabled')

    await dom('agent-mcp-picker-check-browser-use').trigger('change')
    await dom('agent-mcp-picker-confirm').trigger('click')
    expect(H.updateTeammate).toHaveBeenCalledWith('tm-1', {
      mcpServers: ['github', 'browser-use'],
    })
  })

  it('添加与移除工作目录发出 directoryBindings patch', async () => {
    H.selectFolder.mockResolvedValue({ canceled: false, filePaths: ['/repo/assets'] })
    const wrapper = mountPanel()
    await wrapper.find('[data-testid="agent-directories"]').trigger('click')

    const addBtn = document.querySelector<HTMLElement>('.list-add')
    expect(addBtn).not.toBeNull()
    await new DOMWrapper(addBtn!).trigger('click')
    await vi.waitFor(() => {
      expect(H.updateTeammate).toHaveBeenCalledWith('tm-1', {
        directoryBindings: ['/repo/docs', '/repo/assets'],
      })
    })

    H.updateTeammate.mockClear()
    const removeBtn = document.querySelector<HTMLElement>('.list-remove')
    expect(removeBtn).not.toBeNull()
    await new DOMWrapper(removeBtn!).trigger('click')
    expect(H.updateTeammate).toHaveBeenCalledWith('tm-1', {
      directoryBindings: ['/repo/assets'],
    })
  })

  it('头像编辑只保留图片上传与动物选择，不再暴露种子/URL/色板', async () => {
    const wrapper = mountPanel()
    await wrapper.find('.avatar-edit').trigger('click')

    expect(wrapper.find('[data-testid="agent-avatar-upload"]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('team.avatarSeed')
    expect(wrapper.text()).not.toContain('team.avatarUrl')
    expect(wrapper.findAll('.swatch')).toHaveLength(0)
    // 两个文本输入框已下线：头像区只剩动物下拉
    expect(wrapper.find('.avatar-editor input[type="text"]').exists()).toBe(false)
  })

  it('上传头像：把主进程压好的 data URL 写进 avatarUrl', async () => {
    const dataUrl = 'data:image/jpeg;base64,abc'
    H.selectAvatarImage.mockResolvedValue({ canceled: false, dataUrl })
    const wrapper = mountPanel()
    await wrapper.find('.avatar-edit').trigger('click')
    await wrapper.find('[data-testid="agent-avatar-upload"]').trigger('click')

    await vi.waitFor(() => {
      expect(H.updateTeammate).toHaveBeenCalledWith('tm-1', { avatarUrl: dataUrl })
    })
  })

  it('上传返回空 dataUrl 时报错且不落库；取消不改动', async () => {
    H.selectAvatarImage.mockResolvedValue({ canceled: false, dataUrl: null })
    const wrapper = mountPanel()
    await wrapper.find('.avatar-edit').trigger('click')
    await wrapper.find('[data-testid="agent-avatar-upload"]').trigger('click')
    await vi.waitFor(() => {
      expect(wrapper.text()).toContain('team.errors.invalidAvatarImage')
    })
    expect(H.updateTeammate).not.toHaveBeenCalled()

    H.selectAvatarImage.mockResolvedValue({ canceled: true, dataUrl: null })
    await wrapper.find('[data-testid="agent-avatar-upload"]').trigger('click')
    expect(H.updateTeammate).not.toHaveBeenCalled()
  })

  it('已有自定义图片时可移除，落库为 null', async () => {
    H.teammate = { ...fixtureTeammate(), avatarUrl: 'data:image/jpeg;base64,abc' }
    const wrapper = mountPanel()
    await wrapper.find('.avatar-edit').trigger('click')
    await wrapper.find('[data-testid="agent-avatar-remove"]').trigger('click')

    expect(H.updateTeammate).toHaveBeenCalledWith('tm-1', { avatarUrl: null })
  })

  it('本地脚本：渲染说明并在切换时走 setAutomation', async () => {
    const wrapper = mountPanel()
    expect(wrapper.text()).toContain('team.automation.label')
    expect(wrapper.text()).toContain('team.automation.hint')

    const toggle = wrapper.find<HTMLInputElement>('[data-testid="agent-automation-toggle"]')
    expect(toggle.element.checked).toBe(false)

    await toggle.trigger('change')
    expect(H.setAutomation).toHaveBeenCalledWith('tm-1', true)
  })

  it('记忆行打开记忆弹窗：essential/searchable 分组与预算用量', async () => {
    H.teamCommand.mockResolvedValue({
      ok: true,
      value: {
        essential: [{
          id: 'mem-1', teamId: 'team-default', teammateId: 'tm-1',
          text: 'deploy goes through staging', origin: 'manual', sourceTurnId: null,
          inclusion: 'essential', userControlled: false, revision: 1, selectionRevision: 1,
          createdAt: '2026-12-13T09:00:00.000Z', updatedAt: '2026-12-13T09:00:00.000Z',
        }],
        searchable: [{
          id: 'mem-2', teamId: 'team-default', teammateId: 'tm-1',
          text: 'changelog before release', origin: 'automatic', sourceTurnId: null,
          inclusion: 'searchable', userControlled: false, revision: 1, selectionRevision: 1,
          createdAt: '2026-12-13T09:00:00.000Z', updatedAt: '2026-12-13T09:00:00.000Z',
        }],
        usage: {
          essentialCount: 1,
          essentialBytes: 120,
          budgetBytes: 8192,
          overflow: false,
          searchableCount: 1,
        },
      },
    })
    const wrapper = mountPanel()
    await wrapper.find('[data-testid="agent-memory"]').trigger('click')
    await vi.waitFor(() => {
      expect(dom('agent-memory-dialog')).toBeTruthy()
      expect(dom('agent-memory-dialog').text()).toContain('deploy goes through staging')
      expect(dom('agent-memory-dialog').text()).toContain('changelog before release')
    })
    expect(H.teamCommand).toHaveBeenCalledWith({ type: 'team.memory.list', teammateId: 'tm-1' })
  })
})
