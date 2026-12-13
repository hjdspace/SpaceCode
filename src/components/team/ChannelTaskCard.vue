<template>
  <div
    class="channel-task-card"
    :class="[`state-${task.state}`, `path-${task.path}`]"
    :data-testid="`channel-task-${task.id}`"
  >
    <!-- 任务头部：所有者头像 + 标题 + 状态徽标 -->
    <div class="task-header">
      <span class="task-owner">
        <TeammateAvatar
          v-if="assignee"
          :seed="assignee.avatarSeed"
          :hue="assignee.avatarHue"
          :color="assignee.avatarColor"
          :url="assignee.avatarUrl"
          :shape="assignee.avatarShape"
          :face="assignee.avatarFace"
          :size="20"
          :label="assignee.name"
        />
        <User v-else :size="14" aria-hidden="true" />
      </span>
      <span class="task-title" dir="auto">{{ task.title }}</span>
      <span class="task-state-badge" :class="`badge-${task.state}`">
        {{ stateLabel }}
      </span>
    </div>

    <!-- 任务详情 -->
    <div class="task-body" dir="auto">{{ task.body }}</div>

    <!-- 任务底部：归属 + 路径 + 排队位置 + revision + 工单链接 -->
    <div class="task-footer">
      <span class="task-assignee">{{ assigneeName }}</span>

      <span v-if="task.path === 'escalate'" class="task-path-badge path-escalate">
        {{ t('team.channelTaskPathEscalate') }}
      </span>
      <span v-else class="task-path-badge path-lightweight">
        {{ t('team.channelTaskPathLightweight') }}
      </span>

      <span v-if="task.queuedPosition" class="task-meta" data-testid="task-queue-position">
        {{ t('team.channelTaskQueuePosition', { position: task.queuedPosition }) }}
      </span>
      <span v-if="task.revision > 0" class="task-meta">
        {{ t('team.channelTaskRevision', { revision: task.revision }) }}
      </span>

      <button
        v-if="task.ticketId"
        class="task-ticket-link"
        data-testid="task-ticket-link"
        @click="$emit('open-ticket', task.ticketId)"
      >
        <ExternalLink :size="11" aria-hidden="true" />
        <span>{{ t('team.channelTaskTicketLink') }}</span>
      </button>
    </div>

    <!-- 该任务执行会话的上下文用量（#166）：每个 member 单独算 -->
    <div
      v-if="contextUsage"
      class="task-context"
      :class="`level-${contextUsage.warningLevel}`"
      data-testid="channel-task-context"
    >
      <span class="task-context-label">Context</span>
      <span class="task-context-track">
        <span class="task-context-fill" :style="{ width: `${contextUsage.percentage}%` }" />
      </span>
      <span class="task-context-value">{{ contextUsage.percentage }}%</span>
      <span v-if="contextUsage.label" class="task-context-state">{{ contextUsage.label }}</span>
    </div>

    <!-- 生命周期动作：放在任务卡上，不占顶部工具栏 -->
    <div v-if="actions.length > 0 || canReassign" class="task-actions">
      <button
        v-for="action in actions"
        :key="action"
        class="task-action"
        :class="`action-${action}`"
        :data-testid="`task-action-${action}`"
        @click="$emit('action', action, task)"
      >
        {{ actionLabel(action) }}
      </button>

      <template v-if="canReassign">
        <select v-model="reassignTarget" class="task-reassign-select" data-testid="task-reassign-select">
          <option value="" disabled>{{ t('team.channelTaskReassignPlaceholder') }}</option>
          <option v-for="member in members" :key="member.id" :value="member.id">
            {{ member.name }}
          </option>
        </select>
        <button
          class="task-action"
          :disabled="!reassignTarget"
          data-testid="task-action-reassign"
          @click="submitReassign"
        >
          {{ t('team.channelTaskActionReassign') }}
        </button>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 频道任务卡（PA-20 #149 / #164）。
 *
 * 展示任务的所有者、状态、路径、排队位置与 revision；
 * 停止 / 恢复 / 改派 / 归档等动作挂在卡片上，由主进程幂等执行。
 */
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { User, ExternalLink } from 'lucide-vue-next'
import { useTeamStore } from '@/stores/team'
import { useContextUsageStore } from '@/stores/contextUsage'
import type { ChannelTaskAction, ChannelTaskSummary } from '@/shared/channels/team'
import TeammateAvatar from './TeammateAvatar.vue'

const props = defineProps<{
  task: ChannelTaskSummary
  /** 可改派成员（频道内的 agent 队友）。 */
  members?: { id: string; name: string }[]
}>()

const emit = defineEmits<{
  'open-ticket': [ticketId: string]
  action: [action: ChannelTaskAction, task: ChannelTaskSummary, assigneeId?: string]
}>()

const { t } = useI18n()
const teamStore = useTeamStore()
const contextUsageStore = useContextUsageStore()
const reassignTarget = ref('')

/** 任务独占的执行会话用量；主进程没有记录时不显示（不拿估算值冒充）。 */
const contextUsage = computed(() => {
  const sessionId = props.task.executionSessionId
  if (!sessionId) return null
  const state = contextUsageStore.getRuntimeState(sessionId)
  if (!state) return null
  const percentage = state.percentage
  const warningLevel =
    percentage >= 90 ? 'blocking'
      : percentage >= 80 ? 'error'
        : percentage >= 70 ? 'warn'
          : 'ok'
  const label = state.compaction.status === 'running'
    ? t('contextUsage.compactionRunning')
    : state.compaction.status === 'stopped'
      ? t('contextUsage.compactionStopped')
      : state.compaction.status === 'ineffective'
        ? t('contextUsage.compactionIneffective')
        : ''
  return { percentage, warningLevel, label }
})

const assignee = computed(() =>
  props.task.assigneeId === 'router'
    ? undefined
    : teamStore.teammateById(props.task.assigneeId),
)

const assigneeName = computed(() => {
  if (props.task.assigneeId === 'router') return t('team.routerName')
  return assignee.value?.name ?? props.task.assigneeId
})

const stateLabel = computed(() => {
  const map: Record<ChannelTaskSummary['state'], string> = {
    queued: t('team.channelTaskStatusQueued'),
    running: t('team.channelTaskStatusRunning'),
    waiting: t('team.channelTaskStatusWaiting'),
    paused: t('team.channelTaskStatusPaused'),
    completed: t('team.channelTaskStatusCompleted'),
    failed: t('team.channelTaskStatusFailed'),
    cancelled: t('team.channelTaskStatusCancelled'),
  }
  return map[props.task.state] ?? props.task.state
})

/** 按状态给出可用动作；取消与归档是大多数状态的共同出口。 */
const actions = computed<ChannelTaskAction[]>(() => {
  switch (props.task.state) {
    case 'queued':
      return ['stop', 'cancel']
    case 'running':
    case 'waiting':
      return ['stop', 'cancel']
    case 'paused':
    case 'failed':
      return ['resume', 'cancel', 'archive']
    case 'completed':
    case 'cancelled':
      return props.task.archivedAt === null ? ['archive'] : ['restore']
    default:
      return []
  }
})

const canReassign = computed(() =>
  (props.members?.length ?? 0) > 0 &&
  ['queued', 'running', 'waiting', 'paused', 'failed'].includes(props.task.state),
)

function actionLabel(action: ChannelTaskAction): string {
  const map: Record<ChannelTaskAction, string> = {
    stop: t('team.channelTaskActionStop'),
    resume: t('team.channelTaskActionResume'),
    reassign: t('team.channelTaskActionReassign'),
    cancel: t('team.channelTaskActionCancel'),
    archive: t('team.channelTaskActionArchive'),
    restore: t('team.channelTaskActionRestore'),
  }
  return map[action]
}

function submitReassign() {
  if (!reassignTarget.value) return
  const target = reassignTarget.value
  reassignTarget.value = ''
  // 组件只负责发动作；所有者校验与额度由主进程裁决。
  emit('action', 'reassign', props.task, target)
}
</script>

<style scoped lang="scss">
.channel-task-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px 14px;
  margin: 4px 0;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--surface-glass);
  transition: border-color 0.15s;

  &:hover {
    border-color: var(--border-medium, var(--border-subtle));
  }
}

.task-header {
  display: flex;
  align-items: center;
  gap: 7px;
}

.task-owner {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
}

.task-title {
  flex: 1;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-state-badge {
  flex-shrink: 0;
  font-size: 10.5px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: var(--radius-full);
  text-transform: uppercase;
  letter-spacing: 0.02em;
}

.badge-queued { background: color-mix(in srgb, var(--text-muted) 12%, transparent); color: var(--text-secondary); }
.badge-running { background: color-mix(in srgb, var(--accent-primary) 15%, transparent); color: var(--accent-primary); }
.badge-waiting { background: color-mix(in srgb, #f59e0b 15%, transparent); color: #b45309; }
.badge-paused { background: color-mix(in srgb, #6366f1 12%, transparent); color: #6366f1; }
.badge-completed { background: color-mix(in srgb, #22c55e 12%, transparent); color: #22c55e; }
.badge-failed { background: color-mix(in srgb, #ef4444 12%, transparent); color: #ef4444; }
.badge-cancelled { background: color-mix(in srgb, var(--text-muted) 10%, transparent); color: var(--text-muted); }

.task-body {
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
  overflow: hidden;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
}

.task-footer {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 11px;
  color: var(--text-muted);
}

.task-assignee {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--text-secondary);
}

.task-meta {
  font-variant-numeric: tabular-nums;
}

.task-path-badge {
  font-size: 10px;
  padding: 1px 6px;
  border-radius: var(--radius-sm);
  text-transform: uppercase;
  letter-spacing: 0.02em;
}

.path-lightweight {
  background: color-mix(in srgb, var(--text-muted) 8%, transparent);
  color: var(--text-muted);
}

.path-escalate {
  background: color-mix(in srgb, var(--accent-primary) 10%, transparent);
  color: var(--accent-primary);
}

.task-ticket-link {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin-left: auto;
  font-size: 10.5px;
  color: var(--accent-primary);
  background: none;
  border: none;
  cursor: pointer;
  padding: 0;

  &:hover {
    text-decoration: underline;
  }
}

.task-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding-top: 2px;
}

.task-context {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 10.5px;
  color: var(--text-muted);
}

.task-context-label {
  letter-spacing: 0.02em;
}

.task-context-track {
  flex: 1;
  max-width: 120px;
  height: 4px;
  border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--text-muted) 18%, transparent);
  overflow: hidden;
}

.task-context-fill {
  display: block;
  height: 100%;
  background: var(--accent-secondary);
  transition: width 0.2s ease;
}

.task-context-value {
  font-variant-numeric: tabular-nums;
  color: var(--text-secondary);
}

.task-context-state {
  padding: 1px 6px;
  border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--accent-secondary) 14%, transparent);
}

.task-context.level-warn {
  .task-context-fill { background: var(--warning); }
  .task-context-value { color: var(--warning); }
}

.task-context.level-error,
.task-context.level-blocking {
  .task-context-fill { background: var(--error); }
  .task-context-value { color: var(--error); }
}

.task-action {
  padding: 2px 9px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-full);
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  cursor: pointer;

  &:hover:not(:disabled) {
    color: var(--text-primary);
    border-color: var(--border-medium, var(--border-subtle));
  }

  &:disabled {
    opacity: 0.5;
    cursor: default;
  }
}

.action-cancel,
.action-stop {
  color: #ef4444;
}

.task-reassign-select {
  max-width: 160px;
  padding: 2px 6px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  color: var(--text-primary);
  font-size: 11px;
}
</style>
