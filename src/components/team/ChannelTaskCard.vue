<template>
  <div
    class="channel-task-card"
    :class="[`status-${task.status}`, `path-${task.path}`]"
    :data-testid="`channel-task-${task.id}`"
  >
    <!-- 任务头部：标题 + 状态徽标 -->
    <div class="task-header">
      <span class="task-title" dir="auto">{{ task.title }}</span>
      <span class="task-status-badge" :class="`badge-${task.status}`">
        {{ statusLabel }}
      </span>
    </div>

    <!-- 任务详情 -->
    <div class="task-body" dir="auto">{{ task.body }}</div>

    <!-- 任务底部：归属 + 路径 + 工单链接 -->
    <div class="task-footer">
      <span class="task-assignee">
        <User :size="12" aria-hidden="true" />
        <span>{{ assigneeName }}</span>
      </span>

      <!-- 分配路径标签 -->
      <span v-if="task.path === 'escalate'" class="task-path-badge path-escalate">
        {{ t('team.channelTaskPathEscalate') }}
      </span>
      <span v-else class="task-path-badge path-lightweight">
        {{ t('team.channelTaskPathLightweight') }}
      </span>

      <!-- 工单链接（仅 escalate 路径且有 ticketId 时显示） -->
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
  </div>
</template>

<script setup lang="ts">
/**
 * 频道任务卡（PA-20 #149）。
 *
 * 展示频道内任务的归属、状态与工单链接：
 * - 轻运行任务（path=lightweight）：不显示工单链接
 * - 升级 Router 任务（path=escalate）：有 ticketId 时可跳转工单
 * - 状态变化实时反映在卡片上
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { User, ExternalLink } from 'lucide-vue-next'
import { useTeamStore } from '@/stores/team'
import type { ChannelTaskSummary } from '@/shared/channels/team'

const props = defineProps<{
  task: ChannelTaskSummary
}>()

defineEmits<{
  'open-ticket': [ticketId: string]
}>()

const { t } = useI18n()
const teamStore = useTeamStore()

const assigneeName = computed(() => {
  if (props.task.assigneeId === 'router') {
    return t('team.routerName')
  }
  const tm = teamStore.teammateById(props.task.assigneeId)
  return tm?.name ?? props.task.assigneeId
})

const statusLabel = computed(() => {
  const map: Record<string, string> = {
    pending: t('team.channelTaskStatusPending'),
    assigned: t('team.channelTaskStatusAssigned'),
    running: t('team.channelTaskStatusRunning'),
    completed: t('team.channelTaskStatusCompleted'),
    failed: t('team.channelTaskStatusFailed'),
    cancelled: t('team.channelTaskStatusCancelled'),
  }
  return map[props.task.status] ?? props.task.status
})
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
  justify-content: space-between;
  gap: 8px;
}

.task-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.task-status-badge {
  flex-shrink: 0;
  font-size: 10.5px;
  font-weight: 500;
  padding: 2px 8px;
  border-radius: var(--radius-full);
  text-transform: uppercase;
  letter-spacing: 0.02em;
}

.badge-pending { background: color-mix(in srgb, var(--text-muted) 15%, transparent); color: var(--text-muted); }
.badge-assigned { background: color-mix(in srgb, var(--accent-primary) 12%, transparent); color: var(--accent-primary); }
.badge-running { background: color-mix(in srgb, var(--accent-primary) 15%, transparent); color: var(--accent-primary); }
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
  gap: 10px;
  font-size: 11px;
  color: var(--text-muted);
}

.task-assignee {
  display: inline-flex;
  align-items: center;
  gap: 4px;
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
</style>
