<template>
  <div class="team-select">
    <button
      ref="anchorRef"
      type="button"
      class="select-trigger"
      :data-testid="testId"
      :title="currentLabel"
      aria-haspopup="listbox"
      :aria-expanded="open"
      @click="open = !open"
    >
      <span class="select-value" dir="auto">{{ currentLabel }}</span>
      <ChevronDown :size="14" class="select-chevron" aria-hidden="true" />
    </button>
    <PopoverPanel :open="open" :anchor="anchorRef" @close="open = false">
      <div class="select-menu" role="listbox">
        <p v-if="options.length === 0" class="select-empty">{{ t('team.selectEmpty') }}</p>
        <template v-for="(entry, index) in options" :key="entry.value">
          <div
            v-if="entry.section && entry.section !== options[index - 1]?.section"
            class="select-section"
            role="presentation"
          >
            {{ entry.section }}
          </div>
          <button
            type="button"
            role="option"
            class="select-option"
            :class="{ current: entry.value === modelValue }"
            :aria-selected="entry.value === modelValue"
            :data-testid="`${testId}-option-${entry.value}`"
            @click="pick(entry.value)"
          >
            <span class="option-label" dir="auto">{{ entry.label }}</span>
            <Check v-if="entry.value === modelValue" :size="14" class="option-check" aria-hidden="true" />
          </button>
        </template>
      </div>
    </PopoverPanel>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, ChevronDown } from 'lucide-vue-next'
import PopoverPanel from '@/components/common/PopoverPanel.vue'

/** 选项；section 存在时按顺序渲染为不可点的分组头。 */
export interface TeamSelectOption {
  value: string
  label: string
  section?: string
}

const props = withDefaults(
  defineProps<{
    modelValue: string
    options: readonly TeamSelectOption[]
    /** 没有匹配项时触发器上显示的占位文案。 */
    placeholder?: string
    testId?: string
  }>(),
  { placeholder: '', testId: 'team-select' },
)

const emit = defineEmits<{
  'update:modelValue': [value: string]
}>()

const { t } = useI18n()
const open = ref(false)
const anchorRef = ref<HTMLElement | null>(null)

const currentLabel = computed(() => {
  const match = props.options.find((entry) => entry.value === props.modelValue)
  return match?.label ?? props.placeholder ?? props.modelValue
})

function pick(value: string): void {
  open.value = false
  if (value !== props.modelValue) emit('update:modelValue', value)
}
</script>

<style scoped lang="scss">
.team-select {
  width: 100%;
  min-width: 0;
}

// 与 TeamSettings 的 .field-input 同款外观 + 右侧给箭头留位
.select-trigger {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  box-sizing: border-box;
  padding: 8px 10px 8px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-size: 13px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;

  &:hover {
    border-color: var(--border-strong, var(--border-subtle));
  }

  &:focus-visible {
    outline: 2px solid var(--accent-primary);
    outline-offset: -2px;
  }
}

.select-value {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.select-chevron {
  flex-shrink: 0;
  color: var(--text-muted);
}

.select-menu {
  display: flex;
  flex-direction: column;
  padding: 4px;
  min-width: 180px;
  max-width: 360px;
  max-height: 260px;
  overflow-y: auto;
}

.select-empty {
  padding: 8px 10px;
  font-size: 12px;
  color: var(--text-muted);
}

.select-section {
  padding: 6px 10px 3px;
  font-size: 10px;
  font-weight: 600;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.select-option {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 10px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast);

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  &.current {
    color: var(--accent-primary);
    font-weight: 600;
  }

  .option-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .option-check {
    flex-shrink: 0;
  }
}
</style>
