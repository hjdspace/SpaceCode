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
      @click="toggle"
    >
      <span class="select-value" dir="auto">{{ currentLabel }}</span>
      <ChevronDown :size="14" class="select-chevron" aria-hidden="true" />
    </button>
    <PopoverPanel
      :open="open"
      :anchor="anchorRef"
      :min-width="anchorWidth"
      :width="anchorWidth"
      @close="open = false"
    >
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
            :class="{ current: entry.value === modelValue, rich: entry.description || entry.descriptionAlt }"
            :aria-selected="entry.value === modelValue"
            :data-testid="`${testId}-option-${entry.value}`"
            @click="pick(entry.value)"
          >
            <span class="option-main">
              <span class="option-label" dir="auto">{{ entry.label }}</span>
              <span v-if="entry.description" class="option-desc" dir="auto">{{ entry.description }}</span>
              <span v-if="entry.descriptionAlt" class="option-desc-alt" dir="auto">{{ entry.descriptionAlt }}</span>
            </span>
            <span v-if="entry.tag" class="option-tag">{{ entry.tag }}</span>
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
  /** 可选的描述行，显示在 label 下方。 */
  description?: string
  /** 可选的次要描述行（如英文描述），以静默色显示。 */
  descriptionAlt?: string
  /** 可选的标签文本（如分类），以 pill 样式显示在右侧。 */
  tag?: string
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
const anchorWidth = ref(0)

const currentLabel = computed(() => {
  const match = props.options.find((entry) => entry.value === props.modelValue)
  return match?.label ?? props.placeholder ?? props.modelValue
})

function toggle(): void {
  if (!open.value && anchorRef.value) {
    anchorWidth.value = anchorRef.value.offsetWidth
  }
  open.value = !open.value
}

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
  font-size: var(--text-md);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color var(--transition-fast), background var(--transition-fast);

  &:hover {
    border-color: var(--border-strong, var(--border-subtle));
    background: var(--bg-tertiary, var(--bg-secondary));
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
  transition: transform var(--transition-fast);
}

.team-select:has(.select-trigger[aria-expanded='true']) .select-chevron {
  transform: rotate(180deg);
}

.select-menu {
  display: flex;
  flex-direction: column;
  width: 100%;
  box-sizing: border-box;
  padding: 4px;
  max-height: 320px;
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--border-strong, var(--border-subtle)) transparent;

  &::-webkit-scrollbar {
    width: 5px;
  }

  &::-webkit-scrollbar-track {
    background: transparent;
  }

  &::-webkit-scrollbar-thumb {
    background: var(--border-strong, var(--border-subtle));
    border-radius: 3px;
  }
}

.select-empty {
  padding: 10px 12px;
  font-size: var(--text-sm);
  color: var(--text-muted);
  text-align: center;
}

.select-section {
  padding: 8px 10px 4px;
  font-size: var(--text-2xs);
  font-weight: 600;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.06em;
  position: sticky;
  top: 0;
  background: var(--bg-elevated);
  z-index: 1;

  &:first-child {
    padding-top: 4px;
  }
}

.select-option {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 10px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-sm-plus);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast);

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  &:active {
    background: var(--bg-secondary);
  }

  &.current {
    color: var(--accent-primary);
    font-weight: 600;
  }

  &:focus-visible {
    outline: 2px solid var(--accent-primary);
    outline-offset: -2px;
  }

  // 富选项：有描述时改为垂直排列
  &.rich {
    flex-direction: row;
    align-items: flex-start;
    padding: 9px 10px;
  }

  .option-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .option-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 550;
  }

  .option-desc {
    font-size: var(--text-2xs);
    font-weight: 400;
    color: var(--text-muted);
    line-height: 1.4;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .option-desc-alt {
    font-size: var(--text-2xs);
    font-weight: 400;
    color: var(--text-disabled);
    line-height: 1.4;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-style: italic;
  }

  .option-tag {
    flex-shrink: 0;
    padding: 1px 6px;
    font-size: 10px;
    font-weight: 500;
    color: var(--text-muted);
    background: var(--bg-secondary);
    border: 1px solid var(--border-subtle);
    border-radius: var(--radius-full, 100px);
    line-height: 1.5;
    margin-top: 1px;
  }

  .option-check {
    flex-shrink: 0;
    color: var(--accent-primary);
    margin-top: 1px;
  }
}
</style>
