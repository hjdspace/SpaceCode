/**
 * vClickOutside directive
 *
 * Calls the bound callback when clicking outside the element.
 * Extracted from ChatInput.vue for reusability.
 */
import type { Directive } from 'vue'

/** 在元素上暂存 click handler 的局部扩展，避免与外部属性冲突 */
interface ClickOutsideElement extends HTMLElement {
  __clickOutside__?: (event: Event) => void
}

export const vClickOutside: Directive<HTMLElement, () => void> = {
  mounted(el, binding) {
    const clickHandler = (event: Event) => {
      if (!(el === event.target || el.contains(event.target as Node))) {
        binding.value()
      }
    }
    ;(el as ClickOutsideElement).__clickOutside__ = clickHandler
    document.addEventListener('click', clickHandler, true)
  },
  unmounted(el: HTMLElement) {
    const clickHandler = (el as ClickOutsideElement).__clickOutside__
    if (clickHandler) {
      document.removeEventListener('click', clickHandler, true)
    }
  }
}
