<template>
  <div class="workflow-schedule-panel" data-testid="workflow-schedule-panel">
    <!-- 标题行 -->
    <div class="schedule-header">
      <h4 class="schedule-title">
        <Clock :size="14" aria-hidden="true" />
        <span>{{ t('team.workflowScheduleTitle') }}</span>
      </h4>
      <!-- 启停开关（仅已配置时显示） -->
      <button
        v-if="store.schedule"
        type="button"
        class="schedule-toggle"
        :class="{ on: store.schedule.enabled }"
        :disabled="store.scheduleLoading"
        :aria-pressed="store.schedule.enabled"
        data-testid="schedule-toggle"
        @click="handleToggle"
      >
        <span class="schedule-toggle-track">
          <span class="schedule-toggle-thumb" />
        </span>
        <span class="schedule-toggle-label">
          {{ store.schedule.enabled ? t('team.workflowScheduleEnabled') : t('team.workflowScheduleDisabled') }}
        </span>
      </button>
    </div>

    <!-- 错误提示 -->
    <div v-if="store.scheduleError" class="schedule-error" data-testid="schedule-error">
      <AlertCircle :size="13" aria-hidden="true" />
      <span>{{ t(store.scheduleError.i18nKey) }}</span>
      <button class="schedule-error-dismiss" @click="store.clearScheduleError()">
        <X :size="11" aria-hidden="true" />
      </button>
    </div>

    <!-- 未配置定时或编辑模式：展示创建/编辑表单 -->
    <div v-if="!store.schedule || editMode" class="schedule-form" data-testid="schedule-form">
      <!-- 频率选择 -->
      <div class="form-field">
        <label class="field-caption">{{ t('team.workflowScheduleFrequency') }}</label>
        <div class="chip-row" role="radiogroup" :aria-label="t('team.workflowScheduleFrequency')">
          <button
            v-for="opt in frequencyOptions"
            :key="opt.value"
            type="button"
            class="chip"
            role="radio"
            :aria-checked="form.frequency === opt.value"
            :tabindex="form.frequency === opt.value ? 0 : -1"
            :class="{ selected: form.frequency === opt.value }"
            @click="form.frequency = opt.value"
          >
            {{ opt.label }}
          </button>
        </div>
      </div>

      <!-- 自定义 cron -->
      <div v-if="form.frequency === 'custom'" class="form-field">
        <label class="field-caption">{{ t('team.workflowScheduleCustomCron') }}</label>
        <input
          v-model="form.customCron"
          type="text"
          class="form-input form-input--mono"
          placeholder="0 9 * * *"
          data-testid="schedule-cron-input"
        />
        <p v-if="cronDescription" class="field-hint">{{ cronDescription }}</p>
        <p v-if="!cronValid" class="field-error">{{ t('team.workflowScheduleInvalidCron') }}</p>
      </div>

      <!-- 时间选择（非自定义时显示） -->
      <div v-if="form.frequency !== 'custom'" class="form-field">
        <label class="field-caption">{{ t('team.workflowScheduleTime') }}</label>
        <div class="time-row">
          <input
            v-model="form.hour"
            type="number"
            class="form-input form-input--time"
            min="0"
            max="23"
            data-testid="schedule-hour"
          />
          <span class="time-sep">:</span>
          <input
            v-model="form.minute"
            type="number"
            class="form-input form-input--time"
            min="0"
            max="59"
            data-testid="schedule-minute"
          />
        </div>
      </div>

      <!-- 错过策略 -->
      <div class="form-field">
        <label class="field-caption">{{ t('team.workflowScheduleMissedPolicy') }}</label>
        <div class="chip-row" role="radiogroup" :aria-label="t('team.workflowScheduleMissedPolicy')">
          <button
            v-for="opt in missedPolicyOptions"
            :key="opt.value"
            type="button"
            class="chip"
            role="radio"
            :aria-checked="form.missedPolicy === opt.value"
            :tabindex="form.missedPolicy === opt.value ? 0 : -1"
            :class="{ selected: form.missedPolicy === opt.value }"
            @click="form.missedPolicy = opt.value"
          >
            {{ opt.label }}
          </button>
        </div>
        <p class="field-hint">{{ missedPolicyHint }}</p>
      </div>

      <!-- cron 预览 -->
      <div v-if="cronExpression" class="cron-preview" data-testid="cron-preview">
        <code class="cron-expr">{{ cronExpression }}</code>
        <span class="cron-desc" v-if="cronDescription">{{ cronDescription }}</span>
      </div>

      <!-- 操作按钮 -->
      <div class="form-actions">
        <button
          v-if="editMode"
          type="button"
          class="btn btn-secondary"
          :disabled="store.scheduleLoading"
          data-testid="schedule-cancel"
          @click="handleCancelEdit"
        >
          {{ t('team.workflowScheduleCancel') }}
        </button>
        <button
          type="button"
          class="btn btn-primary"
          :disabled="!canSave || store.scheduleLoading"
          data-testid="schedule-save"
          @click="handleSave"
        >
          {{ store.scheduleLoading ? t('team.workflowScheduleSaving') : (editMode ? t('team.workflowScheduleUpdate') : t('team.workflowScheduleSave')) }}
        </button>
      </div>
    </div>

    <!-- 已配置定时且非编辑模式：展示摘要 + 编辑/删除 -->
    <div v-else class="schedule-summary" data-testid="schedule-summary">
      <div class="summary-row">
        <div class="summary-item">
          <span class="summary-label">{{ t('team.workflowScheduleFrequency') }}</span>
          <span class="summary-value">{{ scheduleFrequencyLabel }}</span>
        </div>
        <div class="summary-item">
          <span class="summary-label">{{ t('team.workflowScheduleCron') }}</span>
          <code class="summary-mono">{{ store.schedule.cron }}</code>
        </div>
      </div>

      <div class="summary-row">
        <div class="summary-item">
          <span class="summary-label">{{ t('team.workflowScheduleMissedPolicy') }}</span>
          <span class="summary-value">{{ missedPolicyLabel }}</span>
        </div>
        <div class="summary-item" v-if="store.schedule.lastFiredAt">
          <span class="summary-label">{{ t('team.workflowScheduleLastFired') }}</span>
          <span class="summary-value">{{ formatTime(store.schedule.lastFiredAt) }}</span>
        </div>
      </div>

      <div class="summary-row" v-if="store.schedule.missedCount > 0">
        <div class="summary-item">
          <span class="summary-label">{{ t('team.workflowScheduleMissedCount') }}</span>
          <span class="summary-value missed-count">{{ store.schedule.missedCount }}</span>
        </div>
      </div>

      <!-- 操作按钮 -->
      <div class="form-actions">
        <button
          type="button"
          class="btn btn-secondary"
          :disabled="store.scheduleLoading"
          data-testid="schedule-edit"
          @click="handleEdit"
        >
          <Pencil :size="12" aria-hidden="true" />
          <span>{{ t('team.workflowScheduleEdit') }}</span>
        </button>
        <button
          type="button"
          class="btn btn-danger"
          :disabled="store.scheduleLoading"
          data-testid="schedule-remove"
          @click="handleRemove"
        >
          <Trash2 :size="12" aria-hidden="true" />
          <span>{{ t('team.workflowScheduleRemove') }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 工作流定时配置面板（PA-24 #153）。
 *
 * 参考 OpenBot RoutineSchedulePicker 的交互模式：
 * - 频率选择器：每天 / 工作日 / 每周一 / 每月 1 日 / 自定义 cron
 * - 时间选择器：HH:MM
 * - 错过策略：skip（跳过） / run-once（补跑一次）
 * - cron 预览：实时合成 cron 表达式与人类可读描述
 * - 启停开关：已配置时可暂停/恢复
 *
 * 与 NewCronTaskModal 共享同一套 cron 校验 IPC（api.cron.validate / describe），
 * 但不依赖 cron store — 面板自管校验状态，避免全局 store 污染。
 */
import { computed, onMounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle, Clock, Pencil, Trash2, X } from 'lucide-vue-next'
import { useWorkflowRunStore } from '@/stores/workflowRun'
import { api } from '@/services/electronAPI'
import type { WorkflowMissedPolicy } from '@/shared/channels/team'

const props = defineProps<{
  /** 工作流 ID。 */
  workflowId: string
}>()

const { t } = useI18n()
const store = useWorkflowRunStore()

// ── 表单状态 ──────────────────────────────────────────────────────────────

type Frequency = 'daily' | 'weekdays' | 'weekly' | 'monthly' | 'custom'

interface ScheduleForm {
  frequency: Frequency
  hour: string
  minute: string
  customCron: string
  missedPolicy: WorkflowMissedPolicy
}

const defaultForm = (): ScheduleForm => ({
  frequency: 'daily',
  hour: '09',
  minute: '00',
  customCron: '0 9 * * *',
  missedPolicy: 'skip',
})

const form = reactive<ScheduleForm>(defaultForm())

/** 编辑模式：已配置时点击「编辑」切换到表单 */
const editMode = ref(false)

const frequencyOptions = computed(() => [
  { value: 'daily' as const, label: t('team.workflowScheduleFreqDaily') },
  { value: 'weekdays' as const, label: t('team.workflowScheduleFreqWeekdays') },
  { value: 'weekly' as const, label: t('team.workflowScheduleFreqWeekly') },
  { value: 'monthly' as const, label: t('team.workflowScheduleFreqMonthly') },
  { value: 'custom' as const, label: t('team.workflowScheduleFreqCustom') },
])

const missedPolicyOptions = computed(() => [
  { value: 'skip' as const, label: t('team.workflowSchedulePolicySkip') },
  { value: 'run-once' as const, label: t('team.workflowSchedulePolicyRunOnce') },
])

const missedPolicyHint = computed(() => {
  if (form.missedPolicy === 'skip') return t('team.workflowSchedulePolicySkipHint')
  return t('team.workflowSchedulePolicyRunOnceHint')
})

const missedPolicyLabel = computed(() => {
  if (!store.schedule) return ''
  return store.schedule.missedPolicy === 'skip'
    ? t('team.workflowSchedulePolicySkip')
    : t('team.workflowSchedulePolicyRunOnce')
})

// ── Cron 合成与校验 ───────────────────────────────────────────────────────

function pad(n: string | number): string {
  return String(n).padStart(2, '0')
}

const cronExpression = computed(() => {
  if (form.frequency === 'custom') return form.customCron.trim()
  const h = pad(form.hour || '0')
  const m = pad(form.minute || '0')
  switch (form.frequency) {
    case 'weekdays': return `${m} ${h} * * 1-5`
    case 'weekly': return `${m} ${h} * * 1`
    case 'monthly': return `${m} ${h} 1 * *`
    default: return `${m} ${h} * * *`
  }
})

const cronValid = ref(true)
const cronDescription = ref('')

watch(cronExpression, async (expr) => {
  if (!expr) {
    cronValid.value = false
    cronDescription.value = ''
    return
  }
  try {
    const result = await api.cron.validate(expr)
    cronValid.value = result.valid
    cronDescription.value = result.valid
      ? await api.cron.describe(expr)
      : ''
  } catch {
    cronValid.value = false
    cronDescription.value = ''
  }
}, { immediate: true })

const canSave = computed(() => cronValid.value && !!cronExpression.value)

// ── 摘要标签 ──────────────────────────────────────────────────────────────

const scheduleFrequencyLabel = computed(() => {
  if (!store.schedule) return ''
  const cron = store.schedule.cron
  // 反解 cron 到频率标签
  const parts = cron.trim().split(/\s+/)
  if (parts.length !== 5) return cron
  const [, , dom, , dow] = parts
  if (dom === '*' && dow === '1-5') return t('team.workflowScheduleFreqWeekdays')
  if (dom === '*' && dow === '1') return t('team.workflowScheduleFreqWeekly')
  if (dom === '1' && dow === '*') return t('team.workflowScheduleFreqMonthly')
  if (dom === '*' && dow === '*') return t('team.workflowScheduleFreqDaily')
  return t('team.workflowScheduleFreqCustom')
})

// ── 操作 ──────────────────────────────────────────────────────────────────

async function handleSave(): Promise<void> {
  const ok = await store.setSchedule(
    props.workflowId,
    cronExpression.value,
    'UTC',
    form.missedPolicy,
  )
  if (ok) {
    editMode.value = false
  }
}

async function handleRemove(): Promise<void> {
  await store.removeSchedule(props.workflowId)
}

async function handleToggle(): Promise<void> {
  if (!store.schedule) return
  await store.setScheduleEnabled(props.workflowId, !store.schedule.enabled)
}

function handleEdit(): void {
  if (!store.schedule) return
  const cron = store.schedule.cron
  const parts = cron.trim().split(/\s+/)
  if (parts.length === 5) {
    const [m, h, dom, , dow] = parts
    form.minute = m.padStart(2, '0')
    form.hour = h.padStart(2, '0')
    if (dom === '*' && dow === '1-5') form.frequency = 'weekdays'
    else if (dom === '*' && dow === '1') form.frequency = 'weekly'
    else if (dom === '1' && dow === '*') form.frequency = 'monthly'
    else if (dom === '*' && dow === '*') form.frequency = 'daily'
    else {
      form.frequency = 'custom'
      form.customCron = cron
    }
  } else {
    form.frequency = 'custom'
    form.customCron = cron
  }
  form.missedPolicy = store.schedule.missedPolicy
  editMode.value = true
}

function handleCancelEdit(): void {
  editMode.value = false
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString()
  } catch {
    return iso
  }
}

// ── 生命周期 ──────────────────────────────────────────────────────────────

onMounted(() => {
  if (props.workflowId) {
    void store.loadSchedule(props.workflowId)
  }
})

watch(() => props.workflowId, (id) => {
  if (id) {
    void store.loadSchedule(id)
    editMode.value = false
  }
})
</script>

<style scoped lang="scss">
.workflow-schedule-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 12px 0;
}

.schedule-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.schedule-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  margin: 0;
}

// ── 启停开关 ──────────────────────────────────────────────────────────────

.schedule-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  background: none;
  border: none;
  cursor: pointer;
  padding: 2px 0;
  font-size: 11px;
  color: var(--text-muted);

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.schedule-toggle-track {
  display: inline-block;
  width: 32px;
  height: 18px;
  border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--text-muted) 25%, transparent);
  position: relative;
  transition: background 0.2s;
}

.schedule-toggle-thumb {
  position: absolute;
  top: 2px;
  left: 2px;
  width: 14px;
  height: 14px;
  border-radius: 50%;
  background: var(--text-secondary);
  transition: transform 0.2s, background 0.2s;
}

.schedule-toggle.on .schedule-toggle-track {
  background: color-mix(in srgb, var(--accent-primary) 50%, transparent);
}

.schedule-toggle.on .schedule-toggle-thumb {
  transform: translateX(14px);
  background: var(--accent-primary);
}

.schedule-toggle-label {
  font-size: 11px;
}

// ── 错误提示 ──────────────────────────────────────────────────────────────

.schedule-error {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, #ef4444 8%, transparent);
  color: #ef4444;
  font-size: 12px;
}

.schedule-error-dismiss {
  margin-left: auto;
  background: none;
  border: none;
  cursor: pointer;
  color: inherit;
  padding: 0;
  display: inline-flex;
  align-items: center;
}

// ── 表单 ──────────────────────────────────────────────────────────────────

.schedule-form {
  display: flex;
  flex-direction: column;
  gap: 12px;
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

.chip-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.chip {
  font-size: 11.5px;
  font-weight: 500;
  padding: 4px 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  cursor: pointer;
  transition: all 0.15s;
  background: var(--surface-glass);
  color: var(--text-secondary);

  &:hover {
    border-color: color-mix(in srgb, var(--text-muted) 40%, transparent);
  }

  &.selected {
    background: color-mix(in srgb, var(--accent-primary) 12%, transparent);
    border-color: color-mix(in srgb, var(--accent-primary) 40%, transparent);
    color: var(--accent-primary);
  }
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

.form-input--time {
  width: 48px;
  text-align: center;
  -moz-appearance: textfield;

  &::-webkit-inner-spin-button,
  &::-webkit-outer-spin-button {
    -webkit-appearance: none;
    margin: 0;
  }
}

.time-row {
  display: flex;
  align-items: center;
  gap: 4px;
}

.time-sep {
  font-size: 14px;
  color: var(--text-muted);
}

.field-hint {
  font-size: 10.5px;
  color: var(--text-muted);
  margin: 0;
}

.field-error {
  font-size: 10.5px;
  color: #ef4444;
  margin: 0;
}

// ── cron 预览 ─────────────────────────────────────────────────────────────

.cron-preview {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--text-muted) 6%, transparent);
}

.cron-expr {
  font-family: var(--font-mono, monospace);
  font-size: 11.5px;
  color: var(--accent-primary);
}

.cron-desc {
  font-size: 11px;
  color: var(--text-muted);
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

.btn-danger {
  color: #ef4444;
  border-color: color-mix(in srgb, #ef4444 30%, transparent);

  &:hover:not(:disabled) {
    background: color-mix(in srgb, #ef4444 10%, transparent);
  }
}

// ── 摘要 ──────────────────────────────────────────────────────────────────

.schedule-summary {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.summary-row {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
}

.summary-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.summary-label {
  font-size: 10px;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.02em;
}

.summary-value {
  font-size: 12px;
  color: var(--text-secondary);
}

.summary-mono {
  font-family: var(--font-mono, monospace);
  font-size: 11.5px;
  color: var(--text-secondary);
}

.missed-count {
  color: #f59e0b;
  font-weight: 600;
}
</style>
