<template>
  <div class="team-sidebar-section" :data-count="activeTeammates.length">
    <div class="team-section-header">
      <span class="section-title">{{ t('team.sidebarSection') }}</span>
      <span v-if="activeTeammates.length > 0" class="section-count">{{ activeTeammates.length }}</span>
    </div>
    <p v-if="activeTeammates.length === 0" class="team-empty">{{ t('team.sidebarEmpty') }}</p>
    <ul v-else class="teammate-list">
      <li v-for="teammate in activeTeammates" :key="teammate.id">
        <button
          class="teammate-row"
          :class="{ active: appStore.activeCenterTab === tabIdOf(teammate) }"
          :data-testid="`teammate-row-${teammate.id}`"
          :aria-current="appStore.activeCenterTab === tabIdOf(teammate) ? 'true' : undefined"
          :title="rowTitle(teammate)"
          @click="appStore.openTeammateTab(teammate.id, teammate.name)"
        >
          <span class="teammate-avatar">
            <TeammateAvatar
              :seed="teammate.avatarSeed"
              :hue="teammate.avatarHue"
              :color="teammate.avatarColor"
              :url="teammate.avatarUrl"
              :shape="teammate.avatarShape"
              :face="teammate.avatarFace"
              :size="28"
              :label="teammate.name"
            />
            <span
              class="status-dot"
              :class="`status-${teammate.status}`"
              :title="t(`team.status.${teammate.status}`)"
              aria-hidden="true"
            ></span>
          </span>
          <span class="teammate-main">
            <span class="teammate-heading">
              <span class="teammate-name" dir="auto">{{ teammate.name }}</span>
              <span v-if="teammate.title" class="role-badge" dir="auto">{{ teammate.title }}</span>
            </span>
            <span class="teammate-preview">{{ t('team.sidebarSummaryEmpty') }}</span>
          </span>
          <span class="teammate-meta">
            <span class="teammate-time">{{ formatRelativeTime(teammate.updatedAt) }}</span>
            <!-- 未读徽标占位：真实未读与等待状态由 PA-12 接入 -->
          </span>
        </button>
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted } from 'vue'
import { useI18n } from 'vue-i18n'
import { useTeamStore } from '@/stores/team'
import { useAppStore } from '@/stores/app'
import { formatRelativeTime } from '@/utils/chat-list-utils'
import type { TeammateSummary } from '@/shared/channels/team'
import TeammateAvatar from './TeammateAvatar.vue'

const { t } = useI18n()
const teamStore = useTeamStore()
const appStore = useAppStore()

/** 归档队友留在历史里（PA-07 工单交接），但不再出现在活跃名单上。 */
const activeTeammates = computed<TeammateSummary[]>(() =>
  teamStore.teammates.filter((teammate) => teammate.archivedAt === null),
)

function tabIdOf(teammate: TeammateSummary): string {
  return `teammate-${teammate.id}`
}

function rowTitle(teammate: TeammateSummary): string {
  const status = t(`team.status.${teammate.status}`)
  return teammate.title ? `${teammate.name} · ${teammate.title} · ${status}` : `${teammate.name} · ${status}`
}

onMounted(() => {
  void teamStore.ensureLoaded()
})
</script>

<style scoped lang="scss">
@mixin reset-button {
  background: none;
  border: none;
  cursor: pointer;
  font-family: inherit;
}

.team-sidebar-section {
  display: flex;
  flex-direction: column;
  padding: 0 12px 4px;
  flex-shrink: 0;
}

.team-section-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px 6px;

  .section-title {
    font-size: 10.5px;
    font-weight: 500;
    color: var(--text-muted);
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }

  .section-count {
    font-size: 10.5px;
    color: var(--text-muted);
  }
}

.team-empty {
  padding: 0 12px 6px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.teammate-list {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 1px;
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

// 状态点：颜色按 TeammateStatus 映射，明暗主题均走语义色变量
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
  }

  &.status-waiting {
    background: var(--warning);
  }

  &.status-failed {
    background: var(--error);
  }

  &.status-responded {
    background: var(--accent-primary);
  }

  &.status-asleep {
    background: var(--text-disabled);
    opacity: 0.6;
  }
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
  max-width: 90px;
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

.teammate-time {
  font-size: 10px;
  color: var(--text-muted);
  white-space: nowrap;
}
</style>
