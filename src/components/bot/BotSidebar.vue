<template>
  <aside class="bot-sidebar">
    <!-- 顶部：标题 + 搜索 + 新建按钮（参考 openbot SidebarTopbar + SidebarSearch） -->
    <div class="bot-sidebar-header">
      <div class="header-top">
        <h2 class="header-title">{{ t('sidebar.botView.title') }}</h2>
        <button
          class="back-btn"
          :title="t('sidebar.botView.sidebar.backToChat')"
          :aria-label="t('sidebar.botView.sidebar.backToChat')"
          @click="appStore.exitBotView()"
        >
          <ArrowLeft :size="16" />
        </button>
      </div>
      <!-- 搜索 + 新建按钮行（openbot SidebarSearch 布局） -->
      <div class="search-row">
        <div class="search-bar">
          <Search :size="13" />
          <input
            v-model="searchQuery"
            type="text"
            class="search-input"
            :placeholder="t('sidebar.botView.sidebar.search')"
            :aria-label="t('sidebar.botView.sidebar.search')"
            @keyup.escape="searchQuery = ''"
          />
          <button
            v-if="searchQuery"
            class="search-clear"
            :aria-label="t('common.cancel')"
            @click="searchQuery = ''"
          >
            <X :size="11" />
          </button>
        </div>
        <!-- 新建按钮：下拉菜单（openbot SidebarSearch 的 + 按钮） -->
        <div class="new-menu-wrap" ref="newMenuWrap">
          <button
            class="new-button"
            :title="t('sidebar.botView.sidebar.newMenu')"
            :aria-label="t('sidebar.botView.sidebar.newMenu')"
            aria-haspopup="menu"
            :aria-expanded="newMenuOpen"
            @click="toggleNewMenu"
          >
            <Plus :size="16" />
          </button>
          <Transition name="dropdown">
            <div v-if="newMenuOpen" class="new-menu" role="menu">
              <button class="new-menu-item" role="menuitem" @click="handleNewAgent">
                <Bot :size="14" />
                <span>{{ t('sidebar.botView.sidebar.newAgent') }}</span>
              </button>
              <button class="new-menu-item" role="menuitem" @click="handleNewChannel">
                <Hash :size="14" />
                <span>{{ t('sidebar.botView.sidebar.newChannel') }}</span>
              </button>
              <div class="new-menu-divider" />
              <button class="new-menu-item" role="menuitem" @click="handleNewFolder">
                <FolderPlus :size="14" />
                <span>{{ t('sidebar.botView.sidebar.newFolder') }}</span>
              </button>
            </div>
          </Transition>
        </div>
      </div>
    </div>

    <!-- 列表区域 -->
    <div class="bot-sidebar-body">
      <!-- Router 固定第一位 -->
      <div class="sidebar-section">
        <button
          class="sidebar-row router-row"
          :class="{ active: selectedKind === 'router' }"
          @click="selectRouter"
        >
          <span class="row-avatar">
            <TeammateAvatar seed="router" :size="40" :label="t('sidebar.botView.sidebar.router')" />
            <span class="status-dot" :class="`status-${routerState}`" aria-hidden="true"></span>
          </span>
          <span class="row-main">
            <span class="row-name">{{ t('sidebar.botView.sidebar.router') }}</span>
            <span class="row-preview">{{ t('team.routerPreview') }}</span>
          </span>
          <span v-if="routerBadge > 0" class="unread-badge">{{ routerBadge }}</span>
        </button>
      </div>

      <!-- 队友列表 -->
      <div class="sidebar-section">
        <div class="section-label">
          <span>{{ t('sidebar.botView.sidebar.agents') }}</span>
        </div>
        <!-- 空状态引导（参考 openbot SidebarEmptyState） -->
        <div v-if="sortedTeammates.length === 0 && !searchQuery" class="empty-state">
          <div class="empty-state-icon">
            <UserPlus :size="20" />
          </div>
          <p class="empty-state-text">{{ t('sidebar.botView.sidebar.emptyAgentsHint') }}</p>
          <button class="empty-state-action" @click="handleNewAgent">
            <Plus :size="12" />
            <span>{{ t('sidebar.botView.sidebar.newAgent') }}</span>
          </button>
        </div>
        <p v-else-if="filteredTeammates.length === 0 && searchQuery" class="section-empty">
          {{ t('sidebar.botView.sidebar.noSearchResult') }}
        </p>
        <button
          v-for="tm in filteredTeammates"
          :key="tm.id"
          class="sidebar-row"
          :class="{ active: selectedKind === 'teammate' && selectedId === tm.id }"
          @click="selectTeammate(tm.id, tm.name)"
        >
          <span class="row-avatar">
            <TeammateAvatar
              :seed="tm.avatarSeed"
              :hue="tm.avatarHue"
              :color="tm.avatarColor"
              :url="tm.avatarUrl"
              :shape="tm.avatarShape"
              :face="tm.avatarFace"
              :size="40"
              :label="tm.name"
            />
            <span class="status-dot" :class="`status-${teammateState(tm.id)}`" aria-hidden="true"></span>
          </span>
          <span class="row-main">
            <span class="row-name" dir="auto">{{ tm.name }}</span>
            <span v-if="tm.title" class="row-role" dir="auto">{{ tm.title }}</span>
            <span v-else-if="teammateTicketInfo(tm.id)" class="row-preview">{{ teammateTicketInfo(tm.id) }}</span>
          </span>
          <span v-if="teammateBadge(tm.id) > 0" class="unread-badge">{{ teammateBadge(tm.id) }}</span>
        </button>
      </div>

      <!-- 频道列表 -->
      <div v-if="channels.length > 0" class="sidebar-section">
        <div class="section-label">
          <span>{{ t('sidebar.botView.sidebar.channels') }}</span>
        </div>
        <p v-if="filteredChannels.length === 0" class="section-empty">
          {{ t('sidebar.botView.sidebar.noSearchResult') }}
        </p>
        <button
          v-for="ch in filteredChannels"
          :key="ch.channel.id"
          class="sidebar-row channel-row"
          :class="{ active: selectedKind === 'channel' && selectedId === ch.channel.id }"
          @click="selectChannel(ch.channel.id, ch.channel.name)"
        >
          <ChannelAvatar :members="ch.members" :size="46" :max-avatars="3" layout="cluster" />
          <span class="row-main">
            <span class="row-name">{{ ch.channel.name }}</span>
            <span class="row-preview">{{ channelPreview(ch) }}</span>
          </span>
          <span v-if="channelBadge(ch) > 0" class="unread-badge">{{ channelBadge(ch) }}</span>
        </button>
      </div>

      <!-- 工单列表 -->
      <div v-if="ticketCards.length > 0" class="sidebar-section">
        <div class="section-label">
          <span>{{ t('sidebar.botView.sidebar.tickets') }}</span>
        </div>
        <p v-if="filteredTickets.length === 0" class="section-empty">
          {{ t('sidebar.botView.sidebar.noSearchResult') }}
        </p>
        <button
          v-for="card in filteredTickets"
          :key="card.ticketId"
          class="sidebar-row ticket-row"
          :class="{ active: selectedKind === 'ticket' && selectedId === card.ticketId }"
          @click="selectTicket(card.ticketId, card.title)"
        >
          <span class="ticket-state-icon" :class="`state-${ticketStateKey(card)}`">
            <TicketIcon :size="14" />
          </span>
          <span class="row-main">
            <span class="row-name">{{ card.title }}</span>
            <span class="row-preview">{{ t(`sidebar.botView.sidebar.ticket${ticketStateLabel(card)}`) }}</span>
          </span>
        </button>
      </div>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/stores/app'
import { useTeamStore } from '@/stores/team'
import { useChannelStore } from '@/stores/channel'
import { useChatSessionStore } from '@/stores/chatSession'
import { useSuperAgentStore } from '@/stores/superAgent'
import { sortTeammatesByLayoutOrder } from '@/utils/teamSidebarOrder'
import type { TeammateSummary, ChannelSidebarItem } from '@/shared/channels/team'
import type { SuperAgentTicketCard } from '@/shared/channels/superAgent'
import TeammateAvatar from '../team/TeammateAvatar.vue'
import ChannelAvatar from '../team/ChannelAvatar.vue'
import { ArrowLeft, Search, X, Plus, Ticket as TicketIcon, Bot, UserPlus, FolderPlus, Hash } from 'lucide-vue-next'

const emit = defineEmits(['addAgent', 'addChannel', 'addFolder'])

const { t } = useI18n()
const appStore = useAppStore()
const teamStore = useTeamStore()
const channelStore = useChannelStore()
const sessionStore = useChatSessionStore()
const superAgentStore = useSuperAgentStore()

const searchQuery = ref('')
const TEAMMATE_TOPIC_TAB_PREFIX = 'teammate-topic-'

const selectedKind = computed<'router' | 'teammate' | 'channel' | 'ticket'>(() => {
  const tab = appStore.activeCenterTab
  if (tab.startsWith(TEAMMATE_TOPIC_TAB_PREFIX)) return 'teammate'
  if (tab.startsWith('teammate-') && tab !== 'teammate-router') return 'teammate'
  if (tab.startsWith('channel-')) return 'channel'
  if (tab.startsWith('worker:')) return 'ticket'
  return 'router'
})
const selectedId = computed(() => {
  const tab = appStore.activeCenterTab
  if (tab.startsWith(TEAMMATE_TOPIC_TAB_PREFIX)) {
    // 话题 tab 的 id 是会话 id：从话题会话反查队友，保持队友行高亮
    return sessionStore.getSession(tab.slice(TEAMMATE_TOPIC_TAB_PREFIX.length))?.dmTeammateId ?? ''
  }
  if (selectedKind.value === 'teammate') return tab.slice('teammate-'.length)
  if (selectedKind.value === 'channel') return tab.slice('channel-'.length)
  if (selectedKind.value === 'ticket') return tab.slice('worker:'.length)
  return ''
})
const newMenuOpen = ref(false)
const newMenuWrap = ref<HTMLElement | null>(null)

// ── 数据加载 ──
onMounted(() => {
  void teamStore.ensureLoaded()
  void channelStore.ensureLoaded()
})

// ── 新建菜单（参考 openbot SidebarSearch 的 DropdownMenu）──
function toggleNewMenu() {
  newMenuOpen.value = !newMenuOpen.value
}

function closeNewMenu() {
  newMenuOpen.value = false
}

function handleNewAgent() {
  closeNewMenu()
  emit('addAgent')
}

function handleNewChannel() {
  closeNewMenu()
  emit('addChannel')
}

function handleNewFolder() {
  closeNewMenu()
  emit('addFolder')
}

// 点击外部关闭下拉菜单
function handleClickOutside(e: MouseEvent) {
  if (newMenuWrap.value && !newMenuWrap.value.contains(e.target as Node)) {
    closeNewMenu()
  }
}

onMounted(() => {
  document.addEventListener('click', handleClickOutside)
})

onUnmounted(() => {
  document.removeEventListener('click', handleClickOutside)
})

// ── Router ──
const routerBadge = computed(() =>
  superAgentStore.attentionCount
  + superAgentStore.reviewRemindedCount
  + superAgentStore.healthProblemCount,
)

const routerState = computed<'idle' | 'working' | 'waiting'>(() => {
  if (routerBadge.value > 0) return 'waiting'
  if (superAgentStore.routerRunning) return 'working'
  return 'idle'
})

// ── 队友 ──
const activeTeammates = computed<TeammateSummary[]>(() =>
  teamStore.teammates.filter((tm) => tm.archivedAt === null),
)

const groupedMemberIds = computed(
  () => new Set(Object.keys(teamStore.layout.memberAssignments)),
)

const sortedTeammates = computed<TeammateSummary[]>(() =>
  sortTeammatesByLayoutOrder(
    activeTeammates.value.filter((tm) => !groupedMemberIds.value.has(tm.id)),
    teamStore.layout.memberOrder,
  ),
)

// ── 频道 ──
const channels = computed(() => channelStore.channels)

// ── 工单 ──
const ticketCards = computed<SuperAgentTicketCard[]>(() =>
  superAgentStore.ticketBoard?.tickets ?? [],
)

// ── 搜索过滤 ──
const query = computed(() => searchQuery.value.trim().toLowerCase())

const filteredTeammates = computed(() => {
  if (!query.value) return sortedTeammates.value
  return sortedTeammates.value.filter((tm) =>
    tm.name.toLowerCase().includes(query.value) ||
    (tm.title ?? '').toLowerCase().includes(query.value),
  )
})

const filteredChannels = computed(() => {
  if (!query.value) return channels.value
  return channels.value.filter((ch) =>
    ch.channel.name.toLowerCase().includes(query.value),
  )
})

const filteredTickets = computed(() => {
  if (!query.value) return ticketCards.value
  return ticketCards.value.filter((card) =>
    card.title.toLowerCase().includes(query.value),
  )
})

// ── 队友状态与徽标 ──
function teammateState(_id: string): 'idle' | 'working' | 'waiting' {
  // 检查该队友是否有正在执行的工单
  const hasActiveTicket = ticketCards.value.some(
    (card) => card.state === 'working' || card.state === 'preparing',
  )
  return hasActiveTicket ? 'working' : 'idle'
}

function teammateBadge(_id: string): number {
  return 0
}

/** 队友行的工单预览文本 */
function teammateTicketInfo(_teammateId: string): string | null {
  // 当前工单卡片没有直接关联 teammateId 字段
  // 后续可通过 workerSessionId → teammateId 映射来补全
  return null
}

// ── 频道预览与徽标 ──
function channelPreview(item: ChannelSidebarItem): string {
  return item.lastMessage?.body ?? t('team.channelNoMessages')
}

function channelBadge(item: ChannelSidebarItem): number {
  return item.unreadCount
}

// ── 工单状态 ──
function ticketStateKey(card: SuperAgentTicketCard): string {
  const state = card.state
  if (state === 'working' || state === 'preparing') return 'running'
  if (state === 'queued') return 'queued'
  if (state === 'review') return 'review'
  if (state === 'failed') return 'failed'
  if (state === 'completed') return 'completed'
  return 'idle'
}

function ticketStateLabel(card: SuperAgentTicketCard): string {
  const key = ticketStateKey(card)
  return key.charAt(0).toUpperCase() + key.slice(1)
}

// ── 选择操作 ──
function selectRouter() {
  appStore.openRouterTab()
}

function selectTeammate(id: string, name: string) {
  appStore.openTeammateTab(id, name)
}

function selectChannel(id: string, name: string) {
  appStore.openChannelTab(id, name)
}

function selectTicket(ticketId: string, title: string) {
  appStore.openWorkerTab(ticketId, title)
}
</script>

<style scoped lang="scss">
.bot-sidebar {
  display: flex;
  flex-direction: column;
  min-width: 200px;
  max-width: 360px;
  // 让出上下 margin，由 flex 拉伸到与主聊天卡相同的 8px 内缩
  height: auto;
  margin: 8px 0 8px 8px;
  background: var(--bg-secondary);
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-lg);
  overflow: hidden;
  flex-shrink: 0;
}

.bot-sidebar-header {
  flex-shrink: 0;
  padding: 12px 12px 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.header-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.header-title {
  margin: 0;
  font-size: var(--text-base-plus);
  font-weight: 600;
  color: var(--text-primary);
}

.back-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: all var(--transition-fast);

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }
}

// ── 搜索行：搜索框 + 新建按钮并排（参考 openbot SidebarSearch）──
.search-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-right: 2px;
}

.search-bar {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 8px;
  color: var(--text-muted);
  background: var(--surface-glass);
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  transition: border-color var(--transition-fast);

  &:focus-within {
    border-color: var(--accent-primary);
  }

  > svg {
    flex-shrink: 0;
  }
}

.search-input {
  flex: 1;
  min-width: 0;
  padding: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--text-primary);
  font-size: 12.5px;
  font-family: inherit;

  &::placeholder {
    color: var(--text-muted);
  }
}

.search-clear {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  border: none;
  border-radius: 50%;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: all var(--transition-fast);

  &:hover {
    color: var(--text-primary);
    background: var(--surface-glass-hover);
  }
}

// ── 新建按钮 + 下拉菜单（参考 openbot SidebarSearch 的 + 按钮）──
.new-menu-wrap {
  position: relative;
  flex-shrink: 0;
}

.new-button {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: 50%;
  background: var(--accent-primary);
  color: #fff;
  cursor: pointer;
  transition: all var(--transition-fast);
  flex-shrink: 0;

  &:hover {
    background: var(--accent-primary-hover, var(--accent-primary));
    transform: scale(1.08);
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.15);
  }

  &:focus-visible {
    outline: 2px solid var(--accent-primary);
    outline-offset: 2px;
  }
}

.new-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  min-width: 180px;
  padding: 6px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
  z-index: 100;
}

.new-menu-item {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 9px 10px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: all var(--transition-fast);

  & > svg {
    flex-shrink: 0;
    color: var(--text-muted);
  }

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);

    & > svg {
      color: var(--accent-primary);
    }
  }
}

.new-menu-divider {
  height: 1px;
  margin: 4px 0;
  background: var(--surface-border);
}

// ── 下拉动画 ──
.dropdown-enter-active,
.dropdown-leave-active {
  transition: opacity 0.15s ease, transform 0.15s ease;
}

.dropdown-enter-from,
.dropdown-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

.bot-sidebar-body {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 0 10px 12px;
}

// ── 分组块：圆角 Group 卡片（参考 openbot ui-item-group：圆角容器 + 边框 + 提升背景）──
.sidebar-section {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 4px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-lg);
  background: var(--bg-elevated);
}

.section-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 8px 5px;
  font-size: 13px;
  font-weight: 600;
  color: var(--text-muted);
  letter-spacing: 0.01em;
}

.section-empty {
  padding: 6px 8px 8px;
  font-size: 13px;
  color: var(--text-muted);
}

// ── 空状态引导（参考 openbot SidebarEmptyState）──
.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 20px 8px 12px;
}

.empty-state-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: var(--radius-lg);
  background: var(--surface-glass);
  color: var(--accent-primary);
}

.empty-state-text {
  margin: 0;
  font-size: 13px;
  color: var(--text-muted);
  text-align: center;
  line-height: 1.5;
}

.empty-state-action {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 6px 14px;
  border: 1px solid var(--accent-primary);
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--accent-primary);
  font-size: 13px;
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
  transition: all var(--transition-fast);

  &:hover {
    background: var(--accent-primary);
    color: var(--bg-elevated);
  }
}

// ── 行：openbot agent-row 规格（62px 行高、40px 头像、15px/500 名称、13px 描述）──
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
}

.row-avatar {
  position: relative;
  display: inline-flex;
}

.channel-row {
  grid-template-columns: 46px minmax(0, 1fr) auto;
}

.status-dot {
  position: absolute;
  right: -2px;
  bottom: -2px;
  width: 11px;
  height: 11px;
  border-radius: 50%;
  border: 2.5px solid var(--bg-elevated);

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

.row-preview {
  font-size: 13px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.ticket-row {
  grid-template-columns: 24px minmax(0, 1fr);
  gap: 8px;
}

.ticket-state-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border-radius: var(--radius-sm);
  color: var(--text-muted);

  &.state-running {
    color: var(--accent-primary);
  }

  &.state-queued {
    color: var(--text-muted);
  }

  &.state-review {
    color: var(--warning);
  }

  &.state-failed {
    color: var(--error);
  }

  &.state-completed {
    color: var(--success);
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

.router-row {
  margin-bottom: 2px;
}
</style>
