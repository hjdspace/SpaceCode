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
        :size="40"
        :label="teammate.name"
      />
      <span class="status-dot" :class="`status-${sidebarState.kind}`" aria-hidden="true"></span>
    </span>
    <span class="row-main">
      <span class="row-name" dir="auto">{{ teammate.name }}</span>
      <span v-if="teammate.title" class="row-role" dir="auto">{{ teammate.title }}</span>
    </span>
    <span v-if="unread > 0" class="unread-badge">{{ unread }}</span>
  </button>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useTeamDmStore } from '@/stores/teamDm'
import { useTurnStore } from '@/stores/turn'
import { projectTeammateSidebarState } from '@/lib/teammateStatusProjection'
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

const teamDm = useTeamDmStore()
const turnStore = useTurnStore()

const dmSession = computed(() => teamDm.dmSessionByTeammate(props.teammate.id))
const isStreaming = computed(() =>
  dmSession.value ? turnStore.getIsLoading(dmSession.value.id) : false,
)
const unread = computed(() => teamDm.unreadCount(props.teammate.id))

const sidebarState = computed(() =>
  projectTeammateSidebarState({
    teammateId: props.teammate.id,
    status: props.teammate.status,
    unreadCount: unread.value,
    isStreaming: isStreaming.value,
  }),
)
</script>

<style scoped lang="scss">
.sidebar-row {
  display: grid;
  grid-template-columns: 40px minmax(0, 1fr) auto;
  gap: 12px;
  align-items: center;
  min-height: 56px;
  padding: 8px 10px;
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
  width: 11px;
  height: 11px;
  border-radius: 50%;
  border: 2.5px solid var(--bg-elevated);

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
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.row-role {
  font-size: 13px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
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