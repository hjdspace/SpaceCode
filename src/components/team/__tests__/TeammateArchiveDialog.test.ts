/**
 * 队友归档确认对话框（PA-07 #136）的关键交互：
 *
 * 1. 打开即拉取归档预览，列出受影响的未完成工单/执行数量。
 * 2. 交接目标下拉：Router 在首位，其余为未归档队友（不含自己）；缺省 Router。
 * 3. 确认发送 team.teammate.archive（带选中的交接目标）并广播 archived；失败就地展示稳定错误。
 * 4. 名下无未完成工单时显示「无工单」提示、不渲染交接下拉，仍可确认归档。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { TeammateSummary } from '@/shared/channels/team'

const H = vi.hoisted(() => ({
  preview: { teammateId: '', openTickets: 0, openAssignments: 0 },
  previewError: null as { code: string; category: string; i18nKey: string; params: Record<string, string>; known: boolean } | null,
  archiveError: null as { code: string; category: string; i18nKey: string; params: Record<string, string>; known: boolean } | null,
  teammates: [] as TeammateSummary[],
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params && Object.keys(params).length > 0
        ? `${key}:${Object.values(params).join(',')}`
        : key,
    locale: { value: 'en-US' },
  }),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    team: {
      command: vi.fn(async (command: Record<string, unknown>) => {
        if (command.type === 'team.teammate.archivePreview') {
          if (H.previewError) return { ok: false as const, error: H.previewError }
          return { ok: true as const, value: H.preview }
        }
        if (command.type === 'team.teammate.archive') {
          if (H.archiveError) return { ok: false as const, error: H.archiveError }
          return { ok: true as const, value: H.teammates[0] }
        }
        return { ok: false as const, error: { code: 'unknownCommand', known: false } }
      }),
    },
  },
}))

vi.mock('@/stores/team', () => ({
  useTeamStore: () => ({
    teammates: H.teammates,
  }),
}))

import TeammateArchiveDialog from '../TeammateArchiveDialog.vue'
import { api } from '@/services/electronAPI'

function teammate(id: string, overrides: Partial<TeammateSummary> = {}): TeammateSummary {
  return {
    id,
    teamId: 'team-default',
    name: `Agent ${id}`,
    title: '',
    instructions: '',
    provider: 'anthropic',
    model: 'm',
    reasoningEffort: 'high',
    avatarSeed: `teammate:${id}`,
    avatarHue: null,
    avatarColor: null,
    avatarUrl: null,
    avatarShape: null,
    avatarFace: null,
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

function mountDialog(target: TeammateSummary) {
  return mount(TeammateArchiveDialog, { props: { teammate: target }, attachTo: document.body })
}

/** 对话框主体 Teleport 到 body；断言一律查 document。 */
function dialogBody(): HTMLElement | null {
  return document.querySelector('[data-testid="teammate-archive-dialog"]')
}

beforeEach(() => {
  document.body.innerHTML = ''
  H.preview = { teammateId: '', openTickets: 0, openAssignments: 0 }
  H.previewError = null
  H.archiveError = null
  H.teammates = []
  vi.clearAllMocks()
})

describe('TeammateArchiveDialog', () => {
  it('fetches the preview on open and lists the affected open work', async () => {
    H.teammates = [teammate('tm-1')]
    H.preview = { teammateId: 'tm-1', openTickets: 2, openAssignments: 3 }
    mountDialog(teammate('tm-1'))
    await flushPromises()

    expect(api.team.command).toHaveBeenCalledWith({
      type: 'team.teammate.archivePreview',
      teammateId: 'tm-1',
    })
    expect(dialogBody()?.querySelector('[data-testid="archive-affects"]')?.textContent)
      .toBe('team.archiveAffects:3,2')
  })

  it('offers Router first plus other active teammates, excluding self and archived ones', async () => {
    H.teammates = [
      teammate('tm-1'),
      teammate('tm-2', { name: 'Atlas' }),
      teammate('tm-3', { name: 'Ghost', archivedAt: '2026-12-01T00:00:00.000Z' }),
    ]
    H.preview = { teammateId: 'tm-1', openTickets: 1, openAssignments: 1 }
    mountDialog(teammate('tm-1'))
    await flushPromises()

    dialogBody()!
      .querySelector('[data-testid="archive-handover"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()
    const options = [...document.querySelectorAll('[data-testid="archive-handover-option-router"], .select-option')]

    expect(options.map((entry) => entry.textContent)).toContain('team.archiveHandoverRouter')
    expect(options.map((entry) => entry.textContent)).toContain('Atlas')
    // 自己与已归档队友不进交接目标
    expect(options.map((entry) => entry.textContent)).not.toContain('Agent tm-1')
    expect(options.map((entry) => entry.textContent)).not.toContain('Ghost')
  })

  it('archives with the selected handover target and emits archived', async () => {
    H.teammates = [teammate('tm-1'), teammate('tm-2', { name: 'Atlas' })]
    H.preview = { teammateId: 'tm-1', openTickets: 1, openAssignments: 1 }
    const wrapper = mountDialog(teammate('tm-1'))
    await flushPromises()

    // 缺省交接目标 = Router
    dialogBody()!
      .querySelector('[data-testid="archive-confirm"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()

    expect(vi.mocked(api.team.command)).toHaveBeenCalledWith({
      type: 'team.teammate.archive',
      teammateId: 'tm-1',
      handoverTeammateId: 'router',
    })
    expect(wrapper.emitted('archived')).toHaveLength(1)
    expect(wrapper.emitted('close')).toHaveLength(1)
  })

  it('shows the stable error and stays open when the archive command fails', async () => {
    H.teammates = [teammate('tm-1')]
    H.archiveError = {
      code: 'teammateArchived',
      category: 'refused',
      i18nKey: 'team.errors.teammateArchived',
      params: {},
      known: true,
    }
    const wrapper = mountDialog(teammate('tm-1'))
    await flushPromises()

    dialogBody()!
      .querySelector('[data-testid="archive-confirm"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()

    expect(dialogBody()?.querySelector('.archive-error')?.textContent)
      .toBe('team.errors.teammateArchived')
    expect(wrapper.emitted('archived')).toBeUndefined()
  })

  it('disables confirm and shows the error when the preview fails', async () => {
    H.teammates = [teammate('tm-1')]
    H.previewError = {
      code: 'databaseUnavailable',
      category: 'unavailable',
      i18nKey: 'team.errors.databaseUnavailable',
      params: {},
      known: true,
    }
    mountDialog(teammate('tm-1'))
    await flushPromises()

    // 预览失败时不得显示「没有未完成工单」的误导文案，也不得允许确认
    expect(dialogBody()?.querySelector('[data-testid="archive-no-work"]')).toBeNull()
    expect(dialogBody()?.querySelector('.archive-error')?.textContent)
      .toBe('team.errors.databaseUnavailable')

    const confirm = dialogBody()!.querySelector('[data-testid="archive-confirm"]') as HTMLButtonElement
    expect(confirm.disabled).toBe(true)

    confirm.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()

    expect(
      vi.mocked(api.team.command).mock.calls.some((call) => call[0].type === 'team.teammate.archive'),
    ).toBe(false)
  })

  it('shows the no-work note and omits the handover picker when nothing is open', async () => {
    H.teammates = [teammate('tm-1'), teammate('tm-2')]
    H.preview = { teammateId: 'tm-1', openTickets: 0, openAssignments: 0 }
    mountDialog(teammate('tm-1'))
    await flushPromises()

    expect(dialogBody()?.querySelector('[data-testid="archive-no-work"]')).not.toBeNull()
    expect(dialogBody()?.querySelector('[data-testid="archive-handover"]')).toBeNull()

    dialogBody()!
      .querySelector('[data-testid="archive-confirm"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()

    expect(vi.mocked(api.team.command)).toHaveBeenCalledWith({
      type: 'team.teammate.archive',
      teammateId: 'tm-1',
      handoverTeammateId: 'router',
    })
  })
})
