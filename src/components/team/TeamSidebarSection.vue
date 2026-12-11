<template>
  <div class="team-sidebar-section" :data-count="activeTeammates.length">
    <div class="team-section-header">
      <span class="section-title">{{ t('team.sidebarSection') }}</span>
      <span v-if="activeTeammates.length > 0" class="section-count">{{ activeTeammates.length }}</span>
      <button
        class="section-add"
        type="button"
        :title="t('team.groupCreate')"
        :aria-label="t('team.groupCreate')"
        data-testid="create-group-btn"
        @click="mode = mode === 'create' ? 'idle' : 'create'"
      >
        <Plus :size="12" />
      </button>
    </div>
    <!-- PA-26 #155: 团队范围搜索 -->
    <TeamSearchBar v-if="activeTeammates.length > 0 || channelItems.length > 0" @select="onSearchSelect" />
    <!-- PA-26 #155: 软上限并发排队提示 -->
    <TeamSoftLimitHint />
    <p v-if="activeTeammates.length === 0 && rootGroups.length === 0" class="team-empty">
      {{ t('team.sidebarEmpty') }}
    </p>
    <div
      v-else
      class="section-body"
      :class="{ 'is-drop-target': rootDropHover }"
      @dragover.prevent="rootDropHover = true"
      @dragleave="rootDropHover = false"
      @drop.prevent="onRootDrop"
    >
      <!-- PA-15 #144: Router 固定第一位，先于分组与普通队友 -->
      <RouterSidebarRow />
      <TeamGroupNameEditor
        v-if="mode === 'create'"
        :placeholder="t('team.groupNamePlaceholder')"
        test-id="group-create-input"
        @save="onCreateGroupSave"
        @cancel="mode = 'idle'"
      />
      <ul class="group-list">
        <li v-for="group in rootGroups" :key="group.id">
          <TeamGroupNode :group="group" :depth="1" />
        </li>
      </ul>
      <ul v-if="ungroupedTeammates.length > 0" class="teammate-list">
        <li v-for="teammate in ungroupedTeammates" :key="teammate.id">
          <TeammateSidebarRow :teammate="teammate" />
        </li>
      </ul>
      <p v-else-if="rootGroups.length > 0" class="team-empty-inline">{{ t('team.groupUngroupedEmpty') }}</p>
      <!-- PA-18 #147: 频道行与队友混排 -->
      <ul v-if="channelItems.length > 0" class="channel-list">
        <li v-for="item in channelItems" :key="item.channel.id">
          <ChannelSidebarRow :item="item" />
        </li>
      </ul>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Plus } from 'lucide-vue-next'
import { useTeamStore } from '@/stores/team'
import { useChannelStore } from '@/stores/channel'
import { useAppStore } from '@/stores/app'
import { readDraggedTeammateId } from '@/utils/teamSidebarDnd'
import { sortTeammatesBySidebarStatePriority } from '@/lib/teammateStatusOrder'
import { useTeammateSidebarState } from '@/composables/useTeammateSidebarState'
import type { TeammateSummary } from '@/shared/channels/team'
import TeamGroupNameEditor from './TeamGroupNameEditor.vue'
import TeamGroupNode from './TeamGroupNode.vue'
import TeammateSidebarRow from './TeammateSidebarRow.vue'
import RouterSidebarRow from './RouterSidebarRow.vue'
import ChannelSidebarRow from './ChannelSidebarRow.vue'
import TeamSearchBar from './TeamSearchBar.vue'
import TeamSoftLimitHint from './TeamSoftLimitHint.vue'

const { t } = useI18n()
const teamStore = useTeamStore()
const channelStore = useChannelStore()
const appStore = useAppStore()
const { stateOf } = useTeammateSidebarState()

const mode = ref<'idle' | 'create'>('idle')
const rootDropHover = ref(false)

/** 归档队友留在历史里（PA-07 工单交接），但不再出现在活跃名单上。 */
const activeTeammates = computed<TeammateSummary[]>(() =>
  teamStore.teammates.filter((teammate) => teammate.archivedAt === null),
)

const groupedMemberIds = computed(
  () => new Set(Object.keys(teamStore.layout.memberAssignments)),
)

/** 顶层分组（按数组顺序 = 保存顺序）。 */
const rootGroups = computed(() =>
  teamStore.layout.groups.filter((group) => group.parentId === null),
)

/** 未分组队友：按投影状态优先级渲染，同优先级保持全局成员顺序。 */
const ungroupedTeammates = computed<TeammateSummary[]>(() =>
  sortTeammatesBySidebarStatePriority(
    activeTeammates.value.filter(
      (teammate) => !groupedMemberIds.value.has(teammate.id),
    ),
    teamStore.layout.memberOrder,
    stateOf,
  ),
)

/** PA-18 #147: 频道侧边栏投影（活跃频道列表）。 */
const channelItems = computed(() => channelStore.channels)

async function onCreateGroupSave(name: string): Promise<void> {
  mode.value = 'idle'
  const error = await teamStore.createGroup(name, null)
  if (error) mode.value = 'create'
}

/** 落在根区（分组之外的空白）= 移回未分组。 */
function onRootDrop(event: DragEvent): void {
  rootDropHover.value = false
  const draggedId = readDraggedTeammateId(event)
  if (!draggedId) return
  const currentGroup = teamStore.layout.memberAssignments[draggedId] ?? null
  if (currentGroup !== null) void teamStore.moveMember(draggedId, null)
}

/** PA-26 #155: 搜索结果点击 → 定位到对应视图。 */
function onSearchSelect(kind: 'teammate' | 'channel' | 'workflow', id: string): void {
  if (kind === 'teammate') {
    const teammate = teamStore.teammateById(id)
    if (teammate) appStore.openTeammateTab(id, teammate.name)
  } else if (kind === 'channel') {
    const item = channelStore.channelById(id)
    if (item) appStore.openChannelTab(id, item.channel.name)
  } else if (kind === 'workflow') {
    // 工作流运行视图通过编排面板入口打开
    appStore.openOrchestrationTab()
  }
}

onMounted(() => {
  void teamStore.ensureLoaded()
  void channelStore.ensureLoaded()
})
</script>

<style scoped lang="scss">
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

.section-add {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  margin-left: auto;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: all var(--transition-fast);

  &:hover {
    background: var(--surface-glass);
    color: var(--text-primary);
  }
}

.team-empty {
  padding: 0 12px 6px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.team-empty-inline {
  padding: 2px 12px 4px;
  font-size: 10.5px;
  color: var(--text-disabled);
}

.section-body {
  display: flex;
  flex-direction: column;
  gap: 1px;
  border-radius: var(--radius-md);
  transition: box-shadow var(--transition-fast), background var(--transition-fast);

  &.is-drop-target {
    box-shadow: inset 0 0 0 1.5px var(--accent-primary);
    background: color-mix(in srgb, var(--accent-primary) 6%, transparent);
  }
}

.group-list,
.teammate-list,
.channel-list {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
</style>
