/**
 * 下拉选择字段（PA-06 后续修复：替换设置表单的原生 select）关键交互：
 *
 * 1. 触发器显示当前值，点击展开选项列表（Teleport 到 body）。
 * 2. 点击选项更新 v-model 并关闭；重复点击当前值不发多余事件。
 * 3. 分组头渲染且不可点；无选项时显示空提示。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${Object.values(params).join(',')}` : key,
    locale: { value: 'en-US' },
  }),
}))

import TeamSelectField, { type TeamSelectOption } from '../TeamSelectField.vue'

const OPTIONS: TeamSelectOption[] = [
  { value: 'a', label: 'Alpha', section: 'Chat Agent' },
  { value: 'b', label: 'Beta', section: 'Chat Agent' },
  { value: 'c', label: 'Gamma', section: 'Work Assistant' },
]

beforeEach(() => {
  document.body.innerHTML = ''
})

function mountField(value = 'a') {
  return mount(TeamSelectField, {
    props: {
      modelValue: value,
      options: OPTIONS,
      placeholder: 'pick one',
      testId: 'demo-select',
    },
  })
}

function bodyMenu(): HTMLElement | null {
  return document.querySelector('.select-menu')
}

describe('TeamSelectField', () => {
  it('shows the current value on the trigger and opens the list on click', async () => {
    const wrapper = mountField('b')

    expect(wrapper.find('[data-testid="demo-select"]').text()).toContain('Beta')

    await wrapper.find('[data-testid="demo-select"]').trigger('click')

    expect(bodyMenu()).not.toBeNull()
    expect(document.querySelectorAll('.select-option').length).toBe(3)
  })

  it('renders section headers once per section, not per option', async () => {
    const wrapper = mountField()
    await wrapper.find('[data-testid="demo-select"]').trigger('click')

    const sections = [...document.querySelectorAll('.select-section')].map((el) => el.textContent)
    expect(sections).toEqual(['Chat Agent', 'Work Assistant'])
  })

  it('emits update:modelValue on pick and closes; re-picking the current value is a no-op', async () => {
    const wrapper = mountField('a')
    await wrapper.find('[data-testid="demo-select"]').trigger('click')

    document
      .querySelector('[data-testid="demo-select-option-c"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()

    expect(wrapper.emitted('update:modelValue')).toEqual([['c']])
    // 选中后面板关闭
    expect(bodyMenu()).toBeNull()

    // 真实 v-model 下父级会回写 modelValue；再点当前值应是 no-op
    await wrapper.setProps({ modelValue: 'c' })
    await wrapper.find('[data-testid="demo-select"]').trigger('click')
    document
      .querySelector('[data-testid="demo-select-option-c"]')!
      .dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushPromises()

    // 点当前值：不追加事件
    expect(wrapper.emitted('update:modelValue')).toEqual([['c']])
  })

  it('shows an empty hint instead of a blank panel when there are no options', async () => {
    const wrapper = mount(TeamSelectField, {
      props: { modelValue: '', options: [], placeholder: 'nothing here', testId: 'empty-select' },
    })
    expect(wrapper.find('[data-testid="empty-select"]').text()).toContain('nothing here')

    await wrapper.find('[data-testid="empty-select"]').trigger('click')

    expect(bodyMenu()).not.toBeNull()
    expect(document.querySelector('.select-empty')?.textContent).toBe('team.selectEmpty')
  })
})
