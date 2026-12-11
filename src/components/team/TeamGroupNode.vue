<template>
  <li class="team-group" :data-testid="`group-${group.id}`">
    <TeamGroupNameEditor
      v-if="mode === 'rename'"
      :initial="group.name"
      :placeholder="t('team.groupRenamePlaceholder')"
      :test-id="`group-rename-input-${group.id}`"
      @save="onRenameSave"
      @cancel="mode = 'idle'"
    />
    <template v-else>
      <div
        class="group-header"
        :class="{ 'is-drop-target': memberDropHover }"
        @dragover.prevent="onHeaderDragOver"
        @dragleave="memberDropHover = false"
        @drop.prevent="onDrop($event, group.id)"
      >
        <button
          class="group-toggle"
          type="button"
          :data-testid="`group-toggle-${group.id}`"
          :aria-expanded="collapsed ? 'false' : 'true'"
          :aria-controls="`group-body-${group.id}`"
          :title="collapsed ? t('team.groupExpand') : t('team.groupCollapse')"
          @click="toggleCollapsed"
        >
          <span class="chevron" :class="{ collapsed }" aria-hidden="true">
            <ChevronRight :size="12" />
          </span>
          <span class="group-name" dir="auto">{{ group.name }}</span>
          <span class="group-count">{{ memberCount }}</span>
        </button>
        <div class="group-actions">
          <button
            class="action-btn"
            type="button"
            :title="canNest ? t('team.groupNewSubgroup') : t('team.groupDepthLimitReached')"
            :aria-label="t('team.groupNewSubgroup')"
            :disabled="!canNest"
            :data-testid="`group-add-${group.id}`"
            @click.stop="startCreateChild"
          >
            <Plus :size="12" />
          </button>
          <div class="menu-wrapper">
            <button
              class="action-btn"
              type="button"
              :title="t('common.moreOptions')"
              :aria-label="t('team.groupMenuAria')"
              :data-testid="`group-menu-${group.id}`"
              @click.stop="menuOpen = !menuOpen"
            >
              <MoreVertical :size="12" />
            </button>
            <Transition name="dropdown">
              <div v-if="menuOpen" class="dropdown-menu" @click.stop>
                <button
                  class="menu-item"
                  type="button"
                  :data-testid="`group-rename-menu-${group.id}`"
                  @click="startRename"
                >
                  <Pencil :size="13" />
                  <span>{{ t('team.groupRename') }}</span>
                </button>
                <div class="menu-label">{{ t('team.groupMoveTo') }}</div>
                <button
                  class="menu-item"
                  type="button"
                  :class="{ current: group.parentId === null }"
                  data-testid="group-move-top"
                  @click="moveGroupTo(null)"
                >
                  <ArrowUpFromLine :size="13" />
                  <span>{{ t('team.groupMoveToTop') }}</span>
                </button>
                <button
                  v-for="target in moveTargets"
                  :key="target.id"
                  class="menu-item"
                  type="button"
                  :class="{ current: target.id === group.parentId }"
                  :data-testid="`group-move-to-${target.id}`"
                  @click="moveGroupTo(target.id)"
                >
                  <span
                    class="menu-item-indent"
                    :style="{ width: `${target.depth * 10}px` }"
                    aria-hidden="true"
                  ></span>
                  <span>{{ target.name }}</span>
                </button>
                <div class="menu-divider" />
                <button
                  class="menu-item destructive"
                  type="button"
                  :data-testid="`group-delete-${group.id}`"
                  @click="onDelete"
                >
                  <Trash2 :size="13" />
                  <span>{{ t('team.groupDelete') }}</span>
                </button>
              </div>
            </Transition>
          </div>
        </div>
      </div>

      <div
        v-show="!collapsed"
        :id="`group-body-${group.id}`"
        class="group-body"
        :class="{ 'is-drop-target': memberDropHover }"
        @dragover.prevent="onBodyDragOver"
        @dragleave="memberDropHover = false"
        @drop.prevent="onDrop($event, group.id)"
      >
        <TeamGroupNameEditor
          v-if="mode === 'create'"
          :placeholder="t('team.groupNamePlaceholder')"
          :test-id="`group-create-input-${group.id}`"
          @save="onCreateChildSave"
          @cancel="mode = 'idle'"
        />
        <ul class="group-list">
          <li v-for="child in childGroups" :key="child.id">
            <TeamGroupNode :group="child" :depth="depth + 1" />
          </li>
        </ul>
        <ul v-if="members.length > 0" class="group-members">
          <li v-for="member in members" :key="member.id">
            <TeammateSidebarRow :teammate="member" />
          </li>
        </ul>
        <p v-if="isEmpty" class="group-empty">{{ t('team.groupEmptyHint') }}</p>
      </div>
    </template>
  </li>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  ArrowUpFromLine,
  ChevronRight,
  MoreVertical,
  Pencil,
  Plus,
  Trash2,
} from 'lucide-vue-next'
import { useTeamStore } from '@/stores/team'
import { flattenTeamGroups } from '@/utils/teamSidebarOrder'
import { sortTeammatesBySidebarStatePriority } from '@/lib/teammateStatusOrder'
import { useTeammateSidebarState } from '@/composables/useTeammateSidebarState'
import {
  TEAM_GROUP_MAX_DEPTH,
  type TeamGroup,
  type TeammateSummary,
} from '@/shared/channels/team'
import { readCollapsedGroupIds, writeCollapsedGroupIds } from '@/utils/teamSidebarCollapse'
import TeamGroupNameEditor from './TeamGroupNameEditor.vue'
import TeammateSidebarRow from './TeammateSidebarRow.vue'
import { readDraggedTeammateId } from '@/utils/teamSidebarDnd'

const props = defineProps<{
  group: TeamGroup
  /** 当前层级（顶层 = 1）；用于嵌套上限。 */
  depth: number
}>()

const { t } = useI18n()
const teamStore = useTeamStore()
const { stateOf } = useTeammateSidebarState()

const mode = ref<'idle' | 'create' | 'rename'>('idle')
const menuOpen = ref(false)
const memberDropHover = ref(false)
const collapsed = ref(false)

onMounted(() => {
  collapsed.value = readCollapsedGroupIds().includes(props.group.id)
})

const childGroups = computed(() =>
  teamStore.layout.groups.filter((entry) => entry.parentId === props.group.id),
)

/** 组内成员按全局顺序过滤；只渲染非归档队友。 */
const members = computed<TeammateSummary[]>(() => {
  const assigned = new Set(
    Object.entries(teamStore.layout.memberAssignments)
      .filter(([, groupId]) => groupId === props.group.id)
      .map(([memberId]) => memberId),
  )
  return sortTeammatesBySidebarStatePriority(
    teamStore.teammates.filter(
      (teammate) => teammate.archivedAt === null && assigned.has(teammate.id),
    ),
    teamStore.layout.memberOrder,
    stateOf,
  )
})

const memberCount = computed(() => members.value.length)
const isEmpty = computed(
  () => childGroups.value.length === 0 && members.value.length === 0 && mode.value !== 'create',
)
const canNest = computed(() => props.depth < TEAM_GROUP_MAX_DEPTH)

function toggleCollapsed(): void {
  collapsed.value = !collapsed.value
  const ids = readCollapsedGroupIds()
  const next = collapsed.value
    ? ids.includes(props.group.id)
      ? ids
      : [...ids, props.group.id]
    : ids.filter((id) => id !== props.group.id)
  writeCollapsedGroupIds(next)
}

function startCreateChild(): void {
  menuOpen.value = false
  mode.value = 'create'
  collapsed.value = false
}

async function onCreateChildSave(name: string): Promise<void> {
  mode.value = 'idle'
  const error = await teamStore.createGroup(name, props.group.id)
  if (error) mode.value = 'create'
}

function startRename(): void {
  menuOpen.value = false
  mode.value = 'rename'
}

async function onRenameSave(name: string): Promise<void> {
  mode.value = 'idle'
  const error = await teamStore.renameGroup(props.group.id, name)
  if (error) mode.value = 'rename'
}

async function onDelete(): Promise<void> {
  menuOpen.value = false
  await teamStore.deleteGroup(props.group.id)
}

/** 菜单里的移动目标：除自己与自己的子孙外全部分组（深度用于缩进）。 */
const moveTargets = computed(() => {
  const descendants = new Set<string>([props.group.id])
  let changed = true
  while (changed) {
    changed = false
    for (const entry of teamStore.layout.groups) {
      if (
        entry.parentId !== null &&
        descendants.has(entry.parentId) &&
        !descendants.has(entry.id)
      ) {
        descendants.add(entry.id)
        changed = true
      }
    }
  }
  return flattenTeamGroups(teamStore.layout.groups).filter(
    (entry) => !descendants.has(entry.id),
  )
})

async function moveGroupTo(parentId: string | null): Promise<void> {
  menuOpen.value = false
  if (parentId !== props.group.parentId) {
    await teamStore.moveGroup(props.group.id, parentId)
  }
}

function onHeaderDragOver(): void {
  memberDropHover.value = true
}

function onBodyDragOver(): void {
  memberDropHover.value = true
}

function onDrop(event: DragEvent, groupId: string): void {
  memberDropHover.value = false
  const draggedId = readDraggedTeammateId(event)
  if (!draggedId) return
  const currentGroup = teamStore.layout.memberAssignments[draggedId] ?? null
  if (currentGroup === groupId) return
  void teamStore.moveMember(draggedId, groupId)
}
</script>

<style scoped lang="scss">
@mixin reset-button {
  background: none;
  border: none;
  cursor: pointer;
  font-family: inherit;
}

.team-group {
  display: flex;
  flex-direction: column;
}

.group-header {
  display: flex;
  align-items: center;
  gap: 2px;
  border-radius: var(--radius-md);
  transition: background var(--transition-fast), box-shadow var(--transition-fast);

  &:hover {
    background: var(--surface-glass-hover);
  }

  &.is-drop-target {
    box-shadow: inset 0 0 0 1.5px var(--accent-primary);
    background: color-mix(in srgb, var(--accent-primary) 10%, transparent);
  }
}

.group-toggle {
  @include reset-button;
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 4px 6px;
  border-radius: var(--radius-md);
  color: var(--text-primary);
  text-align: left;

  &:focus-visible {
    outline: 2px solid var(--accent-primary);
    outline-offset: -2px;
  }
}

.chevron {
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  transform: rotate(90deg);
  transition: transform var(--transition-fast);

  &.collapsed {
    transform: rotate(0deg);
  }
}

.group-name {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.group-count {
  font-size: 10px;
  color: var(--text-muted);
  background: var(--surface-glass);
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-full);
  padding: 0 5px;
  line-height: 15px;
}

.group-actions {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-right: 4px;
}

.action-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: all var(--transition-fast);

  &:hover:not(:disabled) {
    background: var(--surface-glass);
    color: var(--text-primary);
  }

  &:disabled {
    opacity: 0.35;
    cursor: default;
  }
}

.menu-wrapper {
  position: relative;
}

.dropdown-menu {
  position: absolute;
  top: calc(100% + 4px);
  right: 0;
  z-index: 100;
  min-width: 150px;
  padding: 4px;
  background: var(--bg-elevated);
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-lg);
}

.menu-label {
  padding: 6px 9px 3px;
  font-size: 10px;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.menu-item-indent {
  flex-shrink: 0;
}

.menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 7px 9px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-primary);
  font-size: 12.5px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background var(--transition-fast);

  &:hover {
    background: var(--surface-glass-hover);
  }

  &.destructive {
    color: var(--error);

    &:hover {
      background: var(--error-bg);
    }
  }
}

.menu-divider {
  height: 1px;
  margin: 4px 0;
  background: var(--surface-border);
}

.group-body {
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin-left: 11px;
  padding-left: 4px;
  border-left: 1px solid var(--surface-border);
  border-radius: var(--radius-sm);
  transition: box-shadow var(--transition-fast), background var(--transition-fast);

  &.is-drop-target {
    box-shadow: inset 0 0 0 1.5px var(--accent-primary);
    background: color-mix(in srgb, var(--accent-primary) 8%, transparent);
  }
}

.group-list,
.group-members {
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.group-empty {
  padding: 4px 10px;
  font-size: 11px;
  color: var(--text-muted);
  font-style: italic;
}

.dropdown-enter-active,
.dropdown-leave-active {
  transition: all 0.15s ease-out;
}

.dropdown-enter-from,
.dropdown-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}
</style>
