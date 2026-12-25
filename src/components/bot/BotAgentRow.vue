<template>
  <button
    type="button"
    class="sidebar-row agent-row"
    :class="{ active, 'is-hidden': hidden }"
    :data-testid="`bot-agent-row-${teammate.id}`"
    :aria-current="active ? 'true' : undefined"
    @click="$emit('select')"
    @contextmenu.prevent="$emit('menu', $event)"
  >
    <span class="row-avatar">
      <TeammateAvatar
        :seed="teammate.avatarSeed"
        :hue="teammate.avatarHue"
        :color="teammate.avatarColor"
        :url="teammate.avatarUrl"
        :shape="teammate.avatarShape"
        :face="teammate.avatarFace"
        :size="32"
        :label="teammate.name"
      />
      <span class="status-dot" :class="`status-${sidebarState.kind}`" aria-hidden="true"></span>
    </span>
    <span class="row-main">
      <span class="row-name" dir="auto">{{ teammate.name }}</span>
      <span v-if="rowSecondary" class="row-role" :class="{ 'row-role-waiting': sidebarState.kind === 'waiting' }" dir="auto">{{ rowSecondary }}</span>
    </span>
    <span v-if="sidebarState.kind === 'unread'" class="unread-badge">{{ sidebarState.count }}</span>
  </button>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useTeammateSidebarState } from '@/composables/useTeammateSidebarState'
import type { TeammateSummary } from '@/shared/channels/team'
import TeammateAvatar from '../team/TeammateAvatar.vue'

const props = defineProps<{
  teammate: TeammateSummary
  active: boolean
  hidden?: boolean
}>()

defineEmits<{
  select: []
  menu: [event: MouseEvent]
}>()

const { stateOf } = useTeammateSidebarState()
const sidebarState = computed(() => stateOf(props.teammate))

/** 副标题：等待时优先显示具体原因（命令 / 问题），其余保持队友角色。 */
const rowSecondary = computed(() => {
  const state = sidebarState.value
  if (state.kind === 'waiting' && state.detail?.trim()) return state.detail.trim()
  return props.teammate.title
})
</script>

<style scoped lang="scss">
.sidebar-row {
  display: grid;
  grid-template-columns: 32px minmax(0, 1fr) auto;
  gap: 12px;
  align-items: center;
  min-height: 48px;
  padding: 6px 10px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-secondary);
  text-align: left;
  width: 100%;
  cursor: pointer;
  font-family: inherit;
  transition: background var(--transition-fast), color var(--transition-fast);
  user-select: none;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  &.active {
    background: var(--surface-glass-active);
    color: var(--text-primary);
  }

  &.is-hidden {
    opacity: 0.72;
  }
}

.row-avatar {
  position: relative;
  display: inline-flex;
}

.status-dot {
  position: absolute;
  right: -2px;
  bottom: -2px;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  border: 2px solid var(--bg-elevated);

  &.status-idle { background: var(--text-disabled); }
  &.status-working { background: var(--success); animation: status-pulse 1.6s ease-in-out infinite; }
  &.status-waiting { background: var(--warning); animation: status-pulse 1.6s ease-in-out infinite; }
  &.status-unread { background: var(--accent-primary); }
}

@keyframes status-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.5; }
}

.row-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.row-name {
  font-size: var(--text-base-plus);
  font-weight: 500;
  line-height: 1.3;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.row-role {
  font-size: 12.5px;
  line-height: 1.3;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;

  &.row-role-waiting {
    color: var(--warning);
  }
}

.unread-badge {
  min-width: 20px;
  height: 20px;
  padding: 0 6px;
  border-radius: var(--radius-full);
  background: var(--accent-primary);
  color: white;
  font-size: 11px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  line-height: 1;
}
</style>