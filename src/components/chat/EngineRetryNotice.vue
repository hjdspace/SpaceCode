<template>
  <div class="timeline-engine-retry">
    <div class="engine-retry-card" data-testid="engine-retry">
      <AlertTriangle :size="14" class="engine-retry-icon" />
      <div class="engine-retry-body">
        <span class="engine-retry-title">{{ title }}</span>
        <span class="engine-retry-detail">
          {{ seconds > 0
            ? t('errors.retryCountdown', { attempt: state.attempt, max: state.maxRetries, seconds })
            : t('errors.retrying', { attempt: state.attempt, max: state.maxRetries }) }}
        </span>
        <span
          v-if="state.errorMessage"
          class="engine-retry-error"
          :title="state.errorMessage"
        >{{ state.errorMessage }}</span>
      </div>
      <Loader2 :size="12" class="spin-icon engine-retry-spinner" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { AlertTriangle, Loader2 } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'

// Engine 内部重试提示：429/529 等错误时引擎自动重试，展示尝试次数与倒计时。
defineProps<{
  state: { attempt: number; maxRetries: number; errorMessage?: string | null }
  seconds: number
  title: string
}>()

const { t } = useI18n()
</script>

<style lang="scss" scoped>
.timeline-engine-retry {
  margin: 4px 0 4px 32px;
}

.engine-retry-card {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  border-radius: var(--radius-md, 8px);
  border: 1px solid rgba(245, 158, 11, 0.4);
  background: rgba(245, 158, 11, 0.06);
}

.engine-retry-icon {
  flex-shrink: 0;
  color: #f59e0b;
}

.engine-retry-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.engine-retry-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-primary);
}

.engine-retry-detail {
  font-size: 12px;
  color: var(--text-secondary);
}

.engine-retry-error {
  font-size: 11px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.engine-retry-spinner {
  flex-shrink: 0;
  color: var(--text-muted);
  animation: spin 1s linear infinite;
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
