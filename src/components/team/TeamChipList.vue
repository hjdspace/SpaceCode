<template>
  <div class="chip-list" :data-testid="testId">
    <span v-for="item in modelValue" :key="item" class="chip">
      <span class="chip-text" dir="auto">{{ item }}</span>
      <button
        type="button"
        class="chip-remove"
        :aria-label="t('team.chipRemove')"
        @click="remove(item)"
      >
        <X :size="11" aria-hidden="true" />
      </button>
    </span>
    <input
      v-model="draft"
      class="chip-input"
      type="text"
      :placeholder="modelValue.length === 0 ? placeholder : ''"
      :aria-label="placeholder"
      :data-testid="`${testId}-input`"
      @keydown="onKeydown"
      @blur="commit"
    />
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { X } from 'lucide-vue-next'

/** 字符串列表的 chip 编辑器：回车/逗号/失焦提交，X 移除；重复与空项静默忽略。 */
const props = withDefaults(
  defineProps<{
    modelValue: string[]
    placeholder?: string
    testId?: string
  }>(),
  { placeholder: '', testId: 'team-chip-list' },
)

const emit = defineEmits<{
  'update:modelValue': [value: string[]]
}>()

const { t } = useI18n()
const draft = ref('')

/** 回车 / 逗号提交；Vue 3 没有 .comma 修饰符别名，显式判断 key。 */
function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Enter' && event.key !== ',') return
  event.preventDefault()
  commit()
}

function commit(): void {
  const value = draft.value.trim()
  draft.value = ''
  if (!value) return
  if (props.modelValue.includes(value)) return
  emit('update:modelValue', [...props.modelValue, value])
}

function remove(item: string): void {
  emit(
    'update:modelValue',
    props.modelValue.filter((entry) => entry !== item),
  )
}
</script>

<style scoped lang="scss">
.chip-list {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  width: 100%;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 4px 2px 8px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-xs);
  background: var(--bg-secondary);
}

.chip-text {
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--text-sm);
  color: var(--text-primary);
}

.chip-remove {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border: 0;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }
}

.chip-input {
  flex: 1;
  min-width: 90px;
  height: 24px;
  border: 0;
  background: transparent;
  color: var(--text-primary);
  font-family: inherit;
  font-size: var(--text-sm);
  outline: none;

  &::placeholder {
    color: var(--text-muted);
  }
}
</style>
