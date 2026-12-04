<template>
  <div
    class="teammate-row-wrap"
    :class="{
      'is-dragging': dragging,
      'is-drop-before': dropHover,
    }"
    :draggable="dragArmed"
    @dragstart="onDragStart"
    @dragover.prevent="onDragOver"
    @dragleave="dropHover = false"
    @drop.prevent="onDrop"
    @dragend="onDragEnd"
  >
    <div class="row-drag-zone">
      <button
        class="row-grip"
        type="button"
        :title="t('team.groupDragHint')"
        :aria-label="t('team.groupDragHint')"
        @mousedown="armDrag"
      >
        <GripVertical :size="12" />
      </button>
    </div>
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
        <!-- PA-12 #141：状态点按投影状态渲染，而非原始 teammate.status -->
        <span
          class="status-dot"
          :class="`status-${sidebarState.kind}`"
          :title="stateLabel"
          aria-hidden="true"
        ></span>
      </span>
      <span class="teammate-main">
        <span class="teammate-heading">
          <span class="teammate-name" dir="auto">{{ teammate.name }}</span>
          <span v-if="teammate.title" class="role-badge" dir="auto">{{ teammate.title }}</span>
        </span>
        <span class="teammate-preview">{{ statePreview }}</span>
      </span>
      <span class="teammate-meta">
        <!-- PA-12 #141：未读徽标 -->
        <span
          v-if="sidebarState.kind === 'unread'"
          class="unread-badge"
          data-testid="teammate-unread-badge"
          :title="t('team.unreadBadge', { count: sidebarState.count })"
        >{{ sidebarState.count }}</span>
        <!-- PA-12 #141：等待徽标（图标 + 闪烁） -->
        <span
          v-else-if="sidebarState.kind === 'waiting'"
          class="wait-indicator"
          data-testid="teammate-wait-indicator"
          :title="stateLabel"
          aria-hidden="true"
        >
          <CircleDot :size="12" />
        </span>
        <!-- PA-12 #141：工作中动画点 -->
        <span
          v-else-if="sidebarState.kind === 'working'"
          class="working-dots"
          data-testid="teammate-working-indicator"
          aria-hidden="true"
        >
          <i></i><i></i><i></i>
        </span>
        <span class="teammate-time">{{ formatRelativeTime(teammate.updatedAt) }}</span>
      </span>
    </button>
    <button
      ref="menuAnchor"
      class="row-menu-btn"
      type="button"
      :title="t('team.groupMoveTo')"
      :aria-label="t('team.groupMoveTo')"
      :aria-expanded="menuOpen"
      :data-testid="`teammate-move-btn-${teammate.id}`"
      @click.stop="menuOpen = !menuOpen"
    >
      <FolderInput :size="13" />
    </button>
    <PopoverPanel :open="menuOpen" :anchor="menuAnchor" @close="menuOpen = false">
      <div class="move-menu" role="menu">
        <button
          class="menu-item"
          type="button"
          role="menuitem"
          :class="{ current: currentGroupId === null }"
          data-testid="move-to-ungrouped"
          @click="moveTo(null)"
        >
          {{ t('team.groupUngrouped') }}
        </button>
        <div v-if="groups.length > 0" class="menu-divider" />
        <p v-else class="menu-hint" data-testid="move-to-empty-hint">
          {{ t('team.groupMoveToEmpty') }}
        </p>
        <button
          v-for="entry in groups"
          :key="entry.id"
          class="menu-item"
          type="button"
          role="menuitem"
          :class="{ current: entry.id === currentGroupId }"
          :data-testid="`move-to-${entry.id}`"
          @click="moveTo(entry.id)"
        >
          <span class="menu-item-indent" :style="{ width: `${entry.depth * 10}px` }" aria-hidden="true"></span>
          {{ entry.name }}
        </button>
        <div class="menu-divider" aria-hidden="true"></div>
        <button
          class="menu-item danger"
          type="button"
          role="menuitem"
          data-testid="archive-teammate"
          @click="openArchive"
        >
          <Archive :size="13" aria-hidden="true" />
          <span>{{ t('team.archiveTeammate') }}</span>
        </button>
      </div>
    </PopoverPanel>
    <TeammateArchiveDialog
      v-if="archiveOpen"
      :teammate="teammate"
      @close="archiveOpen = false"
      @archived="onArchived"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Archive, CircleDot, FolderInput, GripVertical } from 'lucide-vue-next'
import PopoverPanel from '@/components/common/PopoverPanel.vue'
import { useTeamStore } from '@/stores/team'
import { useAppStore } from '@/stores/app'
import { useTeamDmStore } from '@/stores/teamDm'
import { useTurnStore } from '@/stores/turn'
import { formatRelativeTime } from '@/utils/chat-list-utils'
import { readDraggedTeammateId, teamMemberDndPayload } from '@/utils/teamSidebarDnd'
import { flattenTeamGroups } from '@/utils/teamSidebarOrder'
import { projectTeammateSidebarState } from '@/lib/teammateStatusProjection'
import { decideTeammateNotification } from '@/lib/teammateNotifyDecision'
import { api } from '@/services/electronAPI'
import type { TeammateStatus, TeammateSummary } from '@/shared/channels/team'
import TeammateArchiveDialog from './TeammateArchiveDialog.vue'
import TeammateAvatar from './TeammateAvatar.vue'

// PA-13 #142：通知去重集合 — 模块级，同一队友同一类别在窗口内只通知一次。
// 5 秒后自动过期清理（与 waitNotification.ts 的 NOTIFY_DEDUPE_MS 一致）。
const TEAMMATE_NOTIFY_DEDUPE_MS = 5_000
const teammateNotifiedKeys = new Map<string, number>()

const props = defineProps<{
  teammate: TeammateSummary
}>()

const { t } = useI18n()
const teamStore = useTeamStore()
const appStore = useAppStore()
const teamDm = useTeamDmStore()
const turnStore = useTurnStore()

const menuOpen = ref(false)
const menuAnchor = ref<HTMLElement | null>(null)
const dragArmed = ref(false)
const dragging = ref(false)
const dropHover = ref(false)
/** 归档确认对话框（PA-07）：从行菜单打开。 */
const archiveOpen = ref(false)

/** 该行当前所在分组；null = 未分组（根区）。 */
const currentGroupId = computed<string | null>(
  () => teamStore.layout.memberAssignments[props.teammate.id] ?? null,
)

/** 平铺后的分组列表（带深度缩进），供「移动到」菜单使用。 */
const groups = computed(() => flattenTeamGroups(teamStore.layout.groups))

function tabIdOf(teammate: TeammateSummary): string {
  return `teammate-${teammate.id}`
}

// ── PA-12 #141：状态投影 ──
// 从多信号（持久状态、未读数、流式、Attention）计算互斥的侧边栏状态。
const dmSession = computed(() => teamDm.dmSessionByTeammate(props.teammate.id))
const isStreaming = computed(() =>
  dmSession.value ? turnStore.getIsLoading(dmSession.value.id) : false,
)
const unreadCount = computed(() => teamDm.unreadCount(props.teammate.id))

const sidebarState = computed(() =>
  projectTeammateSidebarState({
    teammateId: props.teammate.id,
    status: props.teammate.status,
    unreadCount: unreadCount.value,
    isStreaming: isStreaming.value,
  }),
)

/** 投影状态的 i18n 标签（用于 title 属性）。 */
const stateLabel = computed(() => {
  const state = sidebarState.value
  switch (state.kind) {
    case 'idle':
      return t('team.status.idle')
    case 'working':
      return t('team.status.working')
    case 'waiting':
      return t('team.status.waiting')
    case 'unread':
      return t('team.unreadBadge', { count: state.count })
  }
})

/** 投影状态的预览文案（行副标题）。 */
const statePreview = computed(() => {
  const state = sidebarState.value
  switch (state.kind) {
    case 'waiting':
      return t('team.status.waiting')
    case 'working':
      return t('team.status.working')
    case 'unread':
      return t('team.unreadPreview', { count: state.count })
    default:
      return t('team.sidebarSummaryEmpty')
  }
})

// ── 未读计数增量：DM 不在前台时，助手回复完成触发 +1 ──
// 监控流式状态从 true→false 的下降沿：一轮回复刚结束，如果 DM 不在前台，
// 未读 +1。在前景时由 watch(activeCenterTab) 自动清零，不在此处诚零。
watch(isStreaming, (now, was) => {
  if (was && !now && !teamDm.isDmActive(props.teammate.id)) {
    teamDm._incrementUnread(props.teammate.id)
  }
})

// ── PA-13 #142：队友状态变化时触发系统通知 ──
// 仅当状态转入 waiting 或 failed 时通知；普通回复不通知，只增未读。
// DM 在前台时抑制通知（用户已看到）。同一类别在去重窗口内不重复。
watch(
  () => props.teammate.status,
  (current: TeammateStatus, prev: TeammateStatus) => {
    // 清理过期去重条目
    const now = Date.now()
    for (const [key, ts] of teammateNotifiedKeys) {
      if (now - ts > TEAMMATE_NOTIFY_DEDUPE_MS) teammateNotifiedKeys.delete(key)
    }

    const session = dmSession.value
    const sessionId = session?.id ?? ''
    if (!sessionId) return

    // 从去重 Map 构建当前有效的 Set
    const notifiedKinds = new Set<string>(teammateNotifiedKeys.keys())

    const decision = decideTeammateNotification({
      teammateId: props.teammate.id,
      sessionId,
      prevState: prev,
      currentState: current,
      isDmActive: teamDm.isDmActive(props.teammate.id),
      notifiedKinds,
      archivedAt: props.teammate.archivedAt,
    })

    if (decision.action === 'notify') {
      teammateNotifiedKeys.set(decision.dedupKey, now)
      const name = props.teammate.name
      const title = decision.kind === 'waiting'
        ? String(t('team.notify.waitingTitle', { name }))
        : String(t('team.notify.failedTitle', { name }))
      const message = decision.kind === 'waiting'
        ? String(t('team.notify.waitingBody'))
        : String(t('team.notify.failedBody'))
      api.showNotification({ title, message, sessionId: decision.sessionId })
    }
  },
)

function rowTitle(teammate: TeammateSummary): string {
  return teammate.title ? `${teammate.name} · ${teammate.title}` : teammate.name
}

function onDragStart(event: DragEvent): void {
  if (!dragArmed.value) {
    event.preventDefault()
    return
  }
  event.dataTransfer?.setData('text/plain', teamMemberDndPayload(props.teammate.id))
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
  dragging.value = true
}

/** 松手可能发生在把手之外（改主意了），只听把手自己的 mouseup 会让行永久保持可拖。 */
function armDrag(): void {
  dragArmed.value = true
  window.addEventListener('mouseup', disarmDrag, { once: true })
}

function disarmDrag(): void {
  dragArmed.value = false
  window.removeEventListener('mouseup', disarmDrag)
}

function onDragOver(): void {
  dropHover.value = true
}

/** 落在本行上 = 插到该行之前（同组锚点；主进程再校验）。 */
function onDrop(event: DragEvent): void {
  dropHover.value = false
  const draggedId = readDraggedTeammateId(event)
  if (!draggedId || draggedId === props.teammate.id) return
  void teamStore.moveMember(draggedId, currentGroupId.value, props.teammate.id)
}

function onDragEnd(): void {
  disarmDrag()
  dragging.value = false
}

function moveTo(groupId: string | null): void {
  menuOpen.value = false
  if (groupId !== currentGroupId.value) {
    void teamStore.moveMember(props.teammate.id, groupId)
  }
}

function openArchive(): void {
  menuOpen.value = false
  archiveOpen.value = true
}

function onArchived(): void {
  archiveOpen.value = false
}

onUnmounted(() => window.removeEventListener('mouseup', disarmDrag))
</script>

<style scoped lang="scss">
@mixin reset-button {
  background: none;
  border: none;
  cursor: pointer;
  font-family: inherit;
}

.teammate-row-wrap {
  position: relative;
  display: flex;
  align-items: center;
  border-radius: var(--radius-md);
  transition: background var(--transition-fast);

  &:hover {
    .row-grip,
    .row-menu-btn {
      opacity: 1;
    }
  }

  &.is-dragging {
    opacity: 0.35;
  }

  &.is-drop-before::before {
    content: '';
    position: absolute;
    left: 6px;
    right: 6px;
    top: -1px;
    height: 2px;
    border-radius: var(--radius-full);
    background: var(--accent-primary);
    z-index: 1;
  }
}

.row-drag-zone {
  display: flex;
  align-items: center;
  flex-shrink: 0;
}

.row-grip {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 26px;
  flex-shrink: 0;
  border: none;
  background: transparent;
  color: var(--text-muted);
  opacity: 0;
  cursor: grab;
  transition: opacity var(--transition-fast);

  &:active {
    cursor: grabbing;
  }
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

.row-menu-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 22px;
  margin-right: 4px;
  flex-shrink: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  opacity: 0;
  cursor: pointer;
  transition: all var(--transition-fast);

  &:hover {
    background: var(--surface-glass);
    color: var(--text-primary);
  }
}

.teammate-avatar {
  position: relative;
  display: inline-flex;
}

// PA-12 #141：状态点按投影状态渲染（idle / working / waiting / unread）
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
    animation: status-pulse 1.6s ease-in-out infinite;
  }

  &.status-unread {
    background: var(--accent-primary);
  }
}

@keyframes status-pulse {
  0%, 100% { opacity: 1; }
  50% { opacity: 0.5; }
}

// 未读徽标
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

// 等待指示器
.wait-indicator {
  display: flex;
  align-items: center;
  color: var(--warning);
  animation: status-pulse 1.6s ease-in-out infinite;
}

// 工作中动画点（三点跳动）
.working-dots {
  display: inline-flex;
  align-items: center;
  gap: 2px;

  i {
    width: 4px;
    height: 4px;
    border-radius: 50%;
    background: var(--success);
    animation: working-bounce 1s ease-in-out infinite;
  }

  i:nth-child(2) { animation-delay: 0.15s; }
  i:nth-child(3) { animation-delay: 0.3s; }
}

@keyframes working-bounce {
  0%, 80%, 100% { opacity: 0.3; transform: scale(0.8); }
  40% { opacity: 1; transform: scale(1); }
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

.move-menu {
  display: flex;
  flex-direction: column;
  padding: 4px;
  min-width: 160px;
}

.menu-item {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 7px 9px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: all var(--transition-fast);

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  &.current {
    color: var(--accent-primary);
    font-weight: 600;
  }
}

.menu-item-indent {
  flex-shrink: 0;
}

.menu-item.danger {
  gap: 6px;
  color: var(--error);

  &:hover {
    background: color-mix(in srgb, var(--error) 10%, transparent);
    color: var(--error);
  }
}

.menu-hint {
  padding: 7px 9px;
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
}

.menu-divider {
  height: 1px;
  margin: 4px 2px;
  background: var(--surface-border);
}
</style>
