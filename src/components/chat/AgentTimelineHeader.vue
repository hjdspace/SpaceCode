<template>
  <div class="timeline-header">
    <div class="timeline-avatar">
      <Bot :size="16" />
    </div>
    <span class="timeline-agent-name">{{ t('timeline.agent') }}</span>
    <span class="timeline-status-badge" :class="overallStatus">
      <Loader2 v-if="overallStatus === 'running'" :size="10" class="spin-icon" />
      {{ statusLabel }}
    </span>
    <!-- 用时计时器（IM 模式的计时由外层 typing 承担，不在每条气泡上挂秒表） -->
    <div class="timeline-timer" :class="overallStatus">
      <Clock :size="12" class="timer-icon" />
      <span class="timer-value">{{ timerText }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { Bot, Clock, Loader2 } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'

// 时间线头部：角色头像、整体状态徽章与回合计时。
defineProps<{
  overallStatus: 'running' | 'error' | 'completed'
  statusLabel: string
  timerText: string
}>()

const { t } = useI18n()
</script>

<style lang="scss" scoped>
.timeline-header {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 12px;
}

.timeline-avatar {
  width: 28px;
  height: 28px;
  border-radius: var(--radius-md);
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--surface-glass);
  color: var(--accent-primary);
  border: 1px solid var(--surface-border);
  flex-shrink: 0;
}

.timeline-agent-name {
  font-size: var(--text-md);
  font-weight: var(--font-weight-semibold);
  color: var(--text-primary);
}

.timeline-status-badge {
  font-size: var(--text-2xs);
  font-weight: var(--font-weight-medium);
  padding: 2px 8px;
  border-radius: 10px;
  display: flex;
  align-items: center;
  gap: 4px;

  &.running {
    background: color-mix(in srgb, var(--accent-primary) 12%, transparent);
    color: var(--accent-primary);
  }

  &.completed {
    background: rgba(34, 197, 94, 0.1);
    color: #22c55e;
  }

  &.error {
    background: rgba(239, 68, 68, 0.1);
    color: #ef4444;
  }
}

.timeline-timer {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: var(--text-2xs);
  font-family: var(--font-mono);
  font-weight: var(--font-weight-medium);
  padding: 2px 8px;
  border-radius: 10px;
  transition: all var(--transition-fast);

  &.running {
    color: var(--accent-primary);
    background: var(--accent-primary-glow);
  }

  &.completed {
    color: var(--text-muted);
    background: var(--bg-tertiary);
  }

  &.error {
    color: var(--error);
    background: var(--error-glow);
  }

  .timer-icon {
    flex-shrink: 0;
  }

  &.running .timer-icon {
    animation: timer-pulse 1.5s ease-in-out infinite;
  }
}

@keyframes timer-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.4; }
}

.spin-icon {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}
</style>
