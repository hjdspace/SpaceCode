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
              <X :size="14" aria-hidden="true" />
            </button>
          </header>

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

          <div class="team-picker-body">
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
            <p v-if="visibleGroups.length === 0" class="picker-empty">
              {{ emptyText }}
            </p>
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
}

export interface TeamPickerGroup {
  label: string
  items: TeamPickerItem[]
}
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
    testId?: string
  }>(),
  { searchPlaceholder: '', emptyText: '', testId: 'team-picker' },
)

const emit = defineEmits<{
  'update:modelValue': [value: string[]]
  cancel: []
}>()

const { t } = useI18n()

const query = ref('')
const selected = ref<Set<string>>(new Set())

watch(
  () => props.visible,
  (visible) => {
    if (!visible) return
    query.value = ''
    selected.value = new Set(props.modelValue)
  },
  // 弹窗可能以 visible=true 直接挂载（如测试），immediate 保证选中态初始化
  { immediate: true },
)

/** 搜索过滤：按 label / value / description 不区分大小写匹配。 */
const visibleGroups = computed<TeamPickerGroup[]>(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return props.groups
  return props.groups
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
  width: min(480px, 100%);
  max-height: min(560px, 80vh);
  border: 1px solid color-mix(in srgb, var(--text-primary) 12%, transparent);
  border-radius: 20px;
  background: var(--bg-elevated);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}

.team-picker-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
  padding: 16px 20px 10px;
}

.team-picker-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.team-picker-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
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

.team-picker-search {
  display: flex;
  align-items: center;
  gap: 7px;
  flex-shrink: 0;
  margin: 0 20px 10px;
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
  overflow-y: auto;
  @include scrollbar-overlay;
  padding: 0 12px 12px 20px;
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
  margin: 0;
  padding: 24px 8px;
  font-size: var(--text-sm-plus);
  color: var(--text-muted);
}

.team-picker-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
  gap: 10px;
  padding: 12px 20px;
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
