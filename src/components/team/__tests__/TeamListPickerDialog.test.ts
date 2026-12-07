/**
 * 通用选择器弹窗（TeamListPickerDialog）测试。
 *
 * 钉三个行为：分组渲染与搜索过滤、勾选状态、确认产出「历史值保留 +
 * 新增按展示顺序追加」的全量数组。弹窗本身的保存链路由 AgentSettingsPanel
 * 测试覆盖，这里只测组件契约。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { DOMWrapper, mount } from '@vue/test-utils'
import TeamListPickerDialog, { type TeamPickerGroup } from '../TeamListPickerDialog.vue'

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${Object.values(params).join(',')}` : key,
  }),
}))

const groups: TeamPickerGroup[] = [
  {
    label: '内置技能',
    items: [
      { value: 'web-search', label: 'web-search', description: 'search the web' },
      { value: 'dataviz', label: 'dataviz', description: 'charts' },
    ],
  },
  {
    label: '全局技能',
    items: [{ value: 'officecli', label: 'officecli', description: 'office tools', local: true }],
  },
]

function mountDialog(modelValue: string[] = []) {
  return mount(TeamListPickerDialog, {
    props: {
      visible: true,
      title: '选择技能',
      groups,
      modelValue,
      emptyText: 'team.pickerEmpty',
      testId: 'picker',
    },
    attachTo: document.body,
  })
}

function dom(testId: string): DOMWrapper<HTMLElement> {
  const el = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
  if (!el) throw new Error(`[data-testid="${testId}"] not found`)
  return new DOMWrapper(el)
}

beforeEach(() => {
  document.body.innerHTML = ''
})

describe('TeamListPickerDialog', () => {
  it('renders grouped items with existing selections checked', () => {
    mountDialog(['officecli'])
    expect(document.body.textContent).toContain('内置技能')
    expect(document.body.textContent).toContain('全局技能')
    expect((dom('picker-check-officecli').element as HTMLInputElement).checked).toBe(true)
    expect((dom('picker-check-dataviz').element as HTMLInputElement).checked).toBe(false)
    expect(document.body.textContent).toContain('team.pickerSelected:1')
  })

  it('filters groups by the search query across label, value and description', async () => {
    const wrapper = mountDialog()
    await dom('picker-search').setValue('charts')
    expect(document.querySelector('[data-testid="picker-item-dataviz"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="picker-item-web-search"]')).toBeNull()
    expect(document.querySelector('[data-testid="picker-item-officecli"]')).toBeNull()

    // label 命中：officecli
    await dom('picker-search').setValue('office')
    expect(document.querySelector('[data-testid="picker-item-officecli"]')).not.toBeNull()

    // 清空搜索恢复全部
    await dom('picker-search').setValue('')
    expect(document.querySelectorAll('.picker-item').length).toBe(3)
    expect(wrapper.findComponent({ name: 'TeamListPickerDialog' }).exists()).toBe(true)
  })

  it('shows the empty state when nothing matches', async () => {
    mountDialog()
    await dom('picker-search').setValue('no-such-skill')
    expect(document.body.textContent).toContain('team.pickerEmpty')
  })

  it('filters by the local and enabled tabs', async () => {
    mountDialog(['officecli'])

    await dom('picker-tab-local').trigger('click')
    expect(document.querySelector('[data-testid="picker-item-officecli"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="picker-item-web-search"]')).toBeNull()

    await dom('picker-tab-enabled').trigger('click')
    expect(document.querySelector('[data-testid="picker-item-officecli"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="picker-item-dataviz"]')).toBeNull()
  })

  it('shows the assigned empty state with a browse-all action on the enabled tab', async () => {
    mountDialog([])
    await dom('picker-tab-enabled').trigger('click')
    expect(document.body.textContent).toContain('team.pickerEmpty')
    const browse = document.querySelector<HTMLElement>('.picker-empty-action')
    expect(browse).not.toBeNull()
    await new DOMWrapper(browse!).trigger('click')
    expect(document.querySelector('[data-testid="picker-item-web-search"]')).not.toBeNull()
  })

  it('emits the union of kept historical and newly selected values on confirm', async () => {
    const wrapper = mountDialog(['legacy-gone', 'officecli'])
    await dom('picker-check-dataviz').trigger('change')
    await dom('picker-check-web-search').trigger('change')
    await dom('picker-check-officecli').trigger('change') // 取消勾选 officecli
    await dom('picker-confirm').trigger('click')

    // legacy-gone 不在可选项里 → 原样保留；officecli 被取消勾选 → 移除；
    // 新增项按分组展示顺序（web-search 在前，dataviz 在后）追加。
    expect(wrapper.emitted('update:modelValue')).toEqual([
      [['legacy-gone', 'web-search', 'dataviz']],
    ])
  })

  it('emits cancel on overlay esc / close button without touching the value', async () => {
    const wrapper = mountDialog(['officecli'])
    await dom('picker-check-dataviz').trigger('change')
    // 关闭按钮在 Teleport 到 body 的浮层里，从 document 查
    const close = document.querySelector<HTMLElement>('.team-picker-close')
    expect(close).not.toBeNull()
    await new DOMWrapper(close!).trigger('click')
    expect(wrapper.emitted('cancel')).toHaveLength(1)
    expect(wrapper.emitted('update:modelValue')).toBeUndefined()
  })
})
