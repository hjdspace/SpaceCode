<template>
  <!--
    Router 是固定第一位的队友（PA-15 #144）。
    与普通 TeammateSidebarRow 的区别：
    - 不可拖拽（无 grip 把手、无 dragstart）
    - 无右键菜单 / 无移动到分组按钮 / 无归档入口
    - 点击调用 openRouterTab，打开 teammate-router 中置 tab
    - 状态点与徽标复用 superAgentStore 的镜像数据
  -->
  <button
    class="teammate-row router-row"
    :class="{ active: appStore.activeCenterTab === 'teammate-router' }"
    data-testid="router-sidebar-row"
    :aria-current="appStore.activeCenterTab === 'teammate-router' ? 'true' : undefined"
    :title="rowTitle"
    @click="handleClick"
  >
    <span class="teammate-avatar">
      <TeammateAvatar
        seed="router"
        :size="28"
        :label="t('team.routerName')"
      />
      <span
        class="status-dot"
        :class="`status-${sidebarState}`"
        aria-hidden="true"
      ></span>
    </span>
    <span class="teammate-main">
      <span class="teammate-heading">
        <span class="teammate-name">{{ t('team.routerName') }}</span>
        <span class="role-badge">{{ t('team.routerTitle') }}</span>
      </span>
      <span class="teammate-preview">{{ t('team.routerPreview') }}</span>
    </span>
    <span class="teammate-meta">
      <span
        v-if="badgeCount > 0"
        class="unread-badge"
        data-testid="router-attention-badge"
        :title="t('superAgent.attentionBadge', { count: badgeCount })"
      >{{ badgeCount }}</span>
    </span>
  </button>
</template>

<script setup lang="ts">
/**
 * Router 侧边栏行（PA-15 #144）。
 *
 * Spec §F / §G：Router 固定第一位、不可删除；点击进入其 DM。
 * 与普通队友行不同：不可拖拽、无菜单、无归档；状态点与徽标从 superAgentStore 读，
 * 而非 teamDm 的未读计数——Router 的"等你"信号是 Attention + 健康问题，
 * 不是普通 DM 的未读消息。
 */
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/stores/app'
import { useSuperAgentStore } from '@/stores/superAgent'
import TeammateAvatar from './TeammateAvatar.vue'

const { t } = useI18n()
const appStore = useAppStore()
const superAgentStore = useSuperAgentStore()

const rowTitle = computed(() =>
  `${t('team.routerName')} · ${t('team.routerTitle')}`,
)

/** Router 的侧边栏徽标计数 = Attention + review 超时提醒 + 健康问题。 */
const badgeCount = computed(() =>
  superAgentStore.attentionCount
  + superAgentStore.reviewRemindedCount
  + superAgentStore.healthProblemCount,
)

/** 状态点：有 Attention 或健康问题时 waiting，Router 在跑时 working，其余 idle。 */
const sidebarState = computed<'idle' | 'working' | 'waiting'>(() => {
  if (badgeCount.value > 0) return 'waiting'
  if (superAgentStore.routerRunning) return 'working'
  return 'idle'
})

function handleClick(): void {
  appStore.openRouterTab()
}
</script>

<style scoped lang="scss">
@mixin reset-button {
  background: none;
  border: none;
  cursor: pointer;
  font-family: inherit;
}

.teammate-row {
  @include reset-button;
  display: grid;
  grid-template-columns: 28px minmax(0, 1fr) auto;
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

.teammate-avatar {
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
  border: 2px solid var(--bg-secondary);

  &.status-idle {
    background: var(--text-disabled);
  }

  &.status-working {
    background: var(--success);
    animation: status-pulse 1.6s ease-in-out infinite;
  }

  &.status-waiting {
    background: var(--warning);
    animation: status-pulse 1.6s ease-in-out infinite;
  }
}

@keyframes status-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.5; }
}

.teammate-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.teammate-heading {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.teammate-name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.role-badge {
  flex: none;
  font-size: 10px;
  font-weight: 500;
  color: var(--text-secondary);
  background: var(--surface-glass);
  border: 1px solid var(--surface-border);
  padding: 1px 6px;
  border-radius: var(--radius-full);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.teammate-preview {
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.teammate-meta {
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
