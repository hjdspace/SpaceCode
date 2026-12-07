<template>
  <Teleport to="body">
    <Transition name="sidebar-menu">
      <div
        v-if="open"
        ref="panelRef"
        class="sidebar-context-menu"
        :style="panelStyle"
        role="menu"
        :aria-label="ariaLabel"
        @contextmenu.prevent
        @mousedown.stop
        @mouseenter="cancelSubmenuClose"
        @mouseleave="scheduleSubmenuClose"
      >
        <template v-for="(entry, index) in items" :key="entryKey(entry, index)">
          <div v-if="isSeparator(entry)" class="menu-separator" role="separator"></div>
          <div
            v-else
            class="menu-item-wrap"
            @mouseenter="onItemEnter(entry)"
          >
            <button
              type="button"
              role="menuitem"
              class="menu-item"
              :class="{ danger: entry.danger, current: entry.checked }"
              :disabled="entry.disabled"
              :aria-haspopup="entry.submenu?.length ? 'menu' : undefined"
              :aria-expanded="entry.submenu?.length ? openSubmenuId === entry.id : undefined"
              @click="onItemClick(entry)"
            >
              <Check v-if="entry.checked" :size="16" class="menu-icon" aria-hidden="true" />
              <component v-else-if="entry.icon" :is="entry.icon" :size="16" class="menu-icon" aria-hidden="true" />
              <span v-else class="menu-icon-spacer" aria-hidden="true"></span>
              <span class="menu-label">{{ entry.label }}</span>
              <ChevronRight v-if="entry.submenu?.length" :size="16" class="menu-chevron" aria-hidden="true" />
            </button>
            <div
              v-if="entry.submenu?.length && openSubmenuId === entry.id"
              class="sidebar-context-menu submenu"
              :class="{ 'is-flipped': submenuFlipped }"
              role="menu"
              @mouseleave="scheduleSubmenuClose"
              @mouseenter="cancelSubmenuClose"
            >
              <template v-for="(child, childIndex) in entry.submenu" :key="entryKey(child, childIndex)">
                <div v-if="isSeparator(child)" class="menu-separator" role="separator"></div>
                <button
                  v-else
                  type="button"
                  role="menuitem"
                  class="menu-item"
                  :class="{ danger: child.danger, current: child.checked }"
                  :disabled="child.disabled"
                  @click="onItemClick(child)"
                >
                  <Check v-if="child.checked" :size="16" class="menu-icon" aria-hidden="true" />
                  <component v-else-if="child.icon" :is="child.icon" :size="16" class="menu-icon" aria-hidden="true" />
                  <span v-else class="menu-icon-spacer" aria-hidden="true"></span>
                  <span class="menu-label">{{ child.label }}</span>
                </button>
              </template>
            </div>
          </div>
        </template>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import type { Component } from 'vue'
import { Check, ChevronRight } from 'lucide-vue-next'

export interface SidebarMenuEntry {
  /** 分隔线没有 id/label，靠 separator: true 标记。 */
  id?: string
  label?: string
  icon?: Component
  danger?: boolean
  disabled?: boolean
  /** 当前项（如所在分组）：显示对勾并高亮。 */
  checked?: boolean
  submenu?: SidebarMenuEntry[]
  separator?: true
}

const props = withDefaults(defineProps<{
  open: boolean
  x: number
  y: number
  items: SidebarMenuEntry[]
  ariaLabel?: string
  minWidth?: number
}>(), {
  ariaLabel: '',
  minWidth: 208,
})

const emit = defineEmits<{
  close: []
  select: [id: string]
}>()

const panelRef = ref<HTMLElement | null>(null)
const left = ref(0)
const top = ref(0)
const openSubmenuId = ref<string | null>(null)
const submenuFlipped = ref(false)
let submenuCloseTimer: ReturnType<typeof setTimeout> | null = null

const EDGE = 8
const PANEL_WIDTH_ESTIMATE = 224
const ITEM_HEIGHT = 32
const SEPARATOR_HEIGHT = 9

function isSeparator(entry: SidebarMenuEntry): boolean {
  return entry.separator === true
}

function entryKey(entry: SidebarMenuEntry, index: number): string {
  return isSeparator(entry) || !entry.id ? `sep-${index}` : entry.id
}

const panelStyle = computed(() => ({
  left: `${left.value}px`,
  top: `${top.value}px`,
  minWidth: `${props.minWidth}px`,
}))

function estimateHeight(): number {
  return props.items.reduce(
    (sum, entry) => sum + (isSeparator(entry) ? SEPARATOR_HEIGHT : ITEM_HEIGHT),
    12,
  )
}

function place(): void {
  const panel = panelRef.value
  const width = panel?.offsetWidth || PANEL_WIDTH_ESTIMATE
  const height = panel?.offsetHeight || estimateHeight()
  const maxLeft = window.innerWidth - width - EDGE
  const maxTop = window.innerHeight - height - EDGE
  left.value = Math.max(EDGE, Math.min(props.x, maxLeft))
  top.value = Math.max(EDGE, Math.min(props.y, maxTop))
}

function onItemEnter(entry: SidebarMenuEntry): void {
  if (isSeparator(entry) || !entry.id) return
  cancelSubmenuClose()
  if (!entry.submenu?.length) {
    openSubmenuId.value = null
    return
  }
  openSubmenuId.value = entry.id
  const root = panelRef.value
  if (root) {
    submenuFlipped.value = root.getBoundingClientRect().right + 220 > window.innerWidth - EDGE
  }
}

function scheduleSubmenuClose(): void {
  cancelSubmenuClose()
  submenuCloseTimer = setTimeout(() => {
    openSubmenuId.value = null
  }, 140)
}

function cancelSubmenuClose(): void {
  if (submenuCloseTimer) {
    clearTimeout(submenuCloseTimer)
    submenuCloseTimer = null
  }
}

function onItemClick(entry: SidebarMenuEntry): void {
  if (isSeparator(entry) || entry.disabled || !entry.id) return
  if (entry.submenu?.length) return
  emit('select', entry.id)
  emit('close')
}

function handleClickOutside(event: MouseEvent): void {
  if (!props.open) return
  const panel = panelRef.value
  if (panel && !panel.contains(event.target as Node)) emit('close')
}

function handleEscape(event: KeyboardEvent): void {
  if (event.key === 'Escape' && props.open) emit('close')
}

watch(
  () => [props.open, props.x, props.y] as const,
  ([open]) => {
    if (!open) {
      openSubmenuId.value = null
      return
    }
    void nextTick(place)
  },
  { immediate: true },
)

onMounted(() => {
  document.addEventListener('mousedown', handleClickOutside)
  document.addEventListener('keydown', handleEscape)
})

onUnmounted(() => {
  document.removeEventListener('mousedown', handleClickOutside)
  document.removeEventListener('keydown', handleEscape)
  cancelSubmenuClose()
})
</script>

<style scoped lang="scss">
.sidebar-context-menu {
  position: fixed;
  z-index: 9999;
  min-width: 208px;
  max-width: min(288px, calc(100vw - 16px));
  padding: 6px;
  border: 1px solid color-mix(in srgb, var(--text-primary) 11%, transparent);
  border-radius: 14px;
  background: color-mix(in srgb, var(--bg-elevated) 92%, transparent);
  backdrop-filter: blur(8px);
  box-shadow:
    0 4px 6px -1px rgba(0, 0, 0, 0.28),
    0 2px 4px -2px rgba(0, 0, 0, 0.28);
  user-select: none;
}

.menu-item-wrap {
  position: relative;
}

.menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 32px;
  padding: 6px 10px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  font-size: 13.5px;
  font-weight: 400;
  text-align: left;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;

  &:hover:not(:disabled),
  &:focus-visible {
    background: color-mix(in srgb, var(--text-primary) 6%, transparent);
    outline: none;
  }

  &:disabled {
    opacity: 0.45;
    cursor: default;
  }

  &.danger {
    color: var(--error);

    .menu-icon {
      color: var(--error);
    }

    &:hover:not(:disabled) {
      background: color-mix(in srgb, var(--error) 14%, transparent);
    }
  }

  &.current {
    font-weight: 500;
  }
}

.menu-icon {
  flex: 0 0 16px;
  color: var(--text-muted);
}

.menu-item:hover:not(:disabled) .menu-icon {
  color: inherit;
}

.menu-icon-spacer {
  flex: 0 0 16px;
}

.menu-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.menu-chevron {
  flex: 0 0 16px;
  color: var(--text-muted);
}

.menu-separator {
  height: 1px;
  margin: 6px -6px;
  background: var(--surface-border);
}

.submenu {
  position: absolute;
  top: -6px;
  left: calc(100% + 4px);
  z-index: 1;

  &.is-flipped {
    left: auto;
    right: calc(100% + 4px);
  }
}

.sidebar-menu-enter-active,
.sidebar-menu-leave-active {
  transition: opacity 150ms cubic-bezier(0.16, 1, 0.3, 1), transform 150ms cubic-bezier(0.16, 1, 0.3, 1);
  transform-origin: top left;
}

.sidebar-menu-enter-from,
.sidebar-menu-leave-to {
  opacity: 0;
  transform: scale(0.95);
}
</style>
