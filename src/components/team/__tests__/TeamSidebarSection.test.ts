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
  layout: {
    revision: 0,
    groups: [] as Array<Record<string, unknown>>,
    memberAssignments: {} as Record<string, string>,
    memberOrder: [] as string[],
  },
  /** 归档预览（PA-07）：对话框打开时读到的未完成工单数。 */
  previewTickets: 0,
  previewAssignments: 0,
}))

vi.mock('vue-i18n', () => ({
  createI18n: vi.fn(() => ({ global: { t: (k: string) => k } })),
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
        value: { seq: 1, asOf: 0, teams: [], teammates: H.teammates, layout: H.layout },
      })),
      onProjection: vi.fn((listener: (event: Record<string, unknown>) => void) => {
        H.listeners.push(listener)
        return () => {
          H.listeners = H.listeners.filter((entry) => entry !== listener)
        }
      }),
      command: vi.fn(async (command: Record<string, unknown>) => {
        if (command.type === 'team.teammate.archivePreview') {
          return {
            ok: true as const,
            value: {
              teammateId: command.teammateId,
              openTickets: H.previewTickets,
              openAssignments: H.previewAssignments,
            },
          }
        }
        if (command.type === 'team.teammate.archive') {
          return { ok: true as const, value: H.teammates[0] }
        }
        return { ok: true as const, value: H.layout }
      }),
    },
  },
}))

const appProbe = vi.hoisted(() => ({
  store: null as unknown as {
    activeCenterTab: string
    openTeammateTab: (teammateId: string, label: string) => void
    openChannelTab: (channelId: string, label: string) => void
  },
}))

vi.mock('@/stores/app', () => ({
  useAppStore: () => appProbe.store,
}))

const teamDmProbe = vi.hoisted(() => ({
  store: {
    dmSessionByTeammate: vi.fn(() => null as { id: string } | null),
    dmSessionsOfTeammate: vi.fn((): Array<{ id: string }> => []),
    unreadCount: vi.fn(() => 0),
    isDmActive: vi.fn(() => false),
    markTeammateRead: vi.fn(),
  },
}))

vi.mock('@/stores/teamDm', () => ({
  useTeamDmStore: () => teamDmProbe.store,
}))

const turnProbe = vi.hoisted(() => ({
  store: {
    getIsLoading: vi.fn((_sessionId: string | null | undefined) => false),
    pendingPermissions: new Map<string, Map<string, Record<string, unknown>>>(),
    getExtensionDialogs: vi.fn((_sessionId?: string): unknown[] => []),
  },
}))

vi.mock('@/stores/turn', () => ({
  useTurnStore: () => turnProbe.store,
}))

const channelProbe = vi.hoisted(() => ({
  store: {
    channels: [] as Array<Record<string, unknown>>,
    loaded: true,
    ensureLoaded: vi.fn(async () => {}),
    refresh: vi.fn(async () => {}),
    channelById: vi.fn(() => undefined),
    markRead: vi.fn(async () => {}),
  },
}))

vi.mock('@/stores/channel', () => ({
  useChannelStore: () => channelProbe.store,
}))

import TeamSidebarSection from '../TeamSidebarSection.vue'
import { api } from '@/services/electronAPI'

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
  H.layout = {
    revision: 0,
    groups: [],
    memberAssignments: {},
    memberOrder: [],
  }
  H.previewTickets = 0
  H.previewAssignments = 0
  channelProbe.store.channels = []
  teamDmProbe.store.dmSessionsOfTeammate.mockReturnValue([])
  teamDmProbe.store.unreadCount.mockReturnValue(0)
  turnProbe.store.pendingPermissions = new Map()
  turnProbe.store.getExtensionDialogs.mockReturnValue([])
  localStorage.clear()
  // reactive：点击改 activeCenterTab 后选中态要即时反映
  appProbe.store = reactive({
    activeCenterTab: '',
    openTeammateTab: vi.fn((teammateId: string) => {
      appProbe.store.activeCenterTab = `teammate-${teammateId}`
    }),
    openChannelTab: vi.fn((channelId: string) => {
      appProbe.store.activeCenterTab = `channel-${channelId}`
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

  it('renders attention (权限审批) as waiting with the reason preview', async () => {
    H.teammates = [teammate('tm-1', { name: 'Scout' })]
    teamDmProbe.store.dmSessionsOfTeammate.mockReturnValue([{ id: 'dm-session-1' }])
    turnProbe.store.pendingPermissions = new Map([
      [
        'dm-session-1',
        new Map([
          [
            'tool-1',
            {
              sessionId: 'dm-session-1',
              requestId: 'req-1',
              toolName: 'Bash',
              toolUseId: 'tool-1',
              input: { command: 'rm -rf /tmp/demo' },
              description: 'Run command',
            },
          ],
        ]),
      ],
    ])

    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    const row = rowOf(wrapper, 'tm-1')
    expect(row.find('.status-dot.status-waiting').exists()).toBe(true)
    expect(row.text()).toContain('Run command')
  })

  it('renders AskUserQuestion attention with the question preview', async () => {
    H.teammates = [teammate('tm-1', { name: 'Scout' })]
    teamDmProbe.store.dmSessionsOfTeammate.mockReturnValue([{ id: 'dm-session-1' }])
    turnProbe.store.pendingPermissions = new Map([
      [
        'dm-session-1',
        new Map([
          [
            'tool-q',
            {
              sessionId: 'dm-session-1',
              requestId: 'req-q',
              toolName: 'AskUserQuestion',
              toolUseId: 'tool-q',
              input: { questions: [{ question: 'Which database should I use?' }] },
            },
          ],
        ]),
      ],
    ])

    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    const row = rowOf(wrapper, 'tm-1')
    expect(row.find('.status-dot.status-waiting').exists()).toBe(true)
    expect(row.text()).toContain('Which database should I use?')
  })

  it('renders pending extension dialogs as waiting with the dialog message', async () => {
    H.teammates = [teammate('tm-1', { name: 'Scout' })]
    teamDmProbe.store.dmSessionsOfTeammate.mockReturnValue([{ id: 'dm-session-1' }])
    turnProbe.store.getExtensionDialogs.mockReturnValue([
      {
        id: 'dlg-1',
        sessionId: 'dm-session-1',
        state: 'pending',
        title: 'Pick a target',
        message: 'Choose an option to continue',
      },
    ])

    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    const row = rowOf(wrapper, 'tm-1')
    expect(row.find('.status-dot.status-waiting').exists()).toBe(true)
    expect(row.text()).toContain('Choose an option to continue')
  })

  it('sorts teammates by projected state priority', async () => {
    H.teammates = [
      teammate('tm-idle', { name: 'Idle', status: 'idle' }),
      teammate('tm-working', { name: 'Working', status: 'working' }),
    ]
    H.layout = {
      revision: 0,
      groups: [],
      memberAssignments: {},
      memberOrder: ['tm-idle', 'tm-working'],
    }

    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    const rows = wrapper.findAll('[data-testid^="teammate-row-"]')
    expect(rows[0].attributes('data-testid')).toBe('teammate-row-tm-working')
    expect(rows[1].attributes('data-testid')).toBe('teammate-row-tm-idle')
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

describe('TeamSidebarSection groups', () => {
  function seedGroupedLayout(): void {
    H.teammates = [teammate('tm-1', { name: 'Scout' }), teammate('tm-2', { name: 'Forge' })]
    H.layout = {
      revision: 1,
      groups: [
        { id: 'grp-1', name: 'Launch', parentId: null },
        { id: 'grp-2', name: 'Rivals', parentId: 'grp-1' },
      ],
      memberAssignments: { 'tm-1': 'grp-1' },
      memberOrder: ['tm-1', 'tm-2'],
    }
  }

  function dataTransferOf(teammateId: string): { getData: (type: string) => string } {
    return {
      getData: (type: string) => (type === 'text/plain' ? `team-member:${teammateId}` : ''),
    }
  }

  it('renders nested groups with members inside and ungrouped teammates at the root', async () => {
    seedGroupedLayout()
    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    expect(wrapper.find('[data-testid="group-grp-1"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="group-grp-2"]').exists()).toBe(true)

    // tm-1 在分组里；tm-2 未分组留在根区
    expect(
      wrapper.find('#group-body-grp-1 [data-testid="teammate-row-tm-1"]').exists(),
    ).toBe(true)
    expect(rowOf(wrapper, 'tm-2').exists()).toBe(true)
    expect(
      wrapper.find('#group-body-grp-1 [data-testid="teammate-row-tm-2"]').exists(),
    ).toBe(false)

    // 分组头显示名字与成员数；空分组显示可拖入提示
    expect(wrapper.find('[data-testid="group-toggle-grp-1"]').text()).toContain('Launch')
    expect(wrapper.find('[data-testid="group-toggle-grp-1"]').text()).toContain('1')
    expect(wrapper.find('[data-testid="group-grp-2"] .group-empty').exists()).toBe(true)
  })

  it('collapses and expands a group on header click and persists the collapsed id', async () => {
    seedGroupedLayout()
    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    const toggle = wrapper.find('[data-testid="group-toggle-grp-1"]')
    expect(toggle.attributes('aria-expanded')).toBe('true')

    await toggle.trigger('click')

    expect(toggle.attributes('aria-expanded')).toBe('false')
    // v-show 折叠：组体不再显示
    expect(
      (wrapper.find('#group-body-grp-1').element as HTMLElement).style.display,
    ).toBe('none')
    // 折叠状态写进 localStorage（重启后恢复）
    expect(JSON.parse(localStorage.getItem('spacecode:team-sidebar-collapsed:v1') ?? '[]')).toEqual(['grp-1'])

    await toggle.trigger('click')

    expect(toggle.attributes('aria-expanded')).toBe('true')
    expect(
      (wrapper.find('#group-body-grp-1').element as HTMLElement).style.display,
    ).toBe('')
  })

  it('creates a root group through the inline editor', async () => {
    H.teammates = [teammate('tm-1', { name: 'Scout' })]
    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    await wrapper.find('[data-testid="create-group-btn"]').trigger('click')
    const editor = wrapper.find('[data-testid="group-create-input"]')
    expect(editor.exists()).toBe(true)

    await editor.setValue('Launch')
    await editor.trigger('keydown', { key: 'Enter' })
    await flushPromises()

    expect(vi.mocked(api.team.command)).toHaveBeenCalledWith({
      type: 'team.layout.createGroup',
      name: 'Launch',
      parentId: null,
    })
    // 成功后编辑器关闭
    expect(wrapper.find('[data-testid="group-create-input"]').exists()).toBe(false)
  })

  it('renames a group through the header menu', async () => {
    seedGroupedLayout()
    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    await wrapper.find('[data-testid="group-menu-grp-1"]').trigger('click')
    await wrapper.find('[data-testid="group-rename-menu-grp-1"]').trigger('click')

    const editor = wrapper.find('[data-testid="group-rename-input-grp-1"]')
    expect((editor.element as HTMLInputElement).value).toBe('Launch')

    await editor.setValue('Launch Pad')
    await editor.trigger('keydown', { key: 'Enter' })
    await flushPromises()

    expect(vi.mocked(api.team.command)).toHaveBeenCalledWith({
      type: 'team.layout.renameGroup',
      groupId: 'grp-1',
      name: 'Launch Pad',
    })
  })

  it('deletes a group through the header menu', async () => {
    seedGroupedLayout()
    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    await wrapper.find('[data-testid="group-menu-grp-1"]').trigger('click')
    await wrapper.find('[data-testid="group-delete-grp-1"]').trigger('click')
    await flushPromises()

    expect(vi.mocked(api.team.command)).toHaveBeenCalledWith({
      type: 'team.layout.deleteGroup',
      groupId: 'grp-1',
    })
  })

  it('cancels the group editor with Escape without sending a command', async () => {
    H.teammates = [teammate('tm-1', { name: 'Scout' })]
    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    await wrapper.find('[data-testid="create-group-btn"]').trigger('click')
    const editor = wrapper.find('[data-testid="group-create-input"]')
    await editor.setValue('Launch')
    await editor.trigger('keydown', { key: 'Escape' })

    expect(wrapper.find('[data-testid="group-create-input"]').exists()).toBe(false)
    expect(vi.mocked(api.team.command)).not.toHaveBeenCalled()
  })

  it('drops a teammate onto a group body to move it into that group', async () => {
    seedGroupedLayout()
    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    await wrapper.find('#group-body-grp-2').trigger('drop', {
      dataTransfer: dataTransferOf('tm-2'),
    })
    await flushPromises()

    expect(vi.mocked(api.team.command)).toHaveBeenCalledWith({
      type: 'team.layout.moveMember',
      memberId: 'tm-2',
      groupId: 'grp-2',
      beforeMemberId: null,
    })
  })

  it('drops a teammate onto a member row to insert it before that row', async () => {
    seedGroupedLayout()
    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    await rowOf(wrapper, 'tm-1').trigger('drop', {
      dataTransfer: dataTransferOf('tm-2'),
    })
    await flushPromises()

    expect(vi.mocked(api.team.command)).toHaveBeenCalledWith({
      type: 'team.layout.moveMember',
      memberId: 'tm-2',
      groupId: 'grp-1',
      beforeMemberId: 'tm-1',
    })
  })

  it('moves a teammate via the row menu (non-drag path)', async () => {
    seedGroupedLayout()
    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    await wrapper.find('[data-testid="teammate-move-btn-tm-2"]').trigger('click')
    const item = document.querySelector('[data-testid="move-to-grp-1"]')
    expect(item).not.toBeNull()
    item!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()

    expect(vi.mocked(api.team.command)).toHaveBeenCalledWith({
      type: 'team.layout.moveMember',
      memberId: 'tm-2',
      groupId: 'grp-1',
      beforeMemberId: null,
    })
  })

  it('shows the ungrouped entry and an empty hint when no groups exist', async () => {
    // 没有任何分组时菜单不能是空面板（曾表现为一条窄白条）
    H.teammates = [teammate('tm-1', { name: 'Scout' })]
    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    await wrapper.find('[data-testid="teammate-move-btn-tm-1"]').trigger('click')

    expect(document.querySelector('[data-testid="move-to-ungrouped"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="move-to-empty-hint"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="move-to-grp-1"]')).toBeNull()
  })

  it('disables creating a subgroup when the nesting depth limit is reached', async () => {
    H.teammates = [teammate('tm-1', { name: 'Scout' })]
    H.layout = {
      revision: 1,
      groups: [
        { id: 'grp-1', name: 'Level 1', parentId: null },
        { id: 'grp-2', name: 'Level 2', parentId: 'grp-1' },
        { id: 'grp-3', name: 'Level 3', parentId: 'grp-2' },
      ],
      memberAssignments: { 'tm-1': 'grp-3' },
      memberOrder: ['tm-1'],
    }
    const wrapper = mount(TeamSidebarSection)
    await flushPromises()

    expect(wrapper.find('[data-testid="group-add-grp-2"]').attributes('disabled')).toBeUndefined()
    expect(wrapper.find('[data-testid="group-add-grp-3"]').attributes('disabled')).toBeDefined()
  })
})

describe('TeamSidebarSection teammate archive', () => {
  it('opens the archive dialog from the row menu with the affected work counts', async () => {
    H.teammates = [teammate('tm-1', { name: 'Scout' }), teammate('tm-2', { name: 'Atlas' })]
    H.previewTickets = 1
    H.previewAssignments = 2
    const wrapper = mount(TeamSidebarSection, { attachTo: document.body })
    await flushPromises()

    await wrapper.find('[data-testid="teammate-move-btn-tm-1"]').trigger('click')
    const archiveItem = document.querySelector('[data-testid="archive-teammate"]')
    expect(archiveItem).not.toBeNull()
    archiveItem!.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()

    // 对话框 Teleport 到 body：列出受影响工单数量（确认→交接命令由对话框测试覆盖）
    const dialog = document.querySelector('[data-testid="teammate-archive-dialog"]')
    expect(dialog).not.toBeNull()
    expect(
      dialog!.querySelector('[data-testid="archive-affects"]')?.textContent,
    ).toContain('team.archiveAffects')
    wrapper.unmount()
  })
})
