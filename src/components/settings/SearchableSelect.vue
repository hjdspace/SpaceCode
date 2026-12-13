<template>
  <div class="searchable-select" ref="selectRef">
    <div
      class="select-trigger"
      :class="{ open: isOpen }"
      @click="toggleOpen"
      role="combobox"
      :aria-expanded="isOpen"
      :aria-haspopup="true"
      :aria-label="selectedLabel"
    >
      <span class="selected-text" :title="selectedLabel">{{ selectedLabel }}</span>
      <ChevronDown :size="16" class="chevron" :class="{ open: isOpen }" />
    </div>

    <Teleport to="body">
    <Transition name="dropdown">
      <div v-if="isOpen" class="select-dropdown" :style="dropdownStyle">
        <div class="search-box">
          <Search :size="14" />
          <input
            ref="searchInput"
            v-model="searchQuery"
            type="text"
            :placeholder="searchPlaceholder || t('model.selectModel')"
            :aria-label="searchPlaceholder || t('model.selectModel')"
            :aria-describedby="filteredOptions.length === 0 ? 'no-results' : undefined"
            @click.stop
            @keydown.stop
          />
          <button v-if="searchQuery" class="clear-btn" @click.stop="searchQuery = ''">
            <X :size="12" />
          </button>
        </div>

        <div class="options-list" ref="optionsList">
          <div
            v-if="filteredOptions.length === 0 && !searchQuery"
            id="no-results"
            class="no-results"
            role="status"
            aria-live="polite"
          >
            {{ t('auth.noModelsFound') }}
          </div>
          <div
            v-for="option in filteredOptions"
            :key="option.id"
            class="option"
            :class="{ selected: modelValue === option.id, highlighted: highlightedId === option.id }"
            @click="selectOption(option.id)"
            @mouseenter="highlightedId = option.id"
          >
            <span class="option-label" :title="option.name || option.id">{{ option.name || option.id }}</span>
            <span class="option-meta">
              <span v-if="option.contextWindow" class="option-meta-tokens">{{ formatTokenCount(option.contextWindow) }}</span>
              <Image v-if="option.supportsImages" :size="12" class="option-meta-image" />
            </span>
            <Check v-if="modelValue === option.id" :size="14" class="check-icon" />
          </div>
          <div
            v-if="searchQuery.trim()"
            class="option custom-input-option"
            :class="{ highlighted: highlightedId === '__custom__' }"
            @click="selectCustomValue"
            @mouseenter="highlightedId = '__custom__'"
          >
            <span class="option-label">{{ t('model.useCustomModel') }}: "{{ searchQuery.trim() }}"</span>
            <Plus :size="14" class="check-icon" />
          </div>
        </div>
      </div>
    </Transition>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onActivated, onDeactivated, onUnmounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { Search, ChevronDown, Check, X, Plus, Image } from 'lucide-vue-next'
import { debounce } from '@/utils/debounce'
import { formatTokenCount } from '@/lib/modelCatalog'

const { t } = useI18n()
interface Option {
  id: string
  name?: string
  contextWindow?: number
  supportsImages?: boolean
}

const props = defineProps<{
  modelValue: string
  options: Option[]
  placeholder?: string
  searchPlaceholder?: string
  /** 弹层挂在 body 上，被更高栈的浮层（如引导卡 z-index:1000）盖住时由调用方抬高。 */
  zIndex?: number
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
}>()

const isOpen = ref(false)
const searchQuery = ref('')
const highlightedId = ref<string | null>(null)
const selectRef = ref<HTMLElement | null>(null)
const searchInput = ref<HTMLInputElement | null>(null)
const optionsList = ref<HTMLElement | null>(null)

// 搜索框 + 选项列表 max-height(240) + 边框，用于判断该朝上还是朝下开。
const DROPDOWN_MAX_HEIGHT = 286

// Dropdown position style — with <Teleport to="body>, position: fixed is
// relative to the viewport, so getBoundingClientRect() values can be used
// directly. Ensures the dropdown is never clipped by ancestor overflow.
const dropdownStyle = computed<Record<string, string>>(() => {
  if (!isOpen.value) return {}
  const trigger = selectRef.value
  const style: Record<string, string> = {}
  if (!trigger) return style

  const rect = trigger.getBoundingClientRect()
  const viewportWidth = window.innerWidth

  style.position = 'fixed'
  // 下方放不下就朝上开：面板靠 bottom 定位即向上生长，不需要先知道自身高度。
  // 引导卡里三个档位靠下，一律朝下会被窗口底边切掉。
  const spaceBelow = window.innerHeight - rect.bottom - 8
  const spaceAbove = rect.top - 8
  if (spaceBelow < DROPDOWN_MAX_HEIGHT && spaceAbove > spaceBelow) {
    style.bottom = `${window.innerHeight - rect.top + 4}px`
  } else {
    style.top = `${rect.bottom + 4}px`
  }
  style.left = `${rect.left}px`
  // Width auto-adjusts to content, clamped between trigger width and
  // the available viewport space on the right.
  style.minWidth = `${rect.width}px`
  const maxAvailable = viewportWidth - rect.left - 8
  style.maxWidth = `${Math.min(maxAvailable, 400)}px`
  if (props.zIndex) style.zIndex = String(props.zIndex)

  return style
})

// 使用computed缓存选中标签
const selectedLabel = computed(() => {
  if (!props.modelValue) return props.placeholder || t('model.selectModel')
  const option = props.options.find(o => o.id === props.modelValue)
  // 已选值不在列表里（手填过的模型、端点这次没返回）也要照原样显示，
  // 否则会退成占位文案，看起来像没选。
  return option?.name || option?.id || props.modelValue
})

// 使用shallowRef优化大型列表
const filteredOptions = computed(() => {
  if (!searchQuery.value) return props.options
  const query = searchQuery.value.toLowerCase()
  return props.options.filter(option =>
    (option.name?.toLowerCase().includes(query) ?? false) ||
    option.id.toLowerCase().includes(query)
  )
})

function toggleOpen() {
  isOpen.value = !isOpen.value
  if (isOpen.value) {
    nextTick(() => {
      searchInput.value?.focus()
      // Highlight current selection
      highlightedId.value = props.modelValue
    })
  }
}

function selectOption(id: string) {
  emit('update:modelValue', id)
  isOpen.value = false
  searchQuery.value = ''
}

/** Allow free-text input: use the typed search query as the model value */
function selectCustomValue() {
  const val = searchQuery.value.trim()
  if (val) {
    emit('update:modelValue', val)
    isOpen.value = false
    searchQuery.value = ''
  }
}

// 使用防抖处理点击外部
const debouncedClickOutside = debounce((event: MouseEvent) => {
  const target = event.target as Node
  // Check if click is inside the trigger element
  if (selectRef.value && selectRef.value.contains(target)) return
  // Check if click is inside the teleported dropdown
  const dropdown = document.querySelector('.select-dropdown')
  if (dropdown && dropdown.contains(target)) return
  isOpen.value = false
  searchQuery.value = ''
}, 10)

function handleKeydown(event: KeyboardEvent) {
  if (!isOpen.value) {
    // 只有焦点落在本选择器上才允许用键盘打开。设置页被 KeepAlive 缓存后
    // 实例仍然存活，聊天框里的回车/空格不能把隐藏实例的弹层打开 —— 那时
    // 触发器已移出文档，弹层（Teleport 到 body）会固定在视口左上角。
    const target = event.target
    if (!(target instanceof Node) || !selectRef.value?.contains(target)) return
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      isOpen.value = true
    }
    return
  }

  switch (event.key) {
    case 'Escape':
      event.preventDefault()
      isOpen.value = false
      searchQuery.value = ''
      break
    case 'ArrowDown':
      event.preventDefault()
      navigateOptions(1)
      break
    case 'ArrowUp':
      event.preventDefault()
      navigateOptions(-1)
      break
    case 'Enter':
      event.preventDefault()
      if (highlightedId.value === '__custom__') {
        selectCustomValue()
      } else if (highlightedId.value) {
        selectOption(highlightedId.value)
      } else if (searchQuery.value.trim()) {
        // Allow free-text input: press Enter with no highlight to use typed value
        selectCustomValue()
      }
      break
  }
}

function navigateOptions(direction: number) {
  const options = filteredOptions.value
  const hasCustomOption = searchQuery.value.trim().length > 0
  if (options.length === 0 && !hasCustomOption) return

  // Build a combined list of IDs for navigation: filtered options + custom option
  const allIds: string[] = options.map(o => o.id)
  if (hasCustomOption) allIds.push('__custom__')

  const currentIndex = allIds.indexOf(highlightedId.value ?? '')
  let newIndex = currentIndex + direction

  if (newIndex < 0) newIndex = allIds.length - 1
  if (newIndex >= allIds.length) newIndex = 0

  highlightedId.value = allIds[newIndex]

  // Scroll into view - 使用requestAnimationFrame优化
  requestAnimationFrame(() => {
    const highlightedEl = optionsList.value?.querySelector('.highlighted')
    highlightedEl?.scrollIntoView({ block: 'nearest' })
  })
}

// 使用passive事件监听器优化性能
function addGlobalListeners() {
  document.addEventListener('click', debouncedClickOutside, { passive: true })
  document.addEventListener('keydown', handleKeydown)
}

function removeGlobalListeners() {
  document.removeEventListener('click', debouncedClickOutside)
  document.removeEventListener('keydown', handleKeydown)
}

onMounted(addGlobalListeners)
onActivated(addGlobalListeners)
onDeactivated(() => {
  // 被 KeepAlive 缓存时组件不卸载：document 监听必须自己摘掉，
  // 弹层也要立即收起，否则会留在 body 上盖住关闭设置页后的界面
  removeGlobalListeners()
  isOpen.value = false
  searchQuery.value = ''
})
onUnmounted(removeGlobalListeners)

// Reset highlighted when opening
watch(isOpen, (open) => {
  if (open) {
    highlightedId.value = props.modelValue
  }
})
</script>

<style lang="scss" scoped>
.searchable-select {
  position: relative;
  width: 100%;
}

.select-trigger {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  background: var(--surface-soft);
  border: 1px solid var(--border-default);
  border-radius: 8px;
  cursor: pointer;
  transition: all 0.2s;

  &:hover {
    border-color: var(--accent-primary);
  }

  &.open {
    border-color: var(--accent-primary);
    box-shadow: 0 0 0 3px rgba(var(--accent-primary-rgb), 0.1);
  }
}

.selected-text {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.chevron {
  flex-shrink: 0;
  color: var(--text-muted);
  transition: transform 0.2s;

  &.open {
    transform: rotate(180deg);
  }
}

.select-dropdown {
  position: fixed;
  background: var(--bg-primary);
  border: 1px solid var(--border-default);
  border-radius: 8px;
  box-shadow: var(--shadow-xl);
  // Teleport 到 body 后必须盖过整页覆盖层（设置页 .settings-overlay 为 300），
  // 与其余 teleported 菜单同为 9999，仍留在确认/提示对话框（10000）之下
  z-index: 9999;
  overflow: hidden;
}

.search-box {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border-default);
  color: var(--text-muted);

  input {
    flex: 1;
    background: transparent;
    border: none;
    color: var(--text-primary);
    font-size: 13px;
    outline: none;

    &::placeholder {
      color: var(--text-muted);
    }
  }

  .clear-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 2px;
    background: transparent;
    border: none;
    color: var(--text-muted);
    cursor: pointer;
    border-radius: 4px;

    &:hover {
      background: var(--bg-hover);
      color: var(--text-primary);
    }
  }
}

.options-list {
  max-height: 240px;
  overflow-y: auto;
  @include scrollbar-overlay;
}

.no-results {
  padding: 16px;
  text-align: center;
  color: var(--text-muted);
  font-size: 13px;
}

.option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  cursor: pointer;
  transition: all 0.15s;

  &:hover,
  &.highlighted {
    background: var(--bg-hover);
  }

  &.selected {
    background: rgba(var(--accent-primary-rgb), 0.1);
  }
}

.custom-input-option {
  border-top: 1px solid var(--border-default);
  font-style: italic;

  .option-label {
    color: var(--accent-primary);
  }
}

.option-label {
  flex: 1;
  min-width: 0;
  font-size: 13px;
  color: var(--text-primary);
  white-space: nowrap;
}

.option-meta {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
  margin-left: 8px;
}

.option-meta-tokens {
  font-family: var(--font-mono);
  font-size: 10px;
  color: var(--text-muted);
  padding: 0 4px;
  border-radius: 3px;
  background: var(--bg-tertiary);
  line-height: 1.6;
}

.option-meta-image {
  color: var(--accent-primary);
}

.check-icon {
  color: var(--accent-primary);
  flex-shrink: 0;
}

// Dropdown animation
.dropdown-enter-active,
.dropdown-leave-active {
  transition: all 0.2s ease;
}

.dropdown-enter-from,
.dropdown-leave-to {
  opacity: 0;
  transform: translateY(-8px);
}
</style>
