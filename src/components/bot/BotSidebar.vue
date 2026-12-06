<template>
  <aside class="bot-sidebar">
    <!-- 顶部：标题 + 搜索 + 返回 -->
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
      <!-- 搜索 -->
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
            <TeammateAvatar seed="router" :size="32" :label="t('sidebar.botView.sidebar.router')" />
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
          <button class="section-add" :title="t('sidebar.botView.sidebar.addAgent')" @click="$emit('add-agent')">
            <Plus :size="12" />
          </button>
        </div>
        <p v-if="filteredTeammates.length === 0" class="section-empty">
          {{ t('sidebar.botView.sidebar.emptyAgents') }}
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
              :size="32"
              :label="tm.name"
            />
            <span class="status-dot" :class="`status-${teammateState(tm.id)}`" aria-hidden="true"></span>
          </span>
          <span class="row-main">
            <span class="row-name" dir="auto">{{ tm.name }}</span>
            <span v-if="tm.title" class="row-role" dir="auto">{{ tm.title }}</span>
          </span>
          <span v-if="teammateBadge(tm.id) > 0" class="unread-badge">{{ teammateBadge(tm.id) }}</span>
        </button>
      </div>

      <!-- 频道列表 -->
      <div v-if="channels.length > 0" class="sidebar-section">
        <div class="section-label">
          <span>{{ t('sidebar.botView.sidebar.channels') }}</span>
          <button class="section-add" :title="t('sidebar.botView.sidebar.addChannel')" @click="$emit('add-channel')">
            <Plus :size="12" />
          </button>
        </div>
        <p v-if="filteredChannels.length === 0" class="section-empty">
          {{ t('sidebar.botView.sidebar.emptyChannels') }}
        </p>
        <button
          v-for="ch in filteredChannels"
          :key="ch.channel.id"
          class="sidebar-row channel-row"
          :class="{ active: selectedKind === 'channel' && selectedId === ch.channel.id }"
          @click="selectChannel(ch.channel.id, ch.channel.name)"
        >
          <span class="row-avatar channel-icon">
            <Hash :size="16" />
          </span>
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
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/stores/app'
import { useTeamStore } from '@/stores/team'
import { useChannelStore } from '@/stores/channel'
import { useSuperAgentStore } from '@/stores/superAgent'
import { sortTeammatesByLayoutOrder } from '@/utils/teamSidebarOrder'
import type { TeammateSummary, ChannelSidebarItem } from '@/shared/channels/team'
import type { SuperAgentTicketCard } from '@/shared/channels/superAgent'
import TeammateAvatar from '../team/TeammateAvatar.vue'
import { ArrowLeft, Search, X, Plus, Hash, Ticket as TicketIcon } from 'lucide-vue-next'

defineEmits<{
  'add-agent': []
  'add-channel': []
}>()

const { t } = useI18n()
const appStore = useAppStore()
const teamStore = useTeamStore()
const channelStore = useChannelStore()
const superAgentStore = useSuperAgentStore()

const searchQuery = ref('')
const selectedKind = ref<'router' | 'teammate' | 'channel' | 'ticket'>('router')
const selectedId = ref<string>('')

// ── 数据加载 ──
onMounted(() => {
  void teamStore.ensureLoaded()
  void channelStore.ensureLoaded()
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

// ── 队友状态与徽标（简化版，复用 team DM 的投影逻辑）──
function teammateState(_id: string): 'idle' | 'working' | 'waiting' {
  // 简化：无运行中工单时 idle，有工单时 working
  return 'idle'
}

function teammateBadge(_id: string): number {
  return 0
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
  selectedKind.value = 'router'
  selectedId.value = ''
  appStore.openRouterTab()
}

function selectTeammate(id: string, name: string) {
  selectedKind.value = 'teammate'
  selectedId.value = id
  appStore.openTeammateTab(id, name)
}

function selectChannel(id: string, name: string) {
  selectedKind.value = 'channel'
  selectedId.value = id
  appStore.openChannelTab(id, name)
}

function selectTicket(ticketId: string, title: string) {
  selectedKind.value = 'ticket'
  selectedId.value = ticketId
  appStore.openWorkerTab(ticketId, title)
}
</script>

<style scoped lang="scss">
.bot-sidebar {
  display: flex;
  flex-direction: column;
  min-width: 200px;
  max-width: 360px;
  height: 100%;
  background: var(--bg-secondary);
  border-right: 1px solid var(--surface-border);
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

.search-bar {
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

.bot-sidebar-body {
  flex: 1;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 0 8px 8px;
}

.sidebar-section {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.section-label {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 8px 4px;
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-muted);
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.section-add {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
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

.section-empty {
  padding: 4px 8px;
  font-size: 11.5px;
  color: var(--text-muted);
}

.sidebar-row {
  display: grid;
  grid-template-columns: 32px minmax(0, 1fr) auto;
  gap: 10px;
  align-items: center;
  padding: 7px 8px;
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

.status-dot {
  position: absolute;
  right: -2px;
  bottom: -2px;
  width: 10px;
  height: 10px;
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

.row-main {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.row-name {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.row-role {
  font-size: 10.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.row-preview {
  font-size: 11.5px;
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.channel-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--radius-md);
  background: var(--surface-glass);
  color: var(--text-muted);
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
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: var(--radius-full);
  background: var(--accent-primary);
  color: white;
  font-size: 10px;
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
