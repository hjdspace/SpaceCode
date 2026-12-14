/**
 * 迁移导入对话框（#172）：两步式结构 + 逐项报告的验收测试。
 *
 * 真实格式语义由 shared/electron 的服务测试覆盖；这里只钉 UI 状态机：
 * 选择文件 → 预览清单（含钳制 chip）→ 勾选 → 应用结果逐项报告。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DOMWrapper, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const H = vi.hoisted(() => ({
  preview: null as Record<string, unknown> | null,
  applyResult: null as Record<string, unknown> | null,
  commandCalls: [] as Array<Record<string, unknown>>,
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${Object.values(params).join(',')}` : key,
  }),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    transferFile: {
      openFile: fileDialog.open,
      saveFile: fileDialog.save,
      revealFile: vi.fn(),
    },
    team: {
      command: vi.fn(async (command: Record<string, unknown>) => {
        H.commandCalls.push(command)
        if (command.type === 'team.transfer.preview') {
          if (!H.preview) {
            return { ok: false, error: { known: true, i18nKey: 'team.errors.invalidTransferFile', params: {} } }
          }
          return { ok: true, value: H.preview }
        }
        if (command.type === 'team.transfer.apply') {
          if (!H.applyResult) {
            return { ok: false, error: { known: true, i18nKey: 'team.errors.invalidTransferFile', params: {} } }
          }
          return { ok: true, value: H.applyResult }
        }
        return { ok: false, error: { known: false, i18nKey: '', params: {} } }
      }),
    },
  },
}))

// 文件对话框 mock：返回测试指定的路径
const fileDialog = vi.hoisted(() => ({
  open: vi.fn(async (): Promise<{ path: string } | null> => ({ path: 'transfer.json' })),
  save: vi.fn(async (): Promise<{ path: string } | null> => ({ path: 'out.json' })),
}))

import TeamTransferImportDialog from '../TeamTransferImportDialog.vue'

/** 对话框内容 Teleport 到 body；用 document 查询（先例：TeamListPickerDialog 测试）。 */
function dom(selector: string): DOMWrapper<HTMLElement> {
  const el = document.querySelector<HTMLElement>(selector)
  if (!el) throw new Error(`selector not found: ${selector}`)
  return new DOMWrapper(el)
}

function mountDialog() {
  return mount(TeamTransferImportDialog, {
    props: { visible: true },
    attachTo: document.body,
  })
}

const BASE_PREVIEW = {
  appVersion: '0.9.7-test',
  exportedAt: '2026-12-14T00:00:00.000Z',
  agents: [
    {
      key: 'agent-1',
      name: 'Scout',
      title: 'Signals',
      skillCount: 2,
      memoryCount: 3,
      directoryCount: 1,
      permissionClamped: true,
      automationDisabled: true,
      nameExists: false,
    },
    {
      key: 'agent-2',
      name: 'Builder',
      title: '',
      skillCount: 0,
      memoryCount: 0,
      directoryCount: 0,
      permissionClamped: false,
      automationDisabled: false,
      nameExists: true,
    },
  ],
  channels: [{ key: 'c1', name: 'launch', members: ['agent-1', 'agent-2'] }],
  hasSettings: true,
  warnings: [{ key: 'team.transfer.warnings.mcpValuesCleared', params: { name: 'github' } }],
}

beforeEach(() => {
  setActivePinia(createPinia())
  H.preview = null
  H.applyResult = null
  H.commandCalls = []
  fileDialog.open.mockClear()
  
  vi.clearAllMocks()
})

describe('TeamTransferImportDialog', () => {
  it('walks the two-step flow: choose → review with per-item chips → apply → per-item report', async () => {
    H.preview = BASE_PREVIEW
    H.applyResult = {
      imported: [
        { id: 'tm-new', name: 'Scout', title: 'Signals' },
      ],
      skipped: [{ key: 'agent-2', name: 'Builder', reasonKey: 'team.transfer.warnings.agentFailed', params: {} }],
      warnings: [
        { key: 'team.transfer.warnings.permissionClamped', params: { name: 'Scout' } },
        { key: 'team.transfer.warnings.automationOff', params: { name: 'Scout' } },
        { key: 'team.transfer.warnings.directoriesNotMigrated', params: { name: 'Scout', count: 1 } },
      ],
    }

    const wrapper = mountDialog()
    await flushPromises()

    // 第一步：选择文件后进入预览
    await dom('[data-testid="transfer-import-choose"]').trigger('click')
    await flushPromises()

    expect(H.commandCalls).toContainEqual({ type: 'team.transfer.preview', path: 'transfer.json' })
    expect(dom('[data-testid="transfer-import-list"]').exists()).toBe(true)

    // 钳制与自动化 chip 逐条出现（不合并成一句）
    expect(dom('[data-testid="transfer-import-warnings"]').text())
      .toContain('team.transfer.warnings.mcpValuesCleared')

    // 两个 agent 默认全选；取消第二个
    await dom('[data-testid="import-check-agent-2"]').setValue(false)
    await dom('[data-testid="transfer-import-submit"]').trigger('click')
    await flushPromises()

    expect(H.commandCalls).toContainEqual({
      type: 'team.transfer.apply',
      path: 'transfer.json',
      keys: ['agent-1'],
      includeSettings: true,
    })

    // 结果页：逐项报告
    expect(dom('[data-testid="transfer-import-result"]').text()).toContain('Scout')
    expect(dom('[data-testid="transfer-import-skipped"]').text()).toContain('Builder')
    expect(dom('[data-testid="transfer-import-result-warnings"]').text())
      .toContain('team.transfer.warnings.permissionClamped')
    expect(dom('[data-testid="transfer-import-result-warnings"]').text())
      .toContain('team.transfer.warnings.automationOff')
    expect(dom('[data-testid="transfer-import-result-warnings"]').text())
      .toContain('team.transfer.warnings.directoriesNotMigrated')
    wrapper.unmount()
  })

  it('stays on the first step with an error when the file is invalid', async () => {
    H.preview = null
    fileDialog.open.mockResolvedValueOnce({ path: 'bad.json' })

    const wrapper = mountDialog()
    await flushPromises()

    await dom('[data-testid="transfer-import-choose"]').trigger('click')
    await flushPromises()

    expect(dom('[data-testid="transfer-import-error"]').text())
      .toContain('team.errors.invalidTransferFile')
    expect(document.querySelector('[data-testid="transfer-import-list"]')).toBeNull()
    wrapper.unmount()
  })
})
