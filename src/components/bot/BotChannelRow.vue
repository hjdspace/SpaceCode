<template>
  <button
    type="button"
    class="sidebar-row channel-row"
    :class="{ active, archived }"
    :data-testid="`bot-channel-row-${channelId}`"
    :aria-current="active ? 'true' : undefined"
    @click="$emit('select')"
    @contextmenu.prevent="$emit('menu', $event)"
  >
    <ChannelAvatar
      v-if="members"
      :members="members"
      :size="36"
      :max-avatars="3"
      layout="cluster"
    />
    <span v-else class="archived-icon" aria-hidden="true">
      <Hash :size="18" />
    </span>
    <span class="row-main">
      <span class="row-name" dir="auto">{{ name }}</span>
      <span class="row-preview">{{ preview }}</span>
    </span>
    <span v-if="(unread ?? 0) > 0" class="unread-badge">{{ unread }}</span>
  </button>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { Hash } from 'lucide-vue-next'
import type { ChannelMemberSummary } from '@/shared/channels/team'
import ChannelAvatar from '../team/ChannelAvatar.vue'

const props = defineProps<{
  channelId: string
  name: string
  active: boolean
  members?: ChannelMemberSummary[]
  lastMessage?: string | null
  unread?: number
  archived?: boolean
}>()

defineEmits<{
  select: []
  menu: [event: MouseEvent]
}>()

const { t } = useI18n()

const preview = computed(() => {
  if (props.archived) return t('team.channelDeletedPreview')
  return props.lastMessage || t('team.channelNoMessages')
})
</script>

<style scoped lang="scss">
.sidebar-row {
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr) auto;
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

  &.archived {
    opacity: 0.72;
  }
}

.archived-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border-radius: var(--radius-md);
  background: var(--surface-glass);
  color: var(--text-muted);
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

.row-preview {
  font-size: 12.5px;
  line-height: 1.3;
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