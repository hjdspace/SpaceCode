<template>
  <span
    class="channel-avatar-stack"
    :class="{ 'channel-avatar-cluster': isCluster }"
    :style="{ '--avatar-size': `${size}px`, '--avatar-face': `${avatarFaceSize}px` }"
    aria-hidden="true"
  >
    <span
      v-for="(teammate, index) in visibleTeammates"
      :key="teammate.id"
      class="stacked-avatar"
      :style="{ zIndex: visibleTeammates.length - index }"
    >
      <TeammateAvatar
        v-if="teammate.teammate"
        :seed="teammate.teammate.avatarSeed"
        :hue="teammate.teammate.avatarHue"
        :color="teammate.teammate.avatarColor"
        :url="teammate.teammate.avatarUrl"
        :shape="teammate.teammate.avatarShape"
        :face="teammate.teammate.avatarFace"
        :size="avatarFaceSize"
        :label="teammate.teammate.name"
      />
      <UsersRound v-else :size="avatarFaceSize * 0.55" />
    </span>
    <span v-if="avatarItems.length === 0" class="channel-avatar-fallback">
      <UsersRound :size="size * 0.55" />
    </span>
    <span v-if="remainderCount > 0" class="avatar-remainder" data-testid="avatar-remainder">+{{ remainderCount }}</span>
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { UsersRound } from 'lucide-vue-next'
import { useTeamStore } from '@/stores/team'
import type { ChannelMemberSummary, TeammateSummary } from '@/shared/channels/team'
import TeammateAvatar from './TeammateAvatar.vue'

const props = withDefaults(defineProps<{
  members: ChannelMemberSummary[]
  size?: number
  maxAvatars?: number
  layout?: 'row' | 'cluster'
}>(), {
  size: 28,
  maxAvatars: 4,
  layout: 'row',
})

const teamStore = useTeamStore()

const avatarItems = computed<Array<{ id: string; teammate?: TeammateSummary }>>(() => {
  const seen = new Set<string>()
  return props.members
    .filter((member) => member.role === 'agent' && !seen.has(member.memberId) && Boolean(seen.add(member.memberId)))
    .map((member) => ({ id: member.memberId, teammate: teamStore.teammateById(member.memberId) }))
})

const visibleTeammates = computed(() => avatarItems.value.slice(0, props.maxAvatars))
const remainderCount = computed(() => Math.max(0, avatarItems.value.length - props.maxAvatars))
const isCluster = computed(() =>
  props.layout === 'cluster' && visibleTeammates.value.length + Number(remainderCount.value > 0) > 1,
)
const avatarFaceSize = computed(() => props.size * (isCluster.value ? 0.54 : 1))
</script>

<style scoped lang="scss">
.channel-avatar-stack {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  min-width: var(--avatar-size);
  min-height: var(--avatar-size);
}

.channel-avatar-cluster {
  --avatar-pitch: calc(var(--avatar-size) * 0.38);
  --avatar-face: calc(var(--avatar-size) * 0.54);

  display: grid;
  grid-template: repeat(2, var(--avatar-pitch)) / repeat(2, var(--avatar-pitch));
  place-content: center;
  place-items: center;
  width: var(--avatar-size);
  height: var(--avatar-size);
}

.stacked-avatar {
  display: inline-flex;
  margin-left: calc(var(--avatar-size) * -0.2);
  border: 2px solid var(--bg-secondary);
  border-radius: 50%;

  &:first-child { margin-left: 0; }
}

.channel-avatar-cluster .stacked-avatar {
  width: var(--avatar-face);
  height: var(--avatar-face);
  margin-left: 0;
}

.channel-avatar-cluster > :only-child {
  --avatar-face: var(--avatar-size);

  grid-area: 1 / 1 / 3 / 3;
}

.channel-avatar-cluster > :first-child:nth-last-child(2),
.channel-avatar-cluster > :first-child:nth-last-child(2) ~ * {
  grid-row: 1 / span 2;
}

.channel-avatar-cluster > :first-child:nth-last-child(3) ~ :last-child {
  grid-column: 1 / span 2;
}

.channel-avatar-fallback,
.avatar-remainder {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  border: 2px solid var(--bg-secondary);
  border-radius: 50%;
  background: var(--surface-glass);
  color: var(--text-muted);
}

.channel-avatar-fallback {
  width: var(--avatar-size);
  height: var(--avatar-size);
}

.avatar-remainder {
  min-width: 20px;
  height: 20px;
  margin-left: -4px;
  padding: 0 4px;
  font-size: 9px;
  font-weight: 600;
  line-height: 1;
}

.channel-avatar-cluster .avatar-remainder {
  min-width: var(--avatar-face);
  height: var(--avatar-face);
  margin-left: 0;
  padding: 0 3px;
}
</style>
