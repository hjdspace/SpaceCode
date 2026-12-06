<template>
  <div
    v-if="status.reached"
    class="team-soft-limit-hint"
    data-testid="team-soft-limit-hint"
    role="status"
  >
    <AlertCircle :size="13" />
    <span>{{ t('team.softLimitHint', { count: status.activeCount, limit: status.limit }) }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { AlertCircle } from 'lucide-vue-next'
import { useTeamStore } from '@/stores/team'
import { computeSoftLimit } from '@/utils/teamSoftLimit'

const { t } = useI18n()
const teamStore = useTeamStore()

const status = computed(() => {
  const activeCount = teamStore.teammates.filter((tm) => tm.archivedAt === null).length
  return computeSoftLimit(activeCount)
})
</script>

<style scoped lang="scss">
.team-soft-limit-hint {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  margin: 0 12px 6px;
  padding: 6px 8px;
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--text-secondary);
  background: color-mix(in srgb, var(--accent-primary) 8%, transparent);
  border: 1px solid color-mix(in srgb, var(--accent-primary) 20%, transparent);
  border-radius: var(--radius-sm);

  svg {
    flex-shrink: 0;
    margin-top: 1px;
    color: var(--accent-primary);
  }
}
</style>
