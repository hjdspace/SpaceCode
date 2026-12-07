/**
 * SearchableSelect 回归测试。
 *
 * 弹层走 Teleport + document 全局监听，设置页被 KeepAlive 缓存后这两个特性
 * 最容易把弹层漏到聊天视图：按回车发消息时，缓存实例的全局 keydown 曾把
 * 隐藏的下拉打开，并因为触发器已移出文档而固定在视口左上角。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, nextTick } from 'vue'

vi.mock('vue-i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
}))

import SearchableSelect from '../SearchableSelect.vue'

const OPTIONS = [
  { id: 'model-a', name: 'Model A', contextWindow: 200_000 },
  { id: 'model-b', name: 'Model B' },
]

const mounted: Array<{ unmount: () => void }> = []

function track<T extends { unmount: () => void }>(wrapper: T): T {
  mounted.push(wrapper)
  return wrapper
}

/** 弹层 Teleport 到 body，统一从 document 查。 */
function dropdown(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.select-dropdown')
}

/** 模拟聊天输入框里的按键：目标在组件之外，事件冒泡到 document。 */
function pressKeyOutside(key: string): void {
  const input = document.createElement('input')
  document.body.appendChild(input)
  input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
  input.remove()
}

beforeEach(() => {
  document.body.innerHTML = ''
})

afterEach(() => {
  while (mounted.length > 0) mounted.pop()!.unmount()
  document.body.innerHTML = ''
})

describe('SearchableSelect', () => {
  it('焦点不在选择器上时，回车/空格不会打开弹层', async () => {
    track(mount(SearchableSelect, { props: { modelValue: '', options: OPTIONS } }))

    pressKeyOutside('Enter')
    pressKeyOutside(' ')
    await nextTick()

    expect(dropdown()).toBeNull()
  })

  it('点击触发器仍可正常打开并选中', async () => {
    const wrapper = track(
      mount(SearchableSelect, { props: { modelValue: '', options: OPTIONS } }),
    )

    await wrapper.find('.select-trigger').trigger('click')
    expect(dropdown()).not.toBeNull()
    expect(dropdown()?.textContent).toContain('Model A')

    const options = dropdown()!.querySelectorAll<HTMLElement>('.option')
    options[1].click()
    await nextTick()

    expect(wrapper.emitted('update:modelValue')?.[0]).toEqual(['model-b'])
    expect(dropdown()).toBeNull()
  })

  it('KeepAlive 失活后不再响应全局按键，恢复时也不带残留弹层', async () => {
    const Host = defineComponent({
      components: { SearchableSelect },
      data() {
        return { show: true, options: OPTIONS }
      },
      template: `
        <KeepAlive>
          <SearchableSelect v-if="show" :model-value="''" :options="options" />
        </KeepAlive>
      `,
    })

    const wrapper = track(mount(Host))
    await wrapper.find('.select-trigger').trigger('click')
    expect(dropdown()).not.toBeNull()

    // 失活：设置页关闭，组件进入 KeepAlive 缓存
    wrapper.vm.show = false
    await nextTick()
    pressKeyOutside('Enter')
    await nextTick()
    expect(dropdown()).toBeNull()

    // 恢复：缓存实例不能带着之前的打开态复活
    wrapper.vm.show = true
    await nextTick()
    expect(dropdown()).toBeNull()
  })
})
