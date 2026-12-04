import { ref, watch } from 'vue'
import type { HandoffEntry } from '@/types'

/**
 * 管理交接折叠块的展开/收起状态（PA-11）。
 *
 * 折叠状态由组件自身持有，不随 `entries` 的响应式替换而跳变。
 * 这保证了流式更新（PA-10 Mailbox 不断投递新条目）或虚拟滚动
 * 重挂载时，用户已展开的折叠块不会突然合上。
 */
export function useHandoffToggle(initialEntries: HandoffEntry[]) {
  const isExpanded = ref(false)
  const entries = ref<HandoffEntry[]>(initialEntries)

  /** 替换条目数组（响应式更新），不改变展开状态。 */
  function setEntries(next: HandoffEntry[]) {
    entries.value = next
  }

  function toggle() {
    isExpanded.value = !isExpanded.value
  }

  function collapse() {
    isExpanded.value = false
  }

  function expand() {
    isExpanded.value = true
  }

  // 条目清空时自动收起，避免空折叠块残留
  watch(
    () => entries.value.length,
    (len) => {
      if (len === 0) isExpanded.value = false
    },
  )

  return { isExpanded, entries, setEntries, toggle, collapse, expand }
}
