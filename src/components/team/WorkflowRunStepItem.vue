<template>
  <div
    class="run-step-item"
    :class="[`state-${step.state}`, `kind-${step.kind}`]"
    :data-testid="`run-step-${step.position}`"
  >
    <!-- 步骤头部：位置 + 类型 + 状态 + 耗时 -->
    <div class="step-header">
      <span class="step-position">{{ step.position + 1 }}</span>
      <span class="step-kind-badge" :class="`kind-${step.kind}`">
        <component :is="step.kind === 'approval' ? ShieldCheck : User" :size="11" aria-hidden="true" />
        <span>{{ step.kind === 'approval' ? t('team.workflowStepKindApproval') : t('team.workflowStepKindTeammate') }}</span>
      </span>
      <span class="step-status-badge" :class="`badge-${step.state}`">
        {{ statusLabel }}
      </span>
      <span v-if="duration" class="step-duration">
        <Clock :size="11" aria-hidden="true" />
        <span>{{ duration }}</span>
      </span>
    </div>

    <!-- 步骤指令 -->
    <div class="step-instruction" dir="auto">{{ step.instruction }}</div>

    <!-- 队友信息 -->
    <div v-if="step.kind === 'teammate' && step.teammateId" class="step-teammate">
      <User :size="11" aria-hidden="true" />
      <span>{{ teammateName }}</span>
    </div>

    <!-- 展开切换（有产出或失败原因时显示） -->
    <button
      v-if="hasExpandable"
      class="step-toggle"
      data-testid="step-toggle"
      @click="expanded = !expanded"
    >
      <ChevronDown :size="12" aria-hidden="true" :class="{ rotated: expanded }" />
      <span>{{ expanded ? t('team.workflowRunStepCollapse') : t('team.workflowRunStepExpand') }}</span>
    </button>

    <!-- 展开内容 -->
    <div v-if="expanded" class="step-expanded">
      <!-- 产出摘要 -->
      <div v-if="step.outputSummary" class="step-output-summary">
        <div class="step-label">{{ t('team.workflowRunStepOutput') }}</div>
        <div class="step-output-text" dir="auto">{{ step.outputSummary }}</div>
      </div>
      <!-- 产出引用 -->
      <div v-if="step.outputRef" class="step-output-ref">
        <div class="step-label">{{ t('team.workflowRunStepOutputRef') }}</div>
        <div class="step-ref-row">
          <code class="step-ref-value">{{ step.outputRef }}</code>
          <button
            v-if="canRevealRef"
            class="step-ref-open"
            type="button"
            :title="t('artifacts.reveal')"
            :aria-label="t('artifacts.reveal')"
            data-testid="workflow-step-ref-open"
            @click="revealRef"
          >
            <FolderOpen :size="12" aria-hidden="true" />
          </button>
        </div>
      </div>
      <!-- 失败原因 -->
      <div v-if="step.failReason" class="step-fail-reason">
        <div class="step-label">{{ t('team.workflowRunStepFailReason') }}</div>
        <div class="step-fail-text" dir="auto">{{ step.failReason }}</div>
      </div>
      <!-- 审批回答 -->
      <div v-if="step.approvalResponse" class="step-approval-response">
        <div class="step-label">{{ t('team.workflowRunStepApprovalResponse') }}</div>
        <div class="step-approval-text" dir="auto">{{ step.approvalResponse }}</div>
      </div>
    </div>

    <!-- 审批操作（awaiting_approval 状态时显示） -->
    <div
      v-if="step.state === 'awaiting_approval'"
      class="step-approval-actions"
      data-testid="step-approval-actions"
    >
      <textarea
        v-model="approvalNote"
        class="approval-note-input"
        :placeholder="t('team.workflowRunApprovalNotePlaceholder')"
        rows="2"
      />
      <div class="approval-buttons">
        <button
          class="approval-btn approve"
          :disabled="loading"
          data-testid="approval-approve"
          @click="$emit('approve', 'approved', approvalNote || undefined)"
        >
          <Check :size="12" aria-hidden="true" />
          <span>{{ t('team.workflowRunApprove') }}</span>
        </button>
        <button
          class="approval-btn reject"
          :disabled="loading"
          data-testid="approval-reject"
          @click="$emit('approve', 'rejected', approvalNote || undefined)"
        >
          <X :size="12" aria-hidden="true" />
          <span>{{ t('team.workflowRunReject') }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 工作流运行步骤卡片（PA-23 #152）。
 *
 * 展示单个步骤的状态、耗时、产出引用与摘要：
 * - 审批步骤在 awaiting_approval 状态时显示批准/拒绝操作
 * - 有产出的步骤可展开查看摘要与引用
 * - 失败步骤可展开查看失败原因
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Check,
  ChevronDown,
  Clock,
  FolderOpen,
  ShieldCheck,
  User,
  X,
} from 'lucide-vue-next'
import { useTeamStore } from '@/stores/team'
import { api } from '@/services/electronAPI'
import type { WorkflowRunStepSummary } from '@/shared/channels/team'

const props = defineProps<{
  step: WorkflowRunStepSummary
  loading?: boolean
}>()

defineEmits<{
  approve: [response: 'approved' | 'rejected', note?: string]
}>()

const { t } = useI18n()
const teamStore = useTeamStore()

const expanded = ref(false)
const approvalNote = ref('')

const teammateName = computed(() => {
  if (!props.step.teammateId) return ''
  if (props.step.teammateId === 'router') return t('team.routerName')
  const tm = teamStore.teammateById(props.step.teammateId)
  return tm?.name ?? props.step.teammateId
})

const statusLabel = computed(() => {
  const map: Record<string, string> = {
    pending: t('team.workflowRunStepPending'),
    running: t('team.workflowRunStepRunning'),
    completed: t('team.workflowRunStepCompleted'),
    failed: t('team.workflowRunStepFailed'),
    skipped: t('team.workflowRunStepSkipped'),
    awaiting_approval: t('team.workflowRunStepAwaitingApproval'),
    approved: t('team.workflowRunStepApproved'),
    rejected: t('team.workflowRunStepRejected'),
  }
  return map[props.step.state] ?? props.step.state
})

const hasExpandable = computed(() => {
  return !!(
    props.step.outputSummary ||
    props.step.outputRef ||
    props.step.failReason ||
    props.step.approvalResponse
  )
})

/** 产出引用是绝对路径时才提供「在文件夹中显示」（ref:// 等非文件引用不处理）。 */
const canRevealRef = computed(() =>
  typeof props.step.outputRef === 'string'
  && /^(?:[a-zA-Z]:[\\/]|\/)/.test(props.step.outputRef))

async function revealRef(): Promise<void> {
  if (!props.step.outputRef) return
  try {
    await api.artifacts.reveal(props.step.outputRef)
  } catch (err) {
    console.warn('[workflow] reveal output ref failed:', err)
  }
}

const duration = computed(() => {
  if (!props.step.startedAt || !props.step.endedAt) return null
  const ms = new Date(props.step.endedAt).getTime() - new Date(props.step.startedAt).getTime()
  if (ms < 0) return null
  if (ms < 1000) return `${ms}ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`
  const min = Math.floor(ms / 60_000)
  const sec = Math.floor((ms % 60_000) / 1000)
  return `${min}m ${sec}s`
})
</script>

<style scoped lang="scss">
.run-step-item {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 14px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--surface-glass);
  transition: border-color 0.15s;

  &:hover {
    border-color: var(--border-medium, var(--border-subtle));
  }
}

.state-running {
  border-color: color-mix(in srgb, var(--accent-primary) 40%, transparent);
}

.state-failed,
.state-rejected {
  border-color: color-mix(in srgb, #ef4444 40%, transparent);
}

.state-awaiting_approval {
  border-color: color-mix(in srgb, #f59e0b 40%, transparent);
  background: color-mix(in srgb, #f59e0b 5%, var(--surface-glass));
}

.step-header {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.step-position {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-full);
  font-size: 11px;
  font-weight: 600;
  background: color-mix(in srgb, var(--text-muted) 15%, transparent);
  color: var(--text-secondary);
  flex-shrink: 0;
}

.step-kind-badge {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.5px;
  padding: 2px 6px;
  border-radius: var(--radius-sm);
  font-weight: 500;
}

.kind-teammate {
  background: color-mix(in srgb, var(--accent-primary) 10%, transparent);
  color: var(--accent-primary);
}

.kind-approval {
  background: color-mix(in srgb, #f59e0b 10%, transparent);
  color: #f59e0b;
}

.step-status-badge {
  flex-shrink: 0;
  font-size: 10.5px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: var(--radius-full);
  text-transform: uppercase;
  letter-spacing: 0.02em;
}

.badge-pending { background: color-mix(in srgb, var(--text-muted) 15%, transparent); color: var(--text-muted); }
.badge-running { background: color-mix(in srgb, var(--accent-primary) 15%, transparent); color: var(--accent-primary); }
.badge-completed { background: color-mix(in srgb, #22c55e 12%, transparent); color: #22c55e; }
.badge-failed { background: color-mix(in srgb, #ef4444 12%, transparent); color: #ef4444; }
.badge-skipped { background: color-mix(in srgb, var(--text-muted) 10%, transparent); color: var(--text-muted); }
.badge-awaiting_approval { background: color-mix(in srgb, #f59e0b 15%, transparent); color: #f59e0b; }
.badge-approved { background: color-mix(in srgb, #22c55e 12%, transparent); color: #22c55e; }
.badge-rejected { background: color-mix(in srgb, #ef4444 12%, transparent); color: #ef4444; }

.step-duration {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  font-size: 10.5px;
  color: var(--text-muted);
  margin-left: auto;
}

.step-instruction {
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--text-primary);
}

.step-teammate {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--text-muted);
}

.step-toggle {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 11px;
  color: var(--accent-primary);
  background: none;
  border: none;
  cursor: pointer;
  padding: 0;

  &:hover {
    text-decoration: underline;
  }
}

.step-toggle .rotated {
  transform: rotate(180deg);
}

.step-expanded {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 4px;
  border-top: 1px solid var(--border-subtle);
}

.step-label {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.02em;
  margin-bottom: 2px;
}

.step-output-text {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-primary);
  white-space: pre-wrap;
  word-break: break-word;
}

.step-output-ref {
  .step-ref-row {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .step-ref-value {
    flex: 1;
    min-width: 0;
    display: block;
    font-size: 11px;
    font-family: var(--font-mono, monospace);
    color: var(--text-secondary);
    background: color-mix(in srgb, var(--text-muted) 8%, transparent);
    padding: 4px 8px;
    border-radius: var(--radius-sm);
    word-break: break-all;
  }

  .step-ref-open {
    flex-shrink: 0;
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

    &:hover {
      background: var(--surface-glass-hover);
      color: var(--text-primary);
    }
  }
}

.step-fail-text {
  font-size: 12px;
  line-height: 1.5;
  color: #ef4444;
}

.step-approval-text {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.step-approval-actions {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding-top: 6px;
  border-top: 1px solid var(--border-subtle);
}

.approval-note-input {
  width: 100%;
  font-size: 12px;
  font-family: inherit;
  color: var(--text-primary);
  background: var(--bg-input, var(--surface-glass));
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  padding: 6px 8px;
  resize: vertical;
  min-height: 32px;

  &:focus {
    outline: none;
    border-color: var(--accent-primary);
  }
}

.approval-buttons {
  display: flex;
  gap: 8px;
}

.approval-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  font-weight: 500;
  padding: 5px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid transparent;
  cursor: pointer;
  transition: background 0.15s;

  &:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }
}

.approval-btn.approve {
  background: color-mix(in srgb, #22c55e 15%, transparent);
  color: #22c55e;

  &:hover:not(:disabled) {
    background: color-mix(in srgb, #22c55e 25%, transparent);
  }
}

.approval-btn.reject {
  background: color-mix(in srgb, #ef4444 12%, transparent);
  color: #ef4444;

  &:hover:not(:disabled) {
    background: color-mix(in srgb, #ef4444 22%, transparent);
  }
}
</style>
