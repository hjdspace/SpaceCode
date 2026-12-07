<template>
  <div class="chip-list" :data-testid="testId">
    <span v-for="item in modelValue" :key="item" class="chip">
      <span class="chip-text" dir="auto" :title="item">{{ item }}</span>
      <button
        type="button"
        class="chip-remove"
        :aria-label="t('team.chipRemove')"
        @click="remove(item)"
      >
        <X :size="11" aria-hidden="true" />
      </button>
    </span>
    <p v-if="modelValue.length === 0" class="chip-empty">{{ emptyText }}</p>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { X } from 'lucide-vue-next'

/**
 * 字符串列表的 chip 展示器：只展示与 X 移除，新增走选择器弹窗（用户不该
 * 手输技能名 / 服务器键名 —— 值域来自主进程清单，手输等于让用户猜 ID）。
 */
const props = withDefaults(
  defineProps<{
    modelValue: string[]
    emptyText?: string
    testId?: string
  }>(),
  { emptyText: '', testId: 'team-chip-list' },
)

const emit = defineEmits<{
  'update:modelValue': [value: string[]]
}>()

const { t } = useI18n()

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

.chip-empty {
  margin: 0;
  font-size: var(--text-sm-plus);
  color: var(--text-muted);
}
</style>
