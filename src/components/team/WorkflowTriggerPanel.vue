<template>
  <div class="workflow-trigger-panel" data-testid="workflow-trigger-panel">
    <!-- 标题行 -->
    <div class="trigger-header">
      <h4 class="trigger-title">
        <Zap :size="14" aria-hidden="true" />
        <span>{{ t('team.workflowTriggerTitle') }}</span>
      </h4>
    </div>

    <!-- 错误提示 -->
    <div v-if="store.triggerError" class="trigger-error" data-testid="trigger-error">
      <AlertCircle :size="13" aria-hidden="true" />
      <span>{{ t(store.triggerError.i18nKey) }}</span>
      <button class="trigger-error-dismiss" @click="store.clearTriggerError()">
        <X :size="11" aria-hidden="true" />
      </button>
    </div>

    <!-- 已配置的触发规则列表 -->
    <div v-if="store.triggers.length > 0" class="trigger-list" data-testid="trigger-list">
      <div
        v-for="rule in store.triggers"
        :key="rule.source"
        class="trigger-rule"
        :class="{ disabled: !rule.enabled }"
      >
        <div class="rule-main">
          <div class="rule-source">
            <span class="rule-source-icon" aria-hidden="true">{{ sourceIcon(rule.source) }}</span>
            <span class="rule-source-label">{{ sourceLabel(rule.source) }}</span>
          </div>
          <div class="rule-pattern">
            <code v-if="rule.channelPattern" class="rule-mono">{{ rule.channelPattern }}</code>
            <code v-else-if="rule.externalSource" class="rule-mono">{{ rule.externalSource }}</code>
            <code v-else-if="rule.pathPattern" class="rule-mono">{{ rule.pathPattern }}</code>
            <span v-else class="rule-pattern-none">—</span>
          </div>
          <div class="rule-depth">
            <span class="rule-depth-label">{{ t('team.workflowTriggerMaxDepth') }}</span>
            <span class="rule-depth-value">{{ rule.maxDepth }}</span>
          </div>
        </div>
        <div class="rule-actions">
          <button
            type="button"
            class="rule-toggle"
            :class="{ on: rule.enabled }"
            :disabled="store.triggerLoading"
            :aria-pressed="rule.enabled"
            @click="handleToggle(rule)"
          >
            <span class="rule-toggle-track">
              <span class="rule-toggle-thumb" />
            </span>
          </button>
          <button
            type="button"
            class="rule-btn rule-btn-edit"
            :disabled="store.triggerLoading"
            @click="handleEdit(rule)"
          >
            <Pencil :size="11" aria-hidden="true" />
          </button>
          <button
            type="button"
            class="rule-btn rule-btn-remove"
            :disabled="store.triggerLoading"
            @click="handleRemove(rule)"
          >
            <Trash2 :size="11" aria-hidden="true" />
          </button>
        </div>
      </div>
    </div>

    <!-- 空状态 -->
    <div v-if="store.triggers.length === 0 && !editing" class="trigger-empty" data-testid="trigger-empty">
      <span>{{ t('team.workflowTriggerNoRules') }}</span>
    </div>

    <!-- 添加 / 编辑表单 -->
    <div v-if="editing" class="trigger-form" data-testid="trigger-form">
      <!-- 来源选择 -->
      <div class="form-field">
        <label class="field-caption">{{ t('team.workflowTriggerSource') }}</label>
        <div class="source-chips" role="radiogroup" :aria-label="t('team.workflowTriggerSource')">
          <button
            v-for="opt in sourceOptions"
            :key="opt.value"
            type="button"
            class="source-chip"
            role="radio"
            :aria-checked="form.source === opt.value"
            :tabindex="form.source === opt.value ? 0 : -1"
            :class="{ selected: form.source === opt.value, disabled: isSourceTaken(opt.value) }"
            :disabled="isSourceTaken(opt.value) && form.source !== opt.value"
            @click="form.source = opt.value"
          >
            <span class="source-chip-icon">{{ sourceIcon(opt.value) }}</span>
            <span>{{ opt.label }}</span>
          </button>
        </div>
      </div>

      <!-- 按来源显示对应字段 -->
      <div v-if="form.source === 'channel_mention'" class="form-field">
        <label class="field-caption">{{ t('team.workflowTriggerChannelPattern') }}</label>
        <input
          v-model="form.channelPattern"
          type="text"
          class="form-input"
          :placeholder="t('team.workflowTriggerChannelPatternHint')"
          data-testid="trigger-channel-input"
        />
      </div>

      <div v-if="form.source === 'external_message'" class="form-field">
        <label class="field-caption">{{ t('team.workflowTriggerExternalSource') }}</label>
        <input
          v-model="form.externalSource"
          type="text"
          class="form-input"
          :placeholder="t('team.workflowTriggerExternalSourceHint')"
          data-testid="trigger-external-input"
        />
      </div>

      <div v-if="form.source === 'file_change'" class="form-field">
        <label class="field-caption">{{ t('team.workflowTriggerPathPattern') }}</label>
        <input
          v-model="form.pathPattern"
          type="text"
          class="form-input form-input--mono"
          :placeholder="t('team.workflowTriggerPathPatternHint')"
          data-testid="trigger-path-input"
        />
      </div>

      <!-- 深度上限 -->
      <div class="form-field">
        <label class="field-caption">{{ t('team.workflowTriggerMaxDepth') }}</label>
        <input
          v-model.number="form.maxDepth"
          type="number"
          class="form-input form-input--depth"
          min="1"
          max="20"
          data-testid="trigger-depth-input"
        />
        <p class="field-hint">{{ t('team.workflowTriggerMaxDepthHint') }}</p>
      </div>

      <!-- 操作按钮 -->
      <div class="form-actions">
        <button
          type="button"
          class="btn btn-secondary"
          :disabled="store.triggerLoading"
          data-testid="trigger-cancel"
          @click="handleCancel"
        >
          {{ t('team.workflowTriggerCancel') }}
        </button>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="!canSave || store.triggerLoading"
          data-testid="trigger-save"
          @click="handleSave"
        >
          {{ store.triggerLoading ? t('team.workflowTriggerSaving') : t('team.workflowTriggerSave') }}
        </button>
      </div>
    </div>

    <!-- 添加按钮（非编辑模式时显示） -->
    <button
      v-if="!editing"
      type="button"
      class="btn-add"
      :disabled="store.triggerLoading"
      data-testid="trigger-add"
      @click="handleAdd"
    >
      <Plus :size="12" aria-hidden="true" />
      <span>{{ t('team.workflowTriggerAdd') }}</span>
    </button>
  </div>
</template>

<script setup lang="ts">
/**
 * 工作流事件触发配置面板（PA-25 #154）。
 *
 * 参考 OpenBot RoutineTriggerPicker 的交互模式：
 * - 四源选择器：频道 @ / 运行完成 / 外部消息 / 文件变更
 * - 按来源显示对应的模式匹配字段
 * - 触发链深度上限配置（防自激循环）
 * - 每源一条规则（UNIQUE(workflow_id, source)），已配置的源在选择时标记为禁用
 * - 启停开关：可独立暂停某条触发规则
 *
 * 与 WorkflowSchedulePanel 共享同一 store（workflowRun），但状态独立：
 * - triggers / triggerError / triggerLoading
 */
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, Pencil, Plus, Trash2, X, Zap } from 'lucide-vue-next'
import { useWorkflowRunStore } from '@/stores/workflowRun'
import type { WorkflowTriggerSource, WorkflowTriggerSummary } from '@/shared/channels/team'

const props = defineProps<{
  /** 工作流 ID。 */
  workflowId: string
}>()

const { t } = useI18n()
const store = useWorkflowRunStore()

// ── 表单状态 ──────────────────────────────────────────────────────────────

interface TriggerForm {
  source: WorkflowTriggerSource
  channelPattern: string
  externalSource: string
  pathPattern: string
  maxDepth: number
}

const defaultForm = (): TriggerForm => ({
  source: 'channel_mention',
  channelPattern: '',
  externalSource: '',
  pathPattern: '',
  maxDepth: 5,
})

const form = reactive<TriggerForm>(defaultForm())
const editing = ref(false)
const editingSource = ref<WorkflowTriggerSource | null>(null)

const sourceOptions = computed(() => [
  { value: 'channel_mention' as const, label: t('team.workflowTriggerSourceChannelMention') },
  { value: 'run_completion' as const, label: t('team.workflowTriggerSourceRunCompletion') },
  { value: 'external_message' as const, label: t('team.workflowTriggerSourceExternalMessage') },
  { value: 'file_change' as const, label: t('team.workflowTriggerSourceFileChange') },
])

function sourceLabel(source: WorkflowTriggerSource): string {
  const opt = sourceOptions.value.find((o) => o.value === source)
  return opt?.label ?? source
}

function sourceIcon(source: WorkflowTriggerSource): string {
  switch (source) {
    case 'channel_mention': return '#'
    case 'run_completion': return '✓'
    case 'external_message': return '↳'
    case 'file_change': return '📁'
    default: return '•'
  }
}

/** 检查某来源是否已被占用（已配置且不在编辑中的该来源） */
function isSourceTaken(source: WorkflowTriggerSource): boolean {
  if (editingSource.value === source) return false
  return store.triggers.some((tr) => tr.source === source)
}

// ── 校验 ──────────────────────────────────────────────────────────────────

const canSave = computed(() => {
  if (form.source === 'channel_mention' && !form.channelPattern.trim()) return false
  if (form.source === 'external_message' && !form.externalSource.trim()) return false
  if (form.source === 'file_change' && !form.pathPattern.trim()) return false
  if (!form.maxDepth || form.maxDepth < 1 || form.maxDepth > 20) return false
  return true
})

// ── 操作 ──────────────────────────────────────────────────────────────────

function handleAdd(): void {
  Object.assign(form, defaultForm())
  // 选择第一个未被占用的来源
  const available = sourceOptions.value.find((o) => !isSourceTaken(o.value))
  if (available) form.source = available.value
  editingSource.value = null
  editing.value = true
}

function handleEdit(rule: WorkflowTriggerSummary): void {
  form.source = rule.source
  form.channelPattern = rule.channelPattern ?? ''
  form.externalSource = rule.externalSource ?? ''
  form.pathPattern = rule.pathPattern ?? ''
  form.maxDepth = rule.maxDepth
  editingSource.value = rule.source
  editing.value = true
}

function handleCancel(): void {
  editing.value = false
  editingSource.value = null
}

async function handleSave(): Promise<void> {
  const ok = await store.setTrigger(props.workflowId, form.source, {
    channelPattern: form.channelPattern.trim() || undefined,
    externalSource: form.externalSource.trim() || undefined,
    pathPattern: form.pathPattern.trim() || undefined,
    maxDepth: form.maxDepth,
  })
  if (ok) {
    editing.value = false
    editingSource.value = null
  }
}

async function handleRemove(rule: WorkflowTriggerSummary): Promise<void> {
  await store.removeTrigger(props.workflowId, rule.source)
}

async function handleToggle(rule: WorkflowTriggerSummary): Promise<void> {
  await store.setTriggerEnabled(props.workflowId, rule.source, !rule.enabled)
}

// ── 生命周期 ──────────────────────────────────────────────────────────────

onMounted(() => {
  if (props.workflowId) {
    void store.loadTriggers(props.workflowId)
  }
})

watch(() => props.workflowId, (id) => {
  if (id) {
    void store.loadTriggers(id)
    editing.value = false
    editingSource.value = null
  }
})
</script>

<style scoped lang="scss">
.workflow-trigger-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px 0;
}

.trigger-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.trigger-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0;
}

// ── 错误提示 ──────────────────────────────────────────────────────────────

.trigger-error {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, #ef4444 8%, transparent);
  color: #ef4444;
  font-size: 12px;
}

.trigger-error-dismiss {
  margin-left: auto;
  background: none;
  border: none;
  cursor: pointer;
  color: inherit;
  padding: 0;
  display: inline-flex;
  align-items: center;
}

// ── 规则列表 ──────────────────────────────────────────────────────────────

.trigger-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.trigger-rule {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--surface-glass);
  transition: opacity 0.15s;

  &.disabled {
    opacity: 0.5;
  }
}

.rule-main {
  display: flex;
  align-items: center;
  gap: 12px;
  flex: 1;
  min-width: 0;
}

.rule-source {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 80px;
}

.rule-source-icon {
  font-size: 12px;
  font-weight: 600;
  color: var(--accent-primary);
}

.rule-source-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-secondary);
}

.rule-pattern {
  flex: 1;
  min-width: 0;
}

.rule-mono {
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.rule-pattern-none {
  font-size: 11px;
  color: var(--text-muted);
}

.rule-depth {
  display: flex;
  align-items: center;
  gap: 4px;
}

.rule-depth-label {
  font-size: 10px;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.02em;
}

.rule-depth-value {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

.rule-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

// ── 启停开关 ──────────────────────────────────────────────────────────────

.rule-toggle {
  display: inline-flex;
  align-items: center;
  background: none;
  border: none;
  cursor: pointer;
  padding: 2px 0;

  &:disabled {
    cursor: not-allowed;
    opacity: 0.5;
  }
}

.rule-toggle-track {
  display: inline-block;
  width: 28px;
  height: 16px;
  border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--text-muted) 25%, transparent);
  position: relative;
  transition: background 0.2s;
}

.rule-toggle-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 12px;
  height: 12px;
  border-radius: 50%;
  background: var(--text-secondary);
  transition: transform 0.2s, background 0.2s;
}

.rule-toggle.on .rule-toggle-track {
  background: color-mix(in srgb, var(--accent-primary) 50%, transparent);
}

.rule-toggle.on .rule-toggle-thumb {
  transform: translateX(12px);
  background: var(--accent-primary);
}

// ── 规则按钮 ──────────────────────────────────────────────────────────────

.rule-btn {
  display: inline-flex;
  align-items: center;
  background: none;
  border: none;
  cursor: pointer;
  padding: 4px;
  color: var(--text-muted);
  transition: color 0.15s;

  &:hover:not(:disabled) {
    color: var(--text-secondary);
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.rule-btn-remove:hover:not(:disabled) {
  color: #ef4444;
}

// ── 空状态 ──────────────────────────────────────────────────────────────

.trigger-empty {
  padding: 16px 12px;
  text-align: center;
  font-size: 12px;
  color: var(--text-muted);
  border: 1px dashed var(--border-subtle);
  border-radius: var(--radius-sm);
}

// ── 表单 ──────────────────────────────────────────────────────────────────

.trigger-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--surface-glass);
}

.form-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.field-caption {
  font-size: 11px;
  font-weight: 500;
  color: var(--text-muted);
}

.source-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.source-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  font-weight: 500;
  padding: 4px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  cursor: pointer;
  transition: all 0.15s;
  background: var(--surface-glass);
  color: var(--text-secondary);

  &:hover:not(.disabled):not(:disabled) {
    border-color: color-mix(in srgb, var(--text-muted) 40%, transparent);
  }

  &.selected {
    background: color-mix(in srgb, var(--accent-primary) 12%, transparent);
    border-color: color-mix(in srgb, var(--accent-primary) 40%, transparent);
    color: var(--accent-primary);
  }

  &.disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  &:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
}

.source-chip-icon {
  font-size: 11px;
  font-weight: 600;
}

.form-input {
  font-size: 12px;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--surface-glass);
  color: var(--text-primary);
  outline: none;
  transition: border-color 0.15s;

  &:focus {
    border-color: var(--accent-primary);
  }
}

.form-input--mono {
  font-family: var(--font-mono, monospace);
}

.form-input--depth {
  width: 64px;
  text-align: center;
  appearance: textfield;
  -moz-appearance: textfield;

  &::-webkit-inner-spin-button,
  &::-webkit-outer-spin-button {
    appearance: none;
    -webkit-appearance: none;
    margin: 0;
  }
}

.field-hint {
  font-size: 10.5px;
  color: var(--text-muted);
  margin: 0;
}

// ── 按钮 ──────────────────────────────────────────────────────────────────

.form-actions {
  display: flex;
  gap: 6px;
}

.btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  font-weight: 500;
  padding: 5px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  cursor: pointer;
  transition: background 0.15s;
  background: var(--surface-glass);
  color: var(--text-secondary);

  &:hover:not(:disabled) {
    background: color-mix(in srgb, var(--text-muted) 8%, var(--surface-glass));
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.btn-primary {
  background: color-mix(in srgb, var(--accent-primary) 15%, transparent);
  border-color: color-mix(in srgb, var(--accent-primary) 30%, transparent);
  color: var(--accent-primary);

  &:hover:not(:disabled) {
    background: color-mix(in srgb, var(--accent-primary) 25%, transparent);
  }
}

.btn-secondary {
  background: var(--surface-glass);
  color: var(--text-secondary);
}

.btn-add {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11.5px;
  font-weight: 500;
  padding: 5px 12px;
  border-radius: var(--radius-sm);
  border: 1px dashed var(--border-subtle);
  cursor: pointer;
  transition: all 0.15s;
  background: none;
  color: var(--text-muted);

  &:hover:not(:disabled) {
    border-color: var(--accent-primary);
    color: var(--accent-primary);
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}
</style>
