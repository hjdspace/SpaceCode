<template>
  <!--
    频道侧边栏行（PA-18 #147）。
    参考 OpenBot SidebarChannelRow.tsx 的布局：头像区 + 标题/预览 + 未读徽标。
    与 TeammateSidebarRow 的区别：
    - 成员头像堆叠代替单个头像
    - 无拖拽把手（频道不支持拖拽排序）
    - 无右键菜单 / 无归档入口
    - 点击调用 openChannelTab 并标记已读
  -->
  <button
    class="channel-row"
    :class="{ active: isActive }"
    :data-testid="`channel-row-${item.channel.id}`"
    :aria-current="isActive ? 'true' : undefined"
    :aria-label="ariaLabel"
    :title="rowTitle"
    tabindex="0"
    @click="handleClick"
    @keydown.enter.prevent="handleClick"
    @keydown.space.prevent="handleClick"
  >
    <!-- 成员头像堆叠 -->
    <span class="channel-avatar-stack" aria-hidden="true">
      <span
        v-for="(member, index) in visibleMembers"
        :key="member.memberId"
        class="stacked-avatar"
        :style="{ zIndex: visibleMembers.length - index }"
      >
        <TeammateAvatar
          :seed="`channel-member:${member.memberId}`"
          :size="20"
          :label="member.memberId"
        />
      </span>
      <span
        v-if="remainderCount > 0"
        class="avatar-remainder"
        data-testid="avatar-remainder"
      >+{{ remainderCount }}</span>
    </span>
    <!-- 频道信息 -->
    <span class="channel-main">
      <span class="channel-heading">
        <span class="channel-name" dir="auto">{{ item.channel.name }}</span>
      </span>
      <span class="channel-preview" dir="auto">{{ previewText }}</span>
    </span>
    <!-- 未读徽标 -->
    <span class="channel-meta">
      <span
        v-if="item.unreadCount > 0"
        class="unread-badge"
        data-testid="channel-unread-badge"
        :title="t('team.channelUnreadBadge', { count: item.unreadCount })"
      >{{ item.unreadCount }}</span>
    </span>
  </button>
</template>

<script setup lang="ts">
/**
 * 频道侧边栏行（PA-18 #147）。
 *
 * 渲染单个频道：频道名、成员头像堆叠（最多 maxAvatars 个 + 余数）、
 * 最后消息摘要、未读徽标。点击打开频道 tab 并标记已读。
 *
 * 参考 OpenBot SidebarChannelRow.tsx：
 * - 头像区用 cluster 布局（堆叠）
 * - 标题/预览与 agent row 结构一致
 * - 未读用 badge 表示
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/stores/app'
import { useChannelStore } from '@/stores/channel'
import type { ChannelSidebarItem, ChannelMemberSummary } from '@/shared/channels/team'
import TeammateAvatar from './TeammateAvatar.vue'

const props = withDefaults(
  defineProps<{
    item: ChannelSidebarItem
    /** 头像堆叠的最大显示数量；超出显示余数。 */
    maxAvatars?: number
  }>(),
  { maxAvatars: 4 },
)

const { t } = useI18n()
const appStore = useAppStore()
const channelStore = useChannelStore()

const tabId = computed(() => `channel-${props.item.channel.id}`)
const isActive = computed(() => appStore.activeCenterTab === tabId.value)

/** 可见的成员列表（截断到 maxAvatars）。 */
const visibleMembers = computed<ChannelMemberSummary[]>(() =>
  props.item.members.slice(0, props.maxAvatars),
)

/** 超出 maxAvatars 的成员数。 */
const remainderCount = computed(() =>
  Math.max(0, props.item.members.length - props.maxAvatars),
)

/** 最后消息的预览文案：无消息时显示占位。 */
const previewText = computed(() => {
  if (!props.item.lastMessage) return t('team.channelNoMessages')
  return props.item.lastMessage.body
})

const rowTitle = computed(() => {
  const name = props.item.channel.name
  const purpose = props.item.channel.purpose
  return purpose ? `${name} · ${purpose}` : name
})

const ariaLabel = computed(() => {
  const parts = [props.item.channel.name]
  if (props.item.unreadCount > 0) {
    parts.push(t('team.channelUnreadBadge', { count: props.item.unreadCount }))
  }
  if (props.item.lastMessage) {
    parts.push(props.item.lastMessage.body)
  }
  return parts.join(', ')
})

function handleClick(): void {
  appStore.openChannelTab(props.item.channel.id, props.item.channel.name)
  void channelStore.markRead(props.item.channel.id)
}
</script>

<style scoped lang="scss">
@mixin reset-button {
  background: none;
  border: none;
  cursor: pointer;
  font-family: inherit;
}

.channel-row {
  @include reset-button;
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 9px;
  align-items: center;
  padding: 6px 8px;
  border-radius: var(--radius-md);
  color: var(--text-secondary);
  text-align: left;
  width: 100%;
  transition: background var(--transition-fast), color var(--transition-fast);
  user-select: none;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent-primary);
    outline-offset: -2px;
  }

  &.active {
    background: var(--surface-glass-active);
    color: var(--text-primary);
  }
}

// 成员头像堆叠
.channel-avatar-stack {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;

  .stacked-avatar {
    margin-left: -6px;
    border-radius: 50%;
    border: 2px solid var(--bg-secondary);
    transition: transform var(--transition-fast);

    &:first-child {
      margin-left: 0;
    }
  }

  .channel-row:hover .stacked-avatar {
    transform: translateY(-1px);
  }

  .avatar-remainder {
    margin-left: -4px;
    font-size: 9px;
    font-weight: 600;
    color: var(--text-muted);
    background: var(--surface-glass);
    border: 2px solid var(--bg-secondary);
    border-radius: var(--radius-full);
    padding: 0 4px;
    min-width: 18px;
    height: 20px;
    display: flex;
    align-items: center;
    justify-content: center;
    line-height: 1;
  }
}

.channel-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.channel-heading {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.channel-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.channel-preview {
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.channel-meta {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 2px;
}

.unread-badge {
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  border-radius: var(--radius-full);
  background: var(--accent-primary);
  color: white;
  font-size: 9px;
  font-weight: 700;
  display: flex;
  align-items: center;
  justify-content: center;
  line-height: 1;
}
</style>
