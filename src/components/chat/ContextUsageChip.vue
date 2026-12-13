<template>
  <component
    :is="interactive ? 'button' : 'span'"
    v-if="visible"
    class="context-chip"
    :class="[`level-${warningLevel}`, { 'is-static': !interactive }]"
    :type="interactive ? 'button' : undefined"
    :title="tooltip"
    @click="interactive && $emit('open')"
  >
    <span class="chip-dot" />
    <span class="chip-label">Context</span>
    <span class="chip-value">{{ displayPct }}%</span>
    <span v-if="!compact" class="chip-tokens">{{ tokenPair }}</span>
    <span
      v-if="compactionLabel"
      class="chip-compaction"
      :class="`compaction-${compactionStatus}`"
      data-testid="context-chip-compaction"
    >
      {{ compactionLabel }}
    </span>
  </component>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useContextUsageStore } from '@/stores/contextUsage'
import { useChatSessionStore } from '@/stores/chatSession'
import { useSettingsStore } from '@/stores/settings'
import { formatTokens } from '@/utils/contextUsage'

const props = defineProps<{
  compact?: boolean
  /**
   * 指定会话时读该会话的用量（队友 DM / 频道任务）。缺省 = 主聊天当前会话，
   * 沿用全局快照以兼容既有调用点。
   */
  sessionId?: string
  /** false = 只展示，不响应点击（没有对应弹出面板的场景）。 */
  interactive?: boolean
}>()

defineEmits<{
  open: []
}>()

const { t } = useI18n()
const contextStore = useContextUsageStore()
const chatSessionStore = useChatSessionStore()
const settingsStore = useSettingsStore()

const interactive = computed(() => props.interactive !== false)

const visible = computed(() => settingsStore.appearance?.showContextUsage !== false)

const sessionId = computed(() => props.sessionId || chatSessionStore.currentSessionId || '')

/** 统一走按会话读数：主聊天与队友 DM 对同一会话因此拿到同一份值。 */
const view = computed(() => (
  sessionId.value ? contextStore.getSnapshot(sessionId.value) : null
))

const runtime = computed(() => (
  sessionId.value ? contextStore.getRuntimeState(sessionId.value) : null
))

const compactionStatus = computed(() => runtime.value?.compaction.status ?? 'idle')

const compactionLabel = computed(() => {
  switch (compactionStatus.value) {
    case 'running':
      return t('contextUsage.compactionRunning')
    case 'completed':
      return t('contextUsage.compactionDone')
    case 'stopped':
      return t('contextUsage.compactionStopped')
    case 'ineffective':
      return t('contextUsage.compactionIneffective')
    default:
      return ''
  }
})

const warningLevel = computed(() => view.value?.warningLevel ?? 'ok')

const displayPct = computed(() => {
  const pct = view.value?.usedPercentage
  return pct != null ? pct : '—'
})

const tokenPair = computed(() => {
  const d = view.value?.data
  if (!d) return ''
  return `(${formatTokens(d.totalTokens)}/${formatTokens(d.rawMaxTokens)})`
})

const tooltip = computed(() => {
  const d = view.value?.data
  if (!d) return t('contextUsage.clickToView')
  const parts = [
    `${d.model} · ${d.totalTokens.toLocaleString()} / ${d.rawMaxTokens.toLocaleString()} tokens`,
  ]
  if (view.value?.isEstimated) parts.push(t('contextUsage.estimatedHint'))
  if (compactionLabel.value) parts.push(compactionLabel.value)
  if (interactive.value) parts.push(t('contextUsage.clickToView'))
  return parts.join(' · ')
})
</script>

<style lang="scss" scoped>
.context-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: var(--radius-md);
  border: 1px solid var(--surface-border);
  background: var(--surface-glass);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  cursor: pointer;
  transition: all 0.15s ease;

  &.is-static {
    cursor: default;
  }

  &:hover {
    border-color: var(--surface-border-strong);
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  &.level-warn {
    border-color: rgba(224, 137, 107, 0.35);
    .chip-value { color: var(--warning); }
  }

  &.level-error,
  &.level-blocking {
    border-color: rgba(224, 96, 80, 0.4);
    .chip-value { color: var(--error); }
  }
}

.chip-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent-secondary);
}

.level-warn .chip-dot { background: var(--warning); }
.level-error .chip-dot,
.level-blocking .chip-dot { background: var(--error); }

.chip-label {
  color: var(--text-muted);
}

.chip-value {
  font-weight: 600;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

.chip-tokens {
  font-family: var(--font-mono, monospace);
  font-size: var(--text-2xs);
  color: var(--text-muted);
}

.chip-compaction {
  font-size: var(--text-2xs);
  padding: 1px 6px;
  border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--accent-secondary) 14%, transparent);
  color: var(--text-secondary);
  white-space: nowrap;

  &.compaction-running {
    background: color-mix(in srgb, var(--accent-secondary) 18%, transparent);
    color: var(--accent-primary, #6366f1);
  }

  &.compaction-stopped,
  &.compaction-ineffective {
    background: color-mix(in srgb, var(--warning) 16%, transparent);
    color: var(--warning);
  }
}
</style>
