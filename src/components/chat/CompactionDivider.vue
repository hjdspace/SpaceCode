<template>
  <div
    class="compaction-divider"
    :class="[`is-${state}`, { 'is-running': running }]"
    role="status"
    :aria-live="running ? 'polite' : 'off'"
  >
    <span class="compaction-line" aria-hidden="true" />

    <span class="compaction-pill">
      <Loader2 v-if="running" :size="12" class="compaction-spin" aria-hidden="true" />
      <Minimize2 v-else :size="12" class="compaction-icon" aria-hidden="true" />

      <span class="compaction-label">{{ label }}</span>

      <span v-if="tokenText" class="compaction-tokens">{{ tokenText }}</span>
    </span>

    <span class="compaction-line" aria-hidden="true" />
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Loader2, Minimize2 } from 'lucide-vue-next'
import { formatTokens } from '@/utils/contextUsage'
import type { MessageTimelineEvent } from '@/types'

const props = defineProps<{
  status: 'running' | 'completed' | 'error' | 'pending'
  compaction?: MessageTimelineEvent['compaction']
}>()

const { t } = useI18n()

const running = computed(() => props.status === 'running' || props.status === 'pending')

const state = computed<'running' | 'completed' | 'aborted' | 'failed'>(() => {
  if (running.value) return 'running'
  if (props.compaction?.aborted) return 'aborted'
  if (props.status === 'error' || props.compaction?.errorMessage) return 'failed'
  return 'completed'
})

const label = computed(() => {
  switch (state.value) {
    case 'running':
      return t('timeline.compaction.running')
    case 'aborted':
      return t('timeline.compaction.aborted')
    case 'failed':
      return t('timeline.compaction.failed')
    default:
      return t('timeline.compaction.done')
  }
})

const tokenText = computed(() => {
  if (state.value === 'running') return ''
  const pre = props.compaction?.preTokens
  const post = props.compaction?.postTokens
  if (typeof pre === 'number' && typeof post === 'number') {
    return t('timeline.compaction.tokensRange', { before: formatTokens(pre), after: formatTokens(post) })
  }
  if (typeof post === 'number') {
    return t('timeline.compaction.tokensAfter', { tokens: formatTokens(post) })
  }
  if (typeof pre === 'number') {
    return t('timeline.compaction.tokensBefore', { tokens: formatTokens(pre) })
  }
  return ''
})
</script>

<style lang="scss" scoped>
.compaction-divider {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 0;
  user-select: none;
}

.compaction-line {
  flex: 1;
  height: 1px;
  background: var(--surface-border);
  border-radius: 1px;
}

.is-running .compaction-line {
  background: linear-gradient(
    90deg,
    transparent,
    var(--accent-secondary, #6a9bcc) 50%,
    transparent
  );
  background-size: 200% 100%;
  animation: compaction-flow 1.8s linear infinite;
}

.compaction-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px;
  border-radius: 999px;
  border: 1px solid var(--surface-border);
  background: var(--surface-glass, var(--bg-secondary));
  color: var(--text-muted);
  font-size: var(--text-2xs);
  line-height: var(--leading-normal);
  white-space: nowrap;
}

.is-running .compaction-pill {
  color: var(--text-secondary);
  border-color: var(--surface-border-strong, var(--surface-border));
}

.is-aborted .compaction-pill,
.is-failed .compaction-pill {
  color: var(--text-muted);
}

.compaction-icon {
  flex-shrink: 0;
  opacity: 0.7;
}

.compaction-spin {
  flex-shrink: 0;
  color: var(--accent-secondary, #6a9bcc);
  animation: spin 1s linear infinite;
}

.compaction-label {
  letter-spacing: 0.01em;
}

.compaction-tokens {
  font-family: var(--font-mono, monospace);
  font-size: var(--text-2xs);
  opacity: 0.75;
  font-variant-numeric: tabular-nums;
}

@keyframes compaction-flow {
  0% {
    background-position: 200% 0;
  }
  100% {
    background-position: -200% 0;
  }
}

@keyframes spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .is-running .compaction-line,
  .compaction-spin {
    animation: none;
  }

  .is-running .compaction-line {
    background: var(--surface-border);
  }
}
</style>