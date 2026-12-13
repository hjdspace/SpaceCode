<template>
  <form class="workflow-editor" data-testid="workflow-editor" @submit.prevent="handleSubmit">
    <div class="editor-header">
      <h3 class="editor-title">
        {{ workflow ? t('team.workflowEdit') : t('team.workflowCreate') }}
      </h3>
    </div>

    <!-- 名称 -->
    <label class="field">
      <span class="field-label">{{ t('team.workflowEditorName') }}</span>
      <input
        v-model="name"
        class="field-input"
        type="text"
        :placeholder="t('team.workflowNamePlaceholder')"
        data-testid="workflow-name-input"
      />
    </label>

    <!-- 线性步骤列表 -->
    <div class="step-list" data-testid="workflow-step-list">
      <div
        v-for="(step, index) in steps"
        :key="step.key"
        class="step-card"
        :class="`kind-${step.kind}`"
        :data-testid="`workflow-step-${index}`"
      >
        <div class="step-card-header">
          <span class="step-index">{{ index + 1 }}</span>
          <span class="step-kind-badge" :class="`kind-${step.kind}`">
            {{ step.kind === 'approval' ? t('team.workflowStepKindApproval') : t('team.workflowStepKindTeammate') }}
          </span>
          <div class="step-actions">
            <button
              type="button"
              class="icon-btn"
              :title="t('team.workflowMoveStepUp')"
              :disabled="index === 0"
              data-testid="workflow-step-up"
              @click="moveStep(index, -1)"
            >
              <ArrowUp :size="12" aria-hidden="true" />
            </button>
            <button
              type="button"
              class="icon-btn"
              :title="t('team.workflowMoveStepDown')"
              :disabled="index === steps.length - 1"
              data-testid="workflow-step-down"
              @click="moveStep(index, 1)"
            >
              <ArrowDown :size="12" aria-hidden="true" />
            </button>
            <button
              type="button"
              class="icon-btn danger"
              :title="t('team.workflowStepRemove')"
              data-testid="workflow-step-remove"
              @click="removeStep(index)"
            >
              <Trash2 :size="12" aria-hidden="true" />
            </button>
          </div>
        </div>

        <!-- 队友选择（审批步骤不需要） -->
        <label v-if="step.kind === 'teammate'" class="field">
          <span class="field-label">{{ t('team.workflowStepTeammate') }}</span>
          <SearchableSelect
            :model-value="step.teammateId"
            :options="[{ id: '', name: t('team.workflowStepTeammatePlaceholder') }, ...teammates]"
            :placeholder="t('team.workflowStepTeammatePlaceholder')"
            :search-placeholder="t('team.workflowSelectSearch')"
            data-testid="workflow-step-teammate"
            @update:model-value="step.teammateId = $event"
          />
        </label>

        <!-- 指令 / 审批提示 -->
        <label class="field">
          <span class="field-label">{{ t('team.workflowStepInstruction') }}</span>
          <textarea
            v-model="step.instruction"
            class="field-input field-textarea"
            rows="3"
            :placeholder="t('team.workflowStepInstructionPlaceholder')"
            data-testid="workflow-step-instruction"
          />
        </label>
      </div>

      <p v-if="steps.length === 0" class="step-empty">{{ t('team.workflowStepEmpty') }}</p>
    </div>

    <!-- 添加步骤 -->
    <div class="add-step-row">
      <button type="button" class="add-step-btn" data-testid="workflow-add-teammate-step" @click="addStep('teammate')">
        <Plus :size="13" aria-hidden="true" />
        <span>{{ t('team.workflowAddStep') }}</span>
      </button>
      <button type="button" class="add-step-btn" data-testid="workflow-add-approval-step" @click="addStep('approval')">
        <ShieldCheck :size="13" aria-hidden="true" />
        <span>{{ t('team.workflowStepAddApproval') }}</span>
      </button>
    </div>

    <p v-if="validationHint" class="editor-hint" data-testid="workflow-editor-hint">
      {{ validationHint }}
    </p>
    <p v-if="store.lastError" class="editor-error">
      {{ t(store.lastError.i18nKey) }}
    </p>

    <div class="editor-footer">
      <button type="button" class="btn secondary" data-testid="workflow-editor-cancel" @click="$emit('cancel')">
        {{ t('team.workflowCancel') }}
      </button>
      <button
        type="submit"
        class="btn primary"
        :disabled="!canSave || store.loading"
        data-testid="workflow-editor-save"
      >
        {{ store.loading ? t('team.workflowSaving') : t('team.workflowSave') }}
      </button>
    </div>
  </form>
</template>

<script setup lang="ts">
/**
 * 工作流线性步骤编辑器（#163）。
 *
 * 只做「加/删步骤、选队友、写指令、插入审批」—— 不做画布。
 * 保存即生效：保存成功后立即可以手动运行。
 */
import { computed, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowDown, ArrowUp, Plus, ShieldCheck, Trash2 } from 'lucide-vue-next'
import SearchableSelect from '@/components/settings/SearchableSelect.vue'
import { useTeamStore } from '@/stores/team'
import { useTeamWorkflowStore } from '@/stores/teamWorkflow'
import type { WorkflowStepDraft, WorkflowSummary } from '@/shared/channels/team'

const props = defineProps<{
  workflow?: WorkflowSummary | null
  initialName?: string
  initialSteps?: WorkflowStepDraft[]
}>()

const emit = defineEmits<{
  saved: [workflow: WorkflowSummary]
  cancel: []
}>()

const { t } = useI18n()
const teamStore = useTeamStore()
const store = useTeamWorkflowStore()

interface EditorStep {
  key: number
  kind: 'teammate' | 'approval'
  teammateId: string
  instruction: string
}

let nextKey = 1
const name = ref('')
const steps = reactive<EditorStep[]>([])

function resetFromWorkflow(workflow: WorkflowSummary | null | undefined): void {
  name.value = workflow?.name ?? props.initialName ?? ''
  steps.splice(0, steps.length)
  const initialSteps = workflow?.steps ?? props.initialSteps ?? []
  for (const step of initialSteps) {
    steps.push({
      key: nextKey++,
      kind: step.kind,
      teammateId: step.teammateId ?? '',
      instruction: step.instruction,
    })
  }
}

watch(() => props.workflow, (workflow) => resetFromWorkflow(workflow), { immediate: true })

const teammates = computed(() => teamStore.teammates.filter((teammate) => teammate.archivedAt === null))

function addStep(kind: 'teammate' | 'approval'): void {
  steps.push({
    key: nextKey++,
    kind,
    teammateId: kind === 'teammate' ? (teammates.value[0]?.id ?? '') : '',
    instruction: '',
  })
}

function removeStep(index: number): void {
  steps.splice(index, 1)
}

function moveStep(index: number, delta: number): void {
  const target = index + delta
  if (target < 0 || target >= steps.length) return
  const [step] = steps.splice(index, 1)
  steps.splice(target, 0, step)
}

/** 保存前的本地校验：返回空串表示通过。 */
const validationHint = computed(() => {
  if (!name.value.trim()) return t('team.workflowNameRequired')
  if (steps.length === 0) return t('team.workflowStepRequired')
  for (const step of steps) {
    if (!step.instruction.trim()) return t('team.workflowStepInstructionRequired')
    if (step.kind === 'teammate' && !step.teammateId) return t('team.workflowStepTeammateRequired')
  }
  return ''
})

const canSave = computed(() => validationHint.value === '')

function toDrafts(): WorkflowStepDraft[] {
  return steps.map((step) => ({
    kind: step.kind,
    ...(step.kind === 'teammate' ? { teammateId: step.teammateId } : {}),
    instruction: step.instruction.trim(),
  }))
}

async function handleSubmit(): Promise<void> {
  if (!canSave.value) return
  const drafts = toDrafts()
  if (props.workflow) {
    const updated = await store.update(props.workflow.id, { name: name.value.trim(), steps: drafts })
    if (updated) emit('saved', updated)
    return
  }
  const created = await store.create(name.value.trim(), drafts)
  if (created) emit('saved', created)
}

void teamStore.ensureLoaded()
</script>

<style scoped lang="scss">
.workflow-editor {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.editor-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--text-primary);
}

.field {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.field-label {
  font-size: 11.5px;
  color: var(--text-muted);
}

.field-input {
  width: 100%;
  box-sizing: border-box;
  padding: 6px 9px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--surface-glass);
  color: var(--text-primary);
  font: inherit;
  font-size: 12.5px;

  &:focus {
    outline: none;
    border-color: var(--accent-primary);
  }
}

.field :deep(.searchable-select .select-trigger) {
  min-height: 34px;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-primary);
}

.field-textarea {
  resize: vertical;
  min-height: 64px;
}

.step-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.step-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--surface-glass) 60%, transparent);

  &.kind-approval {
    border-style: dashed;
  }
}

.step-card-header {
  display: flex;
  align-items: center;
  gap: 8px;
}

.step-index {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: var(--radius-full);
  background: var(--surface-glass-active);
  color: var(--text-secondary);
  font-size: 10.5px;
  font-weight: 600;
}

.step-kind-badge {
  font-size: 10.5px;
  padding: 1px 7px;
  border-radius: var(--radius-full);
  color: var(--text-secondary);
  background: color-mix(in srgb, var(--text-muted) 12%, transparent);

  &.kind-approval {
    color: #f59e0b;
    background: color-mix(in srgb, #f59e0b 12%, transparent);
  }
}

.step-actions {
  margin-left: auto;
  display: flex;
  gap: 2px;
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;

  &:hover:not(:disabled) {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  &:disabled {
    opacity: 0.35;
    cursor: not-allowed;
  }

  &.danger:hover:not(:disabled) {
    color: #ef4444;
  }
}

.step-empty {
  margin: 0;
  padding: 16px;
  text-align: center;
  color: var(--text-muted);
  font-size: 12px;
  border: 1px dashed var(--border-subtle);
  border-radius: var(--radius-md);
}

.add-step-row {
  display: flex;
  gap: 8px;
}

.add-step-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border: 1px dashed var(--border-subtle);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;

  &:hover {
    border-color: var(--accent-primary);
    color: var(--text-primary);
  }
}

.editor-hint {
  margin: 0;
  font-size: 11.5px;
  color: #f59e0b;
}

.editor-error {
  margin: 0;
  font-size: 11.5px;
  color: #ef4444;
}

.editor-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}

.btn {
  padding: 5px 14px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--surface-glass);
  color: var(--text-secondary);
  font: inherit;
  font-size: 12px;
  cursor: pointer;

  &.primary {
    background: var(--accent-primary);
    border-color: var(--accent-primary);
    color: var(--text-on-accent, #fff);
  }

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}
</style>
