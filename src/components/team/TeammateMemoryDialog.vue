<!--
  助手记忆管理（#167）：两层制列表 + 预算用量。
  essential 会随会话启动注入，超出 8 KiB 时主进程报可读错误；这里只负责
  让用户看见用量并给出清理路径（改为 searchable 或删除）。
  读写全部走主进程命令，组件不直接碰数据库。
-->
<template>
  <Teleport to="body">
    <Transition name="memory-dialog">
      <div
        v-if="visible"
        class="dialog-overlay"
        role="dialog"
        aria-modal="true"
        :aria-label="t('team.memory.title')"
        data-testid="agent-memory-dialog"
        tabindex="-1"
        @click.self="emit('close')"
        @keydown.esc="emit('close')"
      >
        <div class="dialog-card">
          <header class="dialog-header">
            <h3 class="dialog-title">{{ t('team.memory.title') }}</h3>
            <button
              type="button"
              class="dialog-close"
              :aria-label="t('common.close')"
              @click="emit('close')"
            >
              <X :size="16" aria-hidden="true" />
            </button>
          </header>

          <div class="dialog-body">
            <p v-if="errorText" class="dialog-error" role="alert">{{ errorText }}</p>
            <p v-else-if="loading" class="dialog-empty">{{ t('team.memory.loading') }}</p>

            <template v-else-if="list">
              <div class="usage" :class="{ overflow: list.usage.overflow }">
                <span>
                  {{ t('team.memory.usage', {
                    used: list.usage.essentialBytes,
                    budget: list.usage.budgetBytes,
                  }) }}
                </span>
                <span v-if="list.usage.overflow" class="usage-hint">
                  {{ t('team.memory.overflowHint') }}
                </span>
              </div>

              <div class="memory-add">
                <textarea
                  v-model="newText"
                  class="memory-input"
                  rows="2"
                  maxlength="4000"
                  :placeholder="t('team.memory.addPlaceholder')"
                  data-testid="agent-memory-input"
                />
                <div class="add-actions">
                  <label class="inclusion">
                    <input v-model="newInclusion" type="checkbox" />
                    <span>{{ t('team.memory.essentialLabel') }}</span>
                  </label>
                  <button
                    type="button"
                    class="primary-button"
                    :disabled="busy || !newText.trim()"
                    @click="addMemory"
                  >
                    <Plus :size="13" aria-hidden="true" />
                    {{ t('team.memory.add') }}
                  </button>
                </div>
              </div>

              <section class="group">
                <h4 class="group-title">{{ t('team.memory.essentialGroup') }}</h4>
                <p v-if="list.essential.length === 0" class="dialog-empty">
                  {{ t('team.memory.essentialEmpty') }}
                </p>
                <div
                  v-for="memory in list.essential"
                  :key="memory.id"
                  class="memory-row"
                  :data-testid="`agent-memory-row-${memory.id}`"
                >
                  <template v-if="editingId === memory.id">
                    <textarea v-model="editingText" class="memory-input" rows="2" maxlength="4000" />
                    <div class="row-actions">
                      <button type="button" class="ghost-button" @click="cancelEdit">
                        {{ t('team.memory.cancel') }}
                      </button>
                      <button type="button" class="primary-button" :disabled="busy" @click="saveEdit(memory)">
                        <Check :size="13" aria-hidden="true" />
                        {{ t('team.memory.save') }}
                      </button>
                    </div>
                  </template>
                  <template v-else>
                    <p class="memory-text" dir="auto">{{ memory.text }}</p>
                    <div class="row-actions">
                      <span class="origin">{{ t(`team.memory.origin.${memory.origin}`) }}</span>
                      <button type="button" class="ghost-button" :disabled="busy" @click="toggleInclusion(memory)">
                        {{ t('team.memory.makeSearchable') }}
                      </button>
                      <button type="button" class="ghost-button" :disabled="busy" @click="startEdit(memory)">
                        <Pencil :size="13" aria-hidden="true" />
                      </button>
                      <button type="button" class="ghost-button danger" :disabled="busy" @click="removeMemory(memory)">
                        <Trash2 :size="13" aria-hidden="true" />
                      </button>
                    </div>
                  </template>
                </div>
              </section>

              <section class="group">
                <h4 class="group-title">{{ t('team.memory.searchableGroup') }}</h4>
                <p v-if="list.searchable.length === 0" class="dialog-empty">
                  {{ t('team.memory.searchableEmpty') }}
                </p>
                <div
                  v-for="memory in list.searchable"
                  :key="memory.id"
                  class="memory-row"
                  :data-testid="`agent-memory-row-${memory.id}`"
                >
                  <template v-if="editingId === memory.id">
                    <textarea v-model="editingText" class="memory-input" rows="2" maxlength="4000" />
                    <div class="row-actions">
                      <button type="button" class="ghost-button" @click="cancelEdit">
                        {{ t('team.memory.cancel') }}
                      </button>
                      <button type="button" class="primary-button" :disabled="busy" @click="saveEdit(memory)">
                        <Check :size="13" aria-hidden="true" />
                        {{ t('team.memory.save') }}
                      </button>
                    </div>
                  </template>
                  <template v-else>
                    <p class="memory-text" dir="auto">{{ memory.text }}</p>
                    <div class="row-actions">
                      <span class="origin">{{ t(`team.memory.origin.${memory.origin}`) }}</span>
                      <button type="button" class="ghost-button" :disabled="busy" @click="toggleInclusion(memory)">
                        {{ t('team.memory.makeEssential') }}
                      </button>
                      <button type="button" class="ghost-button" :disabled="busy" @click="startEdit(memory)">
                        <Pencil :size="13" aria-hidden="true" />
                      </button>
                      <button type="button" class="ghost-button danger" :disabled="busy" @click="removeMemory(memory)">
                        <Trash2 :size="13" aria-hidden="true" />
                      </button>
                    </div>
                  </template>
                </div>
              </section>
            </template>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Check, Pencil, Plus, Trash2, X } from 'lucide-vue-next'
import { agentMemoryApi } from '@/lib/team/agentMemoryApi'
import type {
  AgentMemoryInclusion,
  AgentMemoryListResult,
  AgentMemorySummary,
} from '@/shared/channels/team'

const props = defineProps<{ visible: boolean; teammateId: string }>()
const emit = defineEmits<{ close: [] }>()

const { t } = useI18n()
const loading = ref(false)
const busy = ref(false)
const errorText = ref('')
const list = ref<AgentMemoryListResult | null>(null)
const newText = ref('')
const newInclusion = ref(true)
const editingId = ref<string | null>(null)
const editingText = ref('')

function codeMessage(code: string): string {
  return t(`team.memory.errors.${code}`)
}

async function refresh(): Promise<void> {
  loading.value = true
  errorText.value = ''
  try {
    list.value = await agentMemoryApi.list(props.teammateId)
  } catch (err) {
    errorText.value = codeMessage(err instanceof Error ? err.message : 'unknown')
  } finally {
    loading.value = false
  }
}

async function run(action: () => Promise<unknown>): Promise<void> {
  busy.value = true
  errorText.value = ''
  try {
    await action()
    await refresh()
  } catch (err) {
    errorText.value = codeMessage(err instanceof Error ? err.message : 'unknown')
  } finally {
    busy.value = false
  }
}

async function addMemory(): Promise<void> {
  const text = newText.value.trim()
  if (!text) return
  await run(async () => {
    await agentMemoryApi.remember(
      props.teammateId,
      text,
      newInclusion.value ? 'essential' : 'searchable',
    )
    newText.value = ''
  })
}

function startEdit(memory: AgentMemorySummary): void {
  editingId.value = memory.id
  editingText.value = memory.text
}

function cancelEdit(): void {
  editingId.value = null
  editingText.value = ''
}

async function saveEdit(memory: AgentMemorySummary): Promise<void> {
  const text = editingText.value.trim()
  if (!text) return
  await run(async () => {
    await agentMemoryApi.update(props.teammateId, memory.id, text, memory.revision)
    cancelEdit()
  })
}

async function removeMemory(memory: AgentMemorySummary): Promise<void> {
  await run(async () => {
    await agentMemoryApi.forget(props.teammateId, memory.id, memory.revision)
  })
}

async function toggleInclusion(memory: AgentMemorySummary): Promise<void> {
  const next: AgentMemoryInclusion = memory.inclusion === 'essential' ? 'searchable' : 'essential'
  await run(async () => {
    await agentMemoryApi.setInclusion(
      props.teammateId,
      memory.id,
      next,
      memory.selectionRevision,
    )
  })
}

watch(
  () => [props.visible, props.teammateId] as const,
  ([visible]) => {
    if (visible) {
      void refresh()
    } else {
      errorText.value = ''
      editingId.value = null
      newText.value = ''
    }
  },
  { immediate: true },
)
</script>

<style scoped lang="scss">
.dialog-overlay {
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

.dialog-card {
  display: flex;
  flex-direction: column;
  width: min(600px, 100%);
  max-height: min(620px, 86vh);
  border: 1px solid color-mix(in srgb, var(--text-primary) 12%, transparent);
  border-radius: 16px;
  background: var(--bg-elevated);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}

.dialog-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
  padding: 18px 20px 12px;
}

.dialog-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.dialog-close {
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

.dialog-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  @include scrollbar-overlay;
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 0 20px 20px;
}

.usage {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
  font-size: var(--text-sm);
  color: var(--text-secondary);

  &.overflow {
    border-color: var(--error);
    color: var(--error);
  }
}

.usage-hint {
  font-size: var(--text-xs);
  color: var(--error);
}

.memory-add {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px;
  border: 1px dashed var(--surface-border);
  border-radius: var(--radius-md);
}

.memory-input {
  width: 100%;
  min-height: 38px;
  padding: 8px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
  color: var(--text-primary);
  font-family: inherit;
  font-size: var(--text-base);
  line-height: 1.5;
  resize: vertical;
  outline: none;

  &:focus {
    border-color: var(--accent-primary);
  }
}

.add-actions,
.row-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.add-actions {
  justify-content: space-between;
}

.inclusion {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-sm);
  color: var(--text-secondary);
  cursor: pointer;
}

.primary-button,
.ghost-button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 28px;
  padding: 0 10px;
  border-radius: 7px;
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}

.primary-button {
  border: 0;
  background: var(--accent-primary);
  color: var(--text-accent-contrast, #fff);

  &:disabled {
    opacity: 0.55;
    cursor: default;
  }
}

.ghost-button {
  border: 1px solid var(--surface-border);
  background: transparent;
  color: var(--text-secondary);

  &:hover:not(:disabled) {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  &.danger:hover:not(:disabled) {
    border-color: var(--error);
    color: var(--error);
  }

  &:disabled {
    opacity: 0.55;
    cursor: default;
  }
}

.group {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.group-title {
  margin: 0;
  font-size: var(--text-sm);
  font-weight: var(--font-weight-medium);
  color: var(--text-muted);
}

.memory-row {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-sm);
  background: var(--bg-secondary);
}

.memory-text {
  margin: 0;
  font-size: var(--text-sm-plus);
  line-height: 1.5;
  color: var(--text-primary);
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.row-actions {
  justify-content: flex-end;
  flex-wrap: wrap;
}

.origin {
  margin-right: auto;
  font-size: var(--text-xs);
  color: var(--text-muted);
}

.dialog-empty {
  margin: 0;
  padding: 8px 0;
  font-size: var(--text-sm-plus);
  color: var(--text-muted);
}

.dialog-error {
  margin: 0;
  font-size: var(--text-sm);
  color: var(--error);
}

.memory-dialog-enter-active,
.memory-dialog-leave-active {
  transition: opacity 160ms ease;
}

.memory-dialog-enter-from,
.memory-dialog-leave-to {
  opacity: 0;
}
</style>
