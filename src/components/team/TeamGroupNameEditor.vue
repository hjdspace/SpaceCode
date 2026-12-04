<template>
  <div class="group-name-editor" @click.stop @mousedown.stop>
    <input
      ref="inputEl"
      v-model="name"
      class="group-name-input"
      type="text"
      :maxlength="TEAM_GROUP_NAME_MAX_LENGTH"
      :placeholder="placeholder"
      :data-testid="testId"
      :aria-label="placeholder"
      @keydown="onKeydown"
      @blur="onBlur"
      @compositionstart="composing = true"
      @compositionend="composing = false"
    />
  </div>
</template>

<script setup lang="ts">
import { nextTick, onMounted, ref } from 'vue'
import { TEAM_GROUP_NAME_MAX_LENGTH } from '@/shared/channels/team'

const props = withDefaults(
  defineProps<{
    /** 编辑已有分组时传入原名；新建传空。 */
    initial?: string
    placeholder?: string
    testId?: string
  }>(),
  { initial: '', placeholder: '', testId: 'group-name-input' },
)

const emit = defineEmits<{
  save: [name: string]
  cancel: []
}>()

const name = ref(props.initial)
const inputEl = ref<HTMLInputElement | null>(null)
const composing = ref(false)
/** blur 可能来自窗口失焦（devtools/切窗），取消前等一拍再确认焦点真丢了。 */
let blurred = false

onMounted(async () => {
  await nextTick()
  inputEl.value?.focus()
  inputEl.value?.select()
})

function submit(): void {
  const trimmed = name.value.trim()
  if (trimmed === '') {
    emit('cancel')
    return
  }
  emit('save', trimmed)
}

function onKeydown(event: KeyboardEvent): void {
  // IME 组合中的 Enter 是选词，不是提交
  if (composing.value || (event as KeyboardEvent & { keyCode?: number }).keyCode === 229) {
    return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    blurred = true
    submit()
  } else if (event.key === 'Escape') {
    event.preventDefault()
    emit('cancel')
  }
}

function onBlur(): void {
  if (blurred) return
  emit('cancel')
}
</script>

<style scoped lang="scss">
.group-name-editor {
  display: flex;
  align-items: center;
  padding: 1px 2px;
}

.group-name-input {
  flex: 1;
  min-width: 0;
  padding: 4px 8px;
  border: 1px solid var(--accent-primary);
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  color: var(--text-primary);
  font-size: 12px;
  font-family: inherit;
  outline: none;

  &::placeholder {
    color: var(--text-muted);
  }
}
</style>
