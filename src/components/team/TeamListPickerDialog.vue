<template>
  <Teleport to="body">
    <Transition name="team-picker">
      <div
        v-if="visible"
        class="team-picker-overlay"
        role="dialog"
        aria-modal="true"
        :aria-label="title"
        :data-testid="testId"
        tabindex="-1"
        @click.self="emit('cancel')"
        @keydown.esc="emit('cancel')"
      >
        <div class="team-picker-card">
          <header class="team-picker-header">
            <h3 class="team-picker-title">{{ title }}</h3>
            <button
              type="button"
              class="team-picker-close"
              :aria-label="t('common.close')"
              @click="emit('cancel')"
            >
              <X :size="16" aria-hidden="true" />
            </button>
          </header>

          <div class="team-picker-toolbar">
            <div class="picker-tabs" role="tablist">
              <button
                v-for="option in tabOptions"
                :key="option.id"
                type="button"
                role="tab"
                class="picker-tab"
                :class="{ active: activeTab === option.id }"
                :aria-selected="activeTab === option.id"
                :data-testid="`${testId}-tab-${option.id}`"
                @click="activeTab = option.id"
              >
                {{ option.label }}
              </button>
            </div>
            <div class="team-picker-search">
              <Search :size="13" class="search-icon" aria-hidden="true" />
              <input
                v-model="query"
                class="search-input"
                type="text"
                :placeholder="searchPlaceholder"
                :data-testid="`${testId}-search`"
              />
            </div>
          </div>

          <div class="team-picker-body">
            <template v-if="visibleGroups.length > 0">
              <section
                v-for="group in visibleGroups"
                :key="group.label"
                class="team-picker-group"
              >
                <div class="group-label">{{ group.label }}</div>
                <label
                  v-for="item in group.items"
                  :key="item.value"
                  class="picker-item"
                  :data-testid="`${testId}-item-${item.value}`"
                >
                  <input
                    type="checkbox"
                    class="item-check"
                    :checked="selected.has(item.value)"
                    :data-testid="`${testId}-check-${item.value}`"
                    @change="toggle(item.value)"
                  />
                  <span class="item-main">
                    <span class="item-label" dir="auto">{{ item.label }}</span>
                    <span v-if="item.description" class="item-desc" dir="auto">
                      {{ item.description }}
                    </span>
                  </span>
                  <span v-if="item.hint" class="item-hint">{{ item.hint }}</span>
                </label>
              </section>
            </template>
            <div v-else class="picker-empty">
              <p class="picker-empty-text">{{ emptyMessage }}</p>
              <button
                v-if="activeTab === 'enabled'"
                type="button"
                class="picker-empty-action"
                @click="activeTab = 'all'"
              >
                {{ t('team.pickerBrowseAll') }}
              </button>
            </div>
          </div>

          <footer class="team-picker-footer">
            <span class="footer-count">{{ t('team.pickerSelected', { count: selected.size }) }}</span>
            <div class="footer-actions">
              <button type="button" class="footer-btn cancel" @click="emit('cancel')">
                {{ t('team.pickerCancel') }}
              </button>
              <button
                type="button"
                class="footer-btn primary"
                :data-testid="`${testId}-confirm`"
                @click="confirm"
              >
                {{ t('team.pickerConfirm') }}
              </button>
            </div>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script lang="ts">
/** 供调用方（AgentSettingsPanel）组装分组数据用的导出类型。 */
export interface TeamPickerItem {
  /** 存储值（技能名 / MCP 服务器键名） */
  value: string
  label: string
  description?: string
  /** 行尾状态标（如 MCP「未启用」） */
  hint?: string
  /** 是否属于本机/项目内资源，决定「本地」页签的可见性 */
  local?: boolean
}

export interface TeamPickerGroup {
  label: string
  items: TeamPickerItem[]
}

export type TeamPickerTab = 'all' | 'local' | 'enabled'
</script>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Search, X } from 'lucide-vue-next'

const props = withDefaults(
  defineProps<{
    visible: boolean
    title: string
    groups: TeamPickerGroup[]
    modelValue: string[]
    searchPlaceholder?: string
    emptyText?: string
    /** 「已启用」页签的空态文案（未分配任何项时给出与业务相关的提示） */
    assignedEmptyText?: string
    testId?: string
  }>(),
  { searchPlaceholder: '', emptyText: '', assignedEmptyText: '', testId: 'team-picker' },
)

const emit = defineEmits<{
  'update:modelValue': [value: string[]]
  cancel: []
}>()

const { t } = useI18n()

const query = ref('')
const activeTab = ref<TeamPickerTab>('all')
const selected = ref<Set<string>>(new Set())

const tabOptions = computed<Array<{ id: TeamPickerTab; label: string }>>(() => [
  { id: 'all', label: t('team.pickerTabAll') },
  { id: 'local', label: t('team.pickerTabLocal') },
  { id: 'enabled', label: t('team.pickerTabEnabled') },
])

const emptyMessage = computed(() =>
  activeTab.value === 'enabled' && props.assignedEmptyText
    ? props.assignedEmptyText
    : props.emptyText,
)

watch(
  () => props.visible,
  (visible) => {
    if (!visible) return
    query.value = ''
    activeTab.value = 'all'
    selected.value = new Set(props.modelValue)
  },
  // 弹窗可能以 visible=true 直接挂载（如测试），immediate 保证选中态初始化
  { immediate: true },
)

/** 页签过滤：全部 / 本地（本机或项目内资源）/ 已启用（当前勾选项）。 */
function tabFilteredGroups(): TeamPickerGroup[] {
  if (activeTab.value === 'all') return props.groups
  if (activeTab.value === 'local') {
    return props.groups
      .map((group) => ({
        label: group.label,
        items: group.items.filter((item) => item.local),
      }))
      .filter((group) => group.items.length > 0)
  }
  return props.groups
    .map((group) => ({
      label: group.label,
      items: group.items.filter((item) => selected.value.has(item.value)),
    }))
    .filter((group) => group.items.length > 0)
}

/** 搜索过滤：按 label / value / description 不区分大小写匹配。 */
const visibleGroups = computed<TeamPickerGroup[]>(() => {
  const q = query.value.trim().toLowerCase()
  const groups = tabFilteredGroups()
  if (!q) return groups
  return groups
    .map((group) => ({
      label: group.label,
      items: group.items.filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          item.value.toLowerCase().includes(q) ||
          (item.description?.toLowerCase().includes(q) ?? false),
      ),
    }))
    .filter((group) => group.items.length > 0)
})

function toggle(value: string): void {
  const next = new Set(selected.value)
  if (next.has(value)) next.delete(value)
  else next.add(value)
  selected.value = next
}

/**
 * 确认产出全量新数组。已选但不在可选项里的历史值（技能被卸载 / MCP 被删）
 * 原样保留 —— chips 展示与 X 移除照常可用，不因选择器静默丢数据；
 * 新增项按分组展示顺序追加。
 */
function confirm(): void {
  const available = new Set(props.groups.flatMap((group) => group.items.map((item) => item.value)))
  const kept = props.modelValue.filter((value) => !available.has(value) || selected.value.has(value))
  const added = props.groups
    .flatMap((group) => group.items)
    .map((item) => item.value)
    .filter((value) => selected.value.has(value) && !props.modelValue.includes(value))
  emit('update:modelValue', [...kept, ...added])
}
</script>

<style scoped lang="scss">
.team-picker-overlay {
  position: fixed;
  inset: 0;
  z-index: 10000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(4px);
}

.team-picker-card {
  display: flex;
  flex-direction: column;
  width: min(760px, 100%);
  height: min(620px, 86vh);
  max-height: min(620px, 86vh);
  border: 1px solid color-mix(in srgb, var(--text-primary) 12%, transparent);
  border-radius: 16px;
  background: var(--bg-elevated);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}

.team-picker-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
  padding: 20px 24px 14px;
}

.team-picker-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
}

.team-picker-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: 0;
  border-radius: 7px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }
}

.team-picker-toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-shrink: 0;
  padding: 0 24px 14px;
}

.picker-tabs {
  display: inline-flex;
  gap: 2px;
  padding: 3px;
  border-radius: 10px;
  background: var(--surface-glass);
}

.picker-tab {
  border: 0;
  border-radius: 8px;
  padding: 5px 14px;
  background: transparent;
  color: var(--text-muted);
  font-family: inherit;
  font-size: 13px;
  cursor: pointer;
  transition:
    background 120ms ease,
    color 120ms ease;

  &:hover:not(.active) {
    color: var(--text-secondary);
  }

  &.active {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
    font-weight: 500;
  }
}

.team-picker-search {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-shrink: 0;
  margin-left: auto;
  width: 200px;
  max-width: 45%;
  padding: 6px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);

  .search-icon {
    flex-shrink: 0;
    color: var(--text-muted);
  }

  .search-input {
    flex: 1;
    min-width: 0;
    height: 22px;
    border: 0;
    background: transparent;
    color: var(--text-primary);
    font-family: inherit;
    font-size: var(--text-sm-plus);
    outline: none;

    &::placeholder {
      color: var(--text-muted);
    }
  }
}

.team-picker-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-y: auto;
  @include scrollbar-overlay;
  padding: 0 16px 16px 24px;
}

.team-picker-group {
  & + & {
    margin-top: 8px;
  }
}

.group-label {
  position: sticky;
  top: 0;
  padding: 8px 0 4px;
  background: var(--bg-elevated);
  font-size: var(--text-sm);
  font-weight: var(--font-weight-medium);
  color: var(--text-muted);
}

.picker-item {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 6px 8px 6px 0;
  border-radius: var(--radius-sm);
  cursor: pointer;

  &:hover {
    background: var(--surface-glass-hover);
  }
}

.item-check {
  flex-shrink: 0;
  width: 14px;
  height: 14px;
  margin: 0;
  accent-color: var(--accent-primary);
  cursor: pointer;
}

.item-main {
  display: flex;
  flex-direction: column;
  gap: 1px;
  flex: 1;
  min-width: 0;
}

.item-label {
  font-size: var(--text-sm-plus);
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.item-desc {
  font-size: var(--text-sm);
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.item-hint {
  flex-shrink: 0;
  padding: 1px 7px;
  border: 1px solid var(--surface-border);
  border-radius: 999px;
  font-size: var(--text-sm);
  color: var(--text-muted);
}

.picker-empty {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  padding: 32px 12px;
  text-align: center;
}

.picker-empty-text {
  margin: 0;
  font-size: var(--text-sm-plus);
  color: var(--text-muted);
}

.picker-empty-action {
  display: inline-flex;
  align-items: center;
  height: 32px;
  padding: 0 18px;
  border: 1px solid var(--border-subtle);
  border-radius: 8px;
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-family: inherit;
  font-size: 13px;
  cursor: pointer;
  transition: border-color 120ms ease;

  &:hover {
    border-color: var(--accent-primary);
  }
}

.team-picker-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
  gap: 10px;
  padding: 14px 24px;
  border-top: 1px solid var(--surface-border);
}

.footer-count {
  font-size: var(--text-sm);
  color: var(--text-muted);
}

.footer-actions {
  display: flex;
  gap: 8px;
}

.footer-btn {
  display: inline-flex;
  align-items: center;
  height: 30px;
  padding: 0 14px;
  border: 0;
  border-radius: 8px;
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms ease;

  &.cancel {
    background: transparent;
    color: var(--text-secondary);

    &:hover {
      background: var(--surface-glass-hover);
      color: var(--text-primary);
    }
  }

  &.primary {
    background: var(--accent-primary);
    color: var(--text-accent-contrast, #fff);

    &:hover {
      background: color-mix(in srgb, var(--accent-primary) 85%, #fff);
    }
  }
}

.team-picker-enter-active,
.team-picker-leave-active {
  transition: opacity 140ms ease;
}

.team-picker-enter-from,
.team-picker-leave-to {
  opacity: 0;
}
</style>
