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
        <!-- 迁移与模板文件：原「设置 → 个人助手团队」页的独立入口 -->
        <div class="more-menu-wrap" ref="moreMenuWrap">
          <button
            class="new-button"
            :title="t('common.moreOptions')"
            :aria-label="t('common.moreOptions')"
            aria-haspopup="menu"
            :aria-expanded="moreMenuOpen"
            data-testid="bot-more-menu"
            @click="toggleMoreMenu"
          >
            <MoreHorizontal :size="16" />
          </button>
          <Transition name="dropdown">
            <div v-if="moreMenuOpen" class="new-menu" role="menu">
              <button class="new-menu-item" role="menuitem" data-testid="bot-export-transfer" @click="openTransferExport">
                <Download :size="14" />
                <span>{{ t('team.transfer.exportAction') }}</span>
              </button>
              <button class="new-menu-item" role="menuitem" data-testid="bot-import-transfer" @click="openTransferImport">
                <Upload :size="14" />
                <span>{{ t('team.transfer.importTitle') }}</span>
              </button>
              <div class="new-menu-divider" />
              <button class="new-menu-item" role="menuitem" data-testid="bot-import-template" @click="openTemplateImport">
                <FileUp :size="14" />
                <span>{{ t('team.transfer.templateImport') }}</span>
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

      <!-- 搜索模式：平铺结果，不渲染分组/置顶/隐藏 -->
      <template v-if="query">
        <div v-if="filteredAgents.length > 0" class="sidebar-section">
          <div class="section-label"><span>{{ t('sidebar.botView.sidebar.agents') }}</span></div>
          <BotAgentRow
            v-for="tm in filteredAgents"
            :key="tm.id"
            :teammate="tm"
            :active="selectedKind === 'teammate' && selectedId === tm.id"
            @select="selectTeammate(tm.id, tm.name)"
            @menu="openAgentMenu($event, tm)"
          />
        </div>
        <div v-if="filteredChannels.length > 0" class="sidebar-section">
          <div class="section-label"><span>{{ t('sidebar.botView.sidebar.channels') }}</span></div>
          <BotChannelRow
            v-for="ch in filteredChannels"
            :key="ch.channel.id"
            :channel-id="ch.channel.id"
            :name="ch.channel.name"
            :members="ch.members"
            :last-message="ch.lastMessage?.body ?? null"
            :unread="ch.unreadCount"
            :active="selectedKind === 'channel' && selectedId === ch.channel.id"
            @select="selectChannel(ch.channel.id, ch.channel.name)"
            @menu="openChannelMenu($event, ch)"
          />
        </div>
        <p
          v-if="filteredAgents.length === 0 && filteredChannels.length === 0"
          class="section-empty"
        >{{ t('sidebar.botView.sidebar.noSearchResult') }}</p>
      </template>

      <template v-else>
        <!-- 置顶（助手 + 频道统一顺序） -->
        <section v-if="resolvedPinned.length > 0" class="sidebar-section pinned-section">
          <div class="section-label"><span>{{ t('team.pinnedSection') }}</span></div>
          <div class="pinned-grid">
            <button
              v-for="entry in resolvedPinned"
              :key="`${entry.kind}:${entry.id}`"
              type="button"
              class="pinned-tile"
              :class="{ active: isPinnedEntryActive(entry) }"
              :title="entry.name"
              @click="selectPinned(entry)"
              @contextmenu.prevent="openPinnedMenu($event, entry)"
            >
              <TeammateAvatar
                v-if="entry.kind === 'agent' && entry.teammate"
                :seed="entry.teammate.avatarSeed"
                :hue="entry.teammate.avatarHue"
                :color="entry.teammate.avatarColor"
                :url="entry.teammate.avatarUrl"
                :shape="entry.teammate.avatarShape"
                :face="entry.teammate.avatarFace"
                :size="38"
                :label="entry.name"
              />
              <ChannelAvatar
                v-else-if="entry.channel"
                :members="entry.channel.members"
                :size="38"
                :max-avatars="2"
                layout="cluster"
              />
              <span class="pinned-name" dir="auto">{{ entry.name }}</span>
            </button>
          </div>
        </section>

        <!-- 队友 -->
        <div class="sidebar-section">
          <div class="section-label"><span>{{ t('sidebar.botView.sidebar.agents') }}</span></div>
          <div
            v-if="visibleAgents.length === 0 && hiddenAgents.length === 0 && !searchQuery"
            class="empty-state"
          >
            <div class="empty-state-icon">
              <UserPlus :size="20" />
            </div>
            <p class="empty-state-text">{{ t('sidebar.botView.sidebar.emptyAgentsHint') }}</p>
            <button class="empty-state-action" @click="handleNewAgent">
              <Plus :size="12" />
              <span>{{ t('sidebar.botView.sidebar.newAgent') }}</span>
            </button>
          </div>
          <template v-for="group in agentGroups" :key="group.id">
            <button
              type="button"
              class="group-header"
              :class="{ collapsed: isGroupCollapsed(group.id) }"
              :style="{ paddingLeft: `${8 + group.depth * 10}px` }"
              @click="toggleGroup(group.id)"
            >
              <ChevronDown :size="12" class="group-chevron" aria-hidden="true" />
              <span class="group-name" dir="auto">{{ group.name }}</span>
              <span class="group-count">{{ group.agents.length }}</span>
            </button>
            <template v-if="!isGroupCollapsed(group.id)">
              <BotAgentRow
                v-for="tm in group.agents"
                :key="tm.id"
                :teammate="tm"
                :active="selectedKind === 'teammate' && selectedId === tm.id"
                @select="selectTeammate(tm.id, tm.name)"
                @menu="openAgentMenu($event, tm)"
              />
            </template>
          </template>
          <BotAgentRow
            v-for="tm in ungroupedAgents"
            :key="tm.id"
            :teammate="tm"
            :active="selectedKind === 'teammate' && selectedId === tm.id"
            @select="selectTeammate(tm.id, tm.name)"
            @menu="openAgentMenu($event, tm)"
          />
        </div>

        <!-- 频道 -->
        <div v-if="channels.length > 0 || channelGroups.length > 0" class="sidebar-section">
          <div class="section-label"><span>{{ t('sidebar.botView.sidebar.channels') }}</span></div>
          <template v-for="group in channelGroups" :key="group.id">
            <button
              type="button"
              class="group-header"
              :class="{ collapsed: isGroupCollapsed(group.id) }"
              :style="{ paddingLeft: `${8 + group.depth * 10}px` }"
              @click="toggleGroup(group.id)"
            >
              <ChevronDown :size="12" class="group-chevron" aria-hidden="true" />
              <span class="group-name" dir="auto">{{ group.name }}</span>
              <span class="group-count">{{ group.channels.length }}</span>
            </button>
            <template v-if="!isGroupCollapsed(group.id)">
              <BotChannelRow
                v-for="ch in group.channels"
                :key="ch.channel.id"
                :channel-id="ch.channel.id"
                :name="ch.channel.name"
                :members="ch.members"
                :last-message="ch.lastMessage?.body ?? null"
                :unread="ch.unreadCount"
                :active="selectedKind === 'channel' && selectedId === ch.channel.id"
                @select="selectChannel(ch.channel.id, ch.channel.name)"
                @menu="openChannelMenu($event, ch)"
              />
            </template>
          </template>
          <BotChannelRow
            v-for="ch in ungroupedChannels"
            :key="ch.channel.id"
            :channel-id="ch.channel.id"
            :name="ch.channel.name"
            :members="ch.members"
            :last-message="ch.lastMessage?.body ?? null"
            :unread="ch.unreadCount"
            :active="selectedKind === 'channel' && selectedId === ch.channel.id"
            @select="selectChannel(ch.channel.id, ch.channel.name)"
            @menu="openChannelMenu($event, ch)"
          />
        </div>

        <!-- 已隐藏的助手 -->
        <div v-if="hiddenAgents.length > 0" class="sidebar-section hidden-section">
          <button
            type="button"
            class="section-toggle"
            :aria-expanded="hiddenOpen ? 'true' : 'false'"
            @click="hiddenOpen = !hiddenOpen"
          >
            <ChevronDown :size="12" class="group-chevron" :class="{ 'is-collapsed': !hiddenOpen }" aria-hidden="true" />
            <span class="section-toggle-label">{{ t('team.hiddenSection') }}</span>
            <span class="group-count">({{ hiddenAgents.length }})</span>
          </button>
          <template v-if="hiddenOpen">
            <BotAgentRow
              v-for="tm in hiddenAgents"
              :key="tm.id"
              :teammate="tm"
              hidden
              :active="selectedKind === 'teammate' && selectedId === tm.id"
              @select="selectTeammate(tm.id, tm.name)"
              @menu="openAgentMenu($event, tm, true)"
            />
          </template>
        </div>

        <!-- 已删除的频道 -->
        <div v-if="channelStore.archivedChannels.length > 0" class="sidebar-section deleted-section">
          <button
            type="button"
            class="section-toggle"
            :aria-expanded="archivedOpen ? 'true' : 'false'"
            @click="archivedOpen = !archivedOpen"
          >
            <ChevronDown :size="12" class="group-chevron" :class="{ 'is-collapsed': !archivedOpen }" aria-hidden="true" />
            <span class="section-toggle-label">{{ t('team.deletedChannelsSection') }}</span>
            <span class="group-count">({{ channelStore.archivedChannels.length }})</span>
          </button>
          <template v-if="archivedOpen">
            <BotChannelRow
              v-for="channel in channelStore.archivedChannels"
              :key="channel.id"
              :channel-id="channel.id"
              :name="channel.name"
              archived
              :active="false"
              @select="channelStore.unarchiveChannel(channel.id)"
              @menu="openArchivedChannelMenu($event, channel.id)"
            />
          </template>
        </div>
      </template>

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

    <SidebarContextMenu
      :open="menu.open"
      :x="menu.x"
      :y="menu.y"
      :items="menuItems"
      :aria-label="menu.kind === 'channel' ? t('team.channelMenuLabel') : t('team.agentMenuLabel')"
      @select="onMenuSelect"
      @close="menu.open = false"
    />

    <TeamDeleteDialog
      :visible="deleteState.open"
      :title="deleteTitle"
      :description="deleteDescription"
      :cancel-text="t('common.cancel')"
      :confirm-text="t('team.deleteConfirm')"
      :pending-text="t('team.deletePending')"
      :pending="deleteState.pending"
      :error="deleteState.error"
      @cancel="deleteState.open = false"
      @confirm="confirmDelete"
    >
      <template #media>
        <TeammateAvatar
          v-if="deleteState.kind === 'agent' && deleteTeammate"
          :seed="deleteTeammate.avatarSeed"
          :hue="deleteTeammate.avatarHue"
          :color="deleteTeammate.avatarColor"
          :url="deleteTeammate.avatarUrl"
          :shape="deleteTeammate.avatarShape"
          :face="deleteTeammate.avatarFace"
          :size="44"
          :label="deleteTeammate.name"
        />
        <ChannelAvatar
          v-else-if="deleteState.kind === 'channel' && deleteChannelMembers"
          :members="deleteChannelMembers"
          :size="44"
          :max-avatars="3"
          layout="cluster"
        />
        <Hash v-else :size="36" />
      </template>
    </TeamDeleteDialog>

    <!-- #172 模板分享：侧边栏菜单发起的模板导出（设置面板外也能用） -->
    <TeamTemplateDialog
      :visible="templateDialogOpen"
      intent="export"
      @cancel="closeTemplateDialog"
      @done="closeTemplateDialog"
    />

    <!-- 迁移与模板文件导入 -->
    <TeamTransferExportDialog
      :visible="transferExportOpen"
      @cancel="transferExportOpen = false"
    />
    <TeamTransferImportDialog
      :visible="transferImportOpen"
      @cancel="transferImportOpen = false"
      @done="transferImportOpen = false"
    />
    <TeamTemplateDialog
      :visible="templateImportOpen"
      intent="import"
      @cancel="templateImportOpen = false"
      @done="templateImportOpen = false"
    />
  </aside>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  ArrowLeft,
  AppWindow,
  CheckCheck,
  ChevronDown,
  CircleDot,
  Copy,
  Download,
  FileDown,
  FileUp,
  Folder,
  FolderInput,
  FolderPlus,
  Hash,
  MessageCirclePlus,
  Moon,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RotateCcw,
  Search,
  Ticket as TicketIcon,
  Trash2,
  Upload,
  UserPlus,
  Bot,
  X,
} from 'lucide-vue-next'
import { useAppStore } from '@/stores/app'
import { useTeamStore } from '@/stores/team'
import { useChannelStore } from '@/stores/channel'
import { useTeamDmStore } from '@/stores/teamDm'
import { useTeamSidebarPrefsStore } from '@/stores/teamSidebarPrefs'
import { useChatSessionStore } from '@/stores/chatSession'
import { useSuperAgentStore } from '@/stores/superAgent'
import { api } from '@/services/electronAPI'
import { flattenTeamGroups, sortTeammatesByLayoutOrder } from '@/utils/teamSidebarOrder'
import { sortTeammatesBySidebarStatePriority } from '@/lib/teammateStatusOrder'
import { decideTeammateNotification } from '@/lib/teammateNotifyDecision'
import { teammateDmSessionId } from '@/utils/teammateDmSessionId'
import { useTeammateSidebarState } from '@/composables/useTeammateSidebarState'
import type {
  ChannelSidebarItem,
  TeammateStatus,
  TeammateSummary,
} from '@/shared/channels/team'
import type { SuperAgentTicketCard } from '@/shared/channels/superAgent'
import type { SidebarMenuEntry } from '../team/SidebarContextMenu.vue'
import TeammateAvatar from '../team/TeammateAvatar.vue'
import ChannelAvatar from '../team/ChannelAvatar.vue'
import BotAgentRow from './BotAgentRow.vue'
import BotChannelRow from './BotChannelRow.vue'
import SidebarContextMenu from '../team/SidebarContextMenu.vue'
import TeamDeleteDialog from '../team/TeamDeleteDialog.vue'
import TeamTemplateDialog from '../team/TeamTemplateDialog.vue'
import TeamTransferExportDialog from '../team/TeamTransferExportDialog.vue'
import TeamTransferImportDialog from '../team/TeamTransferImportDialog.vue'

const emit = defineEmits(['addAgent', 'addChannel', 'addFolder'])

const { t } = useI18n()
const appStore = useAppStore()
const teamStore = useTeamStore()
const channelStore = useChannelStore()
const teamDm = useTeamDmStore()
const prefs = useTeamSidebarPrefsStore()
const sessionStore = useChatSessionStore()
const superAgentStore = useSuperAgentStore()
const { stateOf } = useTeammateSidebarState()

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
    return sessionStore.getSession(tab.slice(TEAMMATE_TOPIC_TAB_PREFIX.length))?.dmTeammateId ?? ''
  }
  if (selectedKind.value === 'teammate') return tab.slice('teammate-'.length)
  if (selectedKind.value === 'channel') return tab.slice('channel-'.length)
  if (selectedKind.value === 'ticket') return tab.slice('worker:'.length)
  return ''
})
const newMenuOpen = ref(false)
const newMenuWrap = ref<HTMLElement | null>(null)
const moreMenuOpen = ref(false)
const moreMenuWrap = ref<HTMLElement | null>(null)
const transferExportOpen = ref(false)
const transferImportOpen = ref(false)
const templateImportOpen = ref(false)

// ── 数据加载 ──
onMounted(() => {
  void teamStore.ensureLoaded()
  void channelStore.ensureLoaded()
})

// ── 新建菜单（参考 openbot SidebarSearch 的 DropdownMenu）──
function toggleNewMenu() {
  moreMenuOpen.value = false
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

// ── 迁移/模板菜单（承接原「设置 → 个人助手团队」页的导入导出入口）──
function toggleMoreMenu() {
  newMenuOpen.value = false
  moreMenuOpen.value = !moreMenuOpen.value
}

function closeMoreMenu() {
  moreMenuOpen.value = false
}

function openTransferExport() {
  closeMoreMenu()
  transferExportOpen.value = true
}

function openTransferImport() {
  closeMoreMenu()
  transferImportOpen.value = true
}

function openTemplateImport() {
  closeMoreMenu()
  templateImportOpen.value = true
}

// 点击外部关闭下拉菜单
function handleClickOutside(e: MouseEvent) {
  if (newMenuWrap.value && !newMenuWrap.value.contains(e.target as Node)) {
    closeNewMenu()
  }
  if (moreMenuWrap.value && !moreMenuWrap.value.contains(e.target as Node)) {
    closeMoreMenu()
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

// ── #161：状态通知收敛 —— 只有转入 waiting / failed 才发系统通知 ──
// 普通回复只留下未读徽标；DM 在前台时由决策函数抑制。去重窗口与
// waitNotification.ts 一致（同一队友同一类别 5 秒内只通知一次）。
const TEAMMATE_NOTIFY_DEDUPE_MS = 5_000
const teammateNotifiedKeys = new Map<string, number>()
let previousStatuses = new Map<string, TeammateStatus>()
let statusesInitialized = false

watch(
  () => teamStore.teammates,
  (teammates) => {
    const next = new Map(teammates.map((tm) => [tm.id, tm.status] as const))
    // 初次挂载只建立基线，不把既有 waiting/failed 当成新事件补发。
    if (!statusesInitialized) {
      statusesInitialized = true
      previousStatuses = next
      return
    }
    const now = Date.now()
    for (const [key, at] of teammateNotifiedKeys) {
      if (now - at > TEAMMATE_NOTIFY_DEDUPE_MS) teammateNotifiedKeys.delete(key)
    }
    for (const teammate of teammates) {
      const prevState = previousStatuses.get(teammate.id)
      if (prevState === undefined) continue
      const decision = decideTeammateNotification({
        teammateId: teammate.id,
        sessionId: '',
        prevState,
        currentState: teammate.status,
        isDmActive: teamDm.isDmActive(teammate.id),
        notifiedKinds: new Set(teammateNotifiedKeys.keys()),
        archivedAt: teammate.archivedAt,
      })
      if (decision.action !== 'notify') continue
      teammateNotifiedKeys.set(decision.dedupKey, now)
      void notifyTeammateStatusChange(teammate, decision.kind)
    }
    previousStatuses = next
  },
  { immediate: true },
)

async function notifyTeammateStatusChange(
  teammate: TeammateSummary,
  kind: 'waiting' | 'failed',
): Promise<void> {
  const sessionId = teamDm.dmSessionByTeammate(teammate.id)?.id
    ?? await teammateDmSessionId(teammate.id)
  const title = kind === 'waiting'
    ? String(t('team.notify.waitingTitle', { name: teammate.name }))
    : String(t('team.notify.failedTitle', { name: teammate.name }))
  const message = kind === 'waiting'
    ? String(t('team.notify.waitingBody'))
    : String(t('team.notify.failedBody'))
  api.showNotification({ title, message, sessionId })
}

// ── 名单投影 ──
const activeTeammates = computed<TeammateSummary[]>(() =>
  teamStore.teammates.filter((tm) => tm.archivedAt === null),
)

/** #161：按投影状态排序（等待 > 工作中 > 未读 > 空闲），同优先级保持布局顺序。 */
function sortAgentsByState(items: TeammateSummary[]): TeammateSummary[] {
  return sortTeammatesBySidebarStatePriority(items, teamStore.layout.memberOrder, stateOf)
}

/** 置顶集合：助手与频道共用同一顺序数组。 */
const pinnedKeys = computed(() => new Set(
  prefs.pinnedItems().map((entry) => `${entry.kind}:${entry.id}`),
))

function isPinned(kind: 'agent' | 'channel', id: string): boolean {
  return pinnedKeys.value.has(`${kind}:${id}`)
}

/** 正常列表里的助手：未归档、未隐藏、未置顶。 */
const visibleAgents = computed<TeammateSummary[]>(() =>
  activeTeammates.value.filter(
    (tm) => !prefs.isAgentHidden(tm.id) && !isPinned('agent', tm.id),
  ),
)

const hiddenAgents = computed<TeammateSummary[]>(() =>
  sortTeammatesByLayoutOrder(
    activeTeammates.value.filter((tm) => prefs.isAgentHidden(tm.id)),
    teamStore.layout.memberOrder,
  ),
)

const channels = computed(() => channelStore.channels)
const unpinnedChannels = computed(() =>
  channels.value.filter((item) => !isPinned('channel', item.channel.id)),
)
const ungroupedChannels = computed(() =>
  sortChannelItems(
    unpinnedChannels.value.filter(
      (item) => !teamStore.layout.memberAssignments[item.channel.id],
    ),
    teamStore.layout.memberOrder,
  ),
)

const groupedMemberIds = computed(
  () => new Set(Object.keys(teamStore.layout.memberAssignments)),
)

const ungroupedAgents = computed<TeammateSummary[]>(() =>
  sortAgentsByState(
    visibleAgents.value.filter((tm) => !groupedMemberIds.value.has(tm.id)),
  ),
)

interface AgentGroupView {
  id: string
  name: string
  depth: number
  agents: TeammateSummary[]
}

interface ChannelGroupView {
  id: string
  name: string
  depth: number
  channels: ChannelSidebarItem[]
}

const flatGroups = computed(() => flattenTeamGroups(teamStore.layout.groups))

const agentGroups = computed<AgentGroupView[]>(() => {
  const byGroup = new Map<string, TeammateSummary[]>()
  for (const tm of visibleAgents.value) {
    const groupId = teamStore.layout.memberAssignments[tm.id]
    if (!groupId) continue
    const list = byGroup.get(groupId) ?? []
    list.push(tm)
    byGroup.set(groupId, list)
  }
  return flatGroups.value
    .map((group) => ({
      ...group,
      agents: sortAgentsByState(byGroup.get(group.id) ?? []),
    }))
    .filter((group) => group.agents.length > 0)
})

const channelGroups = computed<ChannelGroupView[]>(() => {
  const byGroup = new Map<string, ChannelSidebarItem[]>()
  for (const item of unpinnedChannels.value) {
    const groupId = teamStore.layout.memberAssignments[item.channel.id]
    if (!groupId) continue
    const list = byGroup.get(groupId) ?? []
    list.push(item)
    byGroup.set(groupId, list)
  }
  return flatGroups.value
    .map((group) => ({
      ...group,
      channels: sortChannelItems(byGroup.get(group.id) ?? [], teamStore.layout.memberOrder),
    }))
    .filter((group) => group.channels.length > 0)
})

function sortChannelItems(items: ChannelSidebarItem[], order: string[]): ChannelSidebarItem[] {
  const rank = new Map(order.map((id, index) => [id, index] as const))
  return [...items].sort(
    (a, b) =>
      (rank.get(a.channel.id) ?? Number.MAX_SAFE_INTEGER)
      - (rank.get(b.channel.id) ?? Number.MAX_SAFE_INTEGER),
  )
}

/** 折叠状态：会话内有效；默认全部展开。 */
const collapsedGroups = ref<Set<string>>(new Set())
const hiddenOpen = ref(true)
const archivedOpen = ref(true)

function isGroupCollapsed(groupId: string): boolean {
  return collapsedGroups.value.has(groupId)
}

function toggleGroup(groupId: string): void {
  const next = new Set(collapsedGroups.value)
  if (next.has(groupId)) next.delete(groupId)
  else next.add(groupId)
  collapsedGroups.value = next
}

// ── 置顶条目解析 ──
interface ResolvedPin {
  kind: 'agent' | 'channel'
  id: string
  name: string
  teammate?: TeammateSummary
  channel?: ChannelSidebarItem
}

const resolvedPinned = computed<ResolvedPin[]>(() => {
  const result: ResolvedPin[] = []
  for (const entry of prefs.pinnedItems()) {
    if (entry.kind === 'agent') {
      const teammate = teamStore.teammateById(entry.id)
      if (!teammate || teammate.archivedAt !== null || prefs.isAgentHidden(teammate.id)) continue
      result.push({ kind: 'agent', id: teammate.id, name: teammate.name, teammate })
    } else {
      const channel = channelStore.channelById(entry.id)
      if (!channel) continue
      result.push({
        kind: 'channel',
        id: channel.channel.id,
        name: channel.channel.name,
        channel,
      })
    }
  }
  return result
})

function isPinnedEntryActive(entry: ResolvedPin): boolean {
  return entry.kind === 'agent'
    ? selectedKind.value === 'teammate' && selectedId.value === entry.id
    : selectedKind.value === 'channel' && selectedId.value === entry.id
}

function selectPinned(entry: ResolvedPin): void {
  if (entry.kind === 'agent') selectTeammate(entry.id, entry.name)
  else selectChannel(entry.id, entry.name)
}

// ── 搜索过滤 ──
const query = computed(() => searchQuery.value.trim().toLowerCase())

const filteredAgents = computed(() => {
  if (!query.value) return activeTeammates.value
  return activeTeammates.value
    .filter((tm) => !prefs.isAgentHidden(tm.id))
    .filter((tm) =>
      tm.name.toLowerCase().includes(query.value)
      || (tm.title ?? '').toLowerCase().includes(query.value),
    )
})

const filteredChannels = computed(() => {
  if (!query.value) return channels.value
  return channels.value.filter((ch) => ch.channel.name.toLowerCase().includes(query.value))
})

const ticketCards = computed<SuperAgentTicketCard[]>(() =>
  superAgentStore.ticketBoard?.tickets ?? [],
)

const filteredTickets = computed(() => {
  if (!query.value) return ticketCards.value
  return ticketCards.value.filter((card) => card.title.toLowerCase().includes(query.value))
})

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
  void channelStore.markRead(id)
}

function selectTicket(ticketId: string, title: string) {
  appStore.openWorkerTab(ticketId, title)
}

// ── 右键菜单 ──
const menu = reactive({
  open: false,
  x: 0,
  y: 0,
  kind: 'agent' as 'agent' | 'channel',
  id: '',
  hidden: false,
  archived: false,
})
const menuItems = ref<SidebarMenuEntry[]>([])
const duplicatingAgentId = ref<string | null>(null)
/** #172 模板导出对话框开关（由队友菜单直接打开）。 */
const templateDialogOpen = ref(false)

function moveSubmenu(currentGroupId: string | null): SidebarMenuEntry[] {
  const groups = flatGroups.value
  return [
    ...groups.map((group) => ({
      id: `move:${group.id}`,
      label: group.name,
      icon: Folder,
      checked: currentGroupId === group.id,
    })),
    { separator: true as const },
    {
      id: 'move:__none',
      label: t('team.groupUngrouped'),
      icon: Folder,
      checked: currentGroupId === null,
    },
  ]
}

function openAgentMenu(event: MouseEvent, teammate: TeammateSummary, hidden = false): void {
  menu.open = true
  menu.x = event.clientX
  menu.y = event.clientY
  menu.kind = 'agent'
  menu.id = teammate.id
  menu.hidden = hidden
  menu.archived = false

  const pinned = isPinned('agent', teammate.id)
  const unread = teamDm.unreadCount(teammate.id)
  const currentGroup = teamStore.layout.memberAssignments[teammate.id] ?? null
  const items: SidebarMenuEntry[] = []
  if (!hidden) {
    items.push(
      { id: 'new-topic', label: t('team.agentMenu.newThread'), icon: MessageCirclePlus },
      { id: 'open-window', label: t('team.agentMenu.openWindow'), icon: AppWindow },
      { separator: true },
    )
  }
  items.push(
    { id: 'toggle-pin', label: pinned ? t('team.agentMenu.unpin') : t('team.agentMenu.pin'), icon: pinned ? PinOff : Pin },
    unread > 0
      ? { id: 'toggle-read', label: t('team.agentMenu.markRead'), icon: CheckCheck }
      : { id: 'toggle-read', label: t('team.agentMenu.markUnread'), icon: CircleDot },
    { separator: true },
    { id: 'edit', label: t('team.agentMenu.edit'), icon: Pencil },
    {
      id: 'duplicate',
      label: duplicatingAgentId.value === teammate.id
        ? t('team.agentMenu.duplicating')
        : t('team.agentMenu.duplicate'),
      icon: Copy,
      disabled: duplicatingAgentId.value === teammate.id,
    },
    // #172 模板分享：单队友导出为模板文件
    { id: 'export-template', label: t('team.agentMenu.exportTemplate'), icon: FileDown },
    {
      id: 'move',
      label: t('team.moveTo'),
      icon: FolderInput,
      submenu: moveSubmenu(currentGroup),
    },
    hidden
      ? { id: 'toggle-hidden', label: t('team.agentMenu.restore'), icon: RotateCcw }
      : { id: 'toggle-hidden', label: t('team.agentMenu.hide'), icon: Moon },
    { separator: true },
    { id: 'delete', label: t('team.agentMenu.delete'), icon: Trash2, danger: true },
  )
  menuItems.value = items
}

function openChannelMenu(event: MouseEvent, item: ChannelSidebarItem): void {
  menu.open = true
  menu.x = event.clientX
  menu.y = event.clientY
  menu.kind = 'channel'
  menu.id = item.channel.id
  menu.hidden = false
  menu.archived = false

  const pinned = isPinned('channel', item.channel.id)
  const currentGroup = teamStore.layout.memberAssignments[item.channel.id] ?? null
  menuItems.value = [
    { id: 'new-channel', label: t('sidebar.botView.sidebar.newChannel'), icon: Hash },
    {
      id: 'toggle-pin',
      label: pinned ? t('team.agentMenu.unpin') : t('team.agentMenu.pin'),
      icon: pinned ? PinOff : Pin,
    },
    {
      id: 'move',
      label: t('team.moveTo'),
      icon: FolderInput,
      submenu: moveSubmenu(currentGroup),
    },
    { id: 'edit', label: t('team.channelMenu.edit'), icon: Pencil },
    { separator: true },
    { id: 'delete', label: t('team.channelMenu.delete'), icon: Trash2, danger: true },
  ]
}

function openArchivedChannelMenu(event: MouseEvent, channelId: string): void {
  menu.open = true
  menu.x = event.clientX
  menu.y = event.clientY
  menu.kind = 'channel'
  menu.id = channelId
  menu.archived = true
  menuItems.value = [
    { id: 'restore-channel', label: t('team.channelMenu.restore'), icon: RotateCcw },
  ]
}

function openPinnedMenu(event: MouseEvent, entry: ResolvedPin): void {
  if (entry.kind === 'agent' && entry.teammate) {
    openAgentMenu(event, entry.teammate)
  } else if (entry.channel) {
    openChannelMenu(event, entry.channel)
  }
}

async function onMenuSelect(itemId: string): Promise<void> {
  const kind = menu.kind
  const id = menu.id

  if (itemId.startsWith('move:')) {
    const groupId = itemId === 'move:__none' ? null : itemId.slice('move:'.length)
    await teamStore.moveMember(id, groupId)
    return
  }

  if (kind === 'agent') {
    const teammate = teamStore.teammateById(id)
    if (!teammate) return
    switch (itemId) {
      case 'new-topic':
        await startNewTopic(teammate)
        break
      case 'open-window':
        api.team.openAgentWindow(teammate.id, teammate.name)
        break
      case 'toggle-pin':
        prefs.togglePin('agent', teammate.id)
        break
      case 'toggle-read':
        if (teamDm.unreadCount(teammate.id) > 0) teamDm.markTeammateRead(teammate.id)
        else teamDm.markTeammateUnread(teammate.id)
        break
      case 'edit':
        appStore.openTeammateSettings(teammate.id, teammate.name)
        break
      case 'duplicate':
        await duplicateAgent(teammate)
        break
      case 'export-template':
        // #172 模板分享：直接在本侧边栏打开模板导出对话框
        templateDialogOpen.value = true
        break
      case 'toggle-hidden':
        if (menu.hidden) prefs.restoreAgent(teammate.id)
        else prefs.hideAgent(teammate.id)
        break
      case 'delete':
        requestDeleteAgent(teammate)
        break
    }
    return
  }

  // 频道
  switch (itemId) {
    case 'new-channel':
      emit('addChannel')
      break
    case 'toggle-pin':
      prefs.togglePin('channel', id)
      break
    case 'edit': {
      const item = channelStore.channelById(id)
      if (item) appStore.openChannelSettings(id, item.channel.name)
      break
    }
    case 'delete': {
      const item = channelStore.channelById(id)
      if (item) requestDeleteChannel(item)
      break
    }
    case 'restore-channel':
      await channelStore.unarchiveChannel(id)
      break
  }
}

// ── 新话题 ──
async function startNewTopic(teammate: TeammateSummary): Promise<void> {
  const session = await teamDm.createDmTopic(teammate)
  const topicIndex = appStore.centerTabs.filter((tab) => {
    if (!tab.id.startsWith(TEAMMATE_TOPIC_TAB_PREFIX)) return false
    return sessionStore.getSession(tab.id.slice(TEAMMATE_TOPIC_TAB_PREFIX.length))?.dmTeammateId === teammate.id
  }).length + 1
  appStore.openTeammateTopicTab(
    `${teammate.name} · ${t('sidebar.botView.sidebar.newTopic')} ${topicIndex}`,
    session.id,
  )
}

// ── 复制助手 ──
function duplicateName(base: string): string {
  const existing = new Set(teamStore.teammates.map((tm) => tm.name))
  const baseName = `${base} ${t('team.duplicateSuffix')}`.slice(0, 80)
  let candidate = baseName
  let index = 2
  while (existing.has(candidate)) {
    candidate = `${baseName} ${index}`.slice(0, 80)
    index += 1
  }
  return candidate
}

async function duplicateAgent(teammate: TeammateSummary): Promise<void> {
  if (duplicatingAgentId.value) return
  duplicatingAgentId.value = teammate.id
  try {
    const result = await teamStore.createTeammate({
      name: duplicateName(teammate.name),
      title: teammate.title,
      instructions: teammate.instructions,
      provider: teammate.provider,
      model: teammate.model,
      reasoningEffort: teammate.reasoningEffort,
      avatarSeed: teammate.avatarSeed,
      avatarHue: teammate.avatarHue,
      avatarColor: teammate.avatarColor,
      avatarUrl: teammate.avatarUrl,
      avatarShape: teammate.avatarShape,
      avatarFace: teammate.avatarFace,
      directoryBindings: [...teammate.directoryBindings],
      skills: [...teammate.skills],
      mcpServers: [...teammate.mcpServers],
      permissionProfile: teammate.permissionProfile,
    })
    if ('id' in result) {
      const group = teamStore.layout.memberAssignments[teammate.id]
      if (group) await teamStore.moveMember(result.id, group)
      appStore.openTeammateTab(result.id, result.name)
    }
  } finally {
    duplicatingAgentId.value = null
  }
}

// ── 删除助手 / 频道 ──
const deleteState = reactive({
  open: false,
  kind: 'agent' as 'agent' | 'channel',
  id: '',
  name: '',
  pending: false,
  error: '',
})

const deleteTeammate = computed(() =>
  deleteState.kind === 'agent' ? teamStore.teammateById(deleteState.id) : undefined,
)

const deleteChannel = computed(() =>
  deleteState.kind === 'channel' ? channelStore.channelById(deleteState.id) : undefined,
)

const deleteChannelMembers = computed(() => deleteChannel.value?.members)

const deleteTitle = computed(() => t('team.deleteTitle', { name: deleteState.name }))

const deleteDescription = computed(() =>
  deleteState.kind === 'agent'
    ? t('team.deleteAgentDescription')
    : t('team.deleteChannelDescription'),
)

function closeTemplateDialog(): void {
  templateDialogOpen.value = false
}

function requestDeleteAgent(teammate: TeammateSummary): void {
  deleteState.kind = 'agent'
  deleteState.id = teammate.id
  deleteState.name = teammate.name
  deleteState.error = ''
  deleteState.pending = false
  deleteState.open = true
}

function requestDeleteChannel(item: ChannelSidebarItem): void {
  deleteState.kind = 'channel'
  deleteState.id = item.channel.id
  deleteState.name = item.channel.name
  deleteState.error = ''
  deleteState.pending = false
  deleteState.open = true
}

async function confirmDelete(): Promise<void> {
  if (deleteState.pending) return
  deleteState.pending = true
  deleteState.error = ''
  if (deleteState.kind === 'agent') {
    const id = deleteState.id
    const error = await teamStore.archiveTeammate(id)
    deleteState.pending = false
    if (error) {
      deleteState.error = error.known ? t(error.i18nKey, error.params) : t('team.errors.unknown')
      return
    }
    prefs.forget('agent', id)
    closeTeammateTabs(id)
    appStore.closeInfoTab(`team-agent-settings:${id}`)
    deleteState.open = false
    return
  }

  const channelId = deleteState.id
  const error = await channelStore.archiveChannel(channelId)
  deleteState.pending = false
  if (error) {
    deleteState.error = error.known ? t(error.i18nKey, error.params) : t('team.errors.unknown')
    return
  }
  prefs.forget('channel', channelId)
  appStore.closeCenterTab(`channel-${channelId}`)
  appStore.closeInfoTab(`team-channel-settings:${channelId}`)
  deleteState.open = false
}

function closeTeammateTabs(teammateId: string): void {
  const tabs = [...appStore.centerTabs]
  for (const tab of tabs) {
    if (tab.id === `teammate-${teammateId}`) {
      appStore.closeCenterTab(tab.id)
      continue
    }
    if (tab.id.startsWith(TEAMMATE_TOPIC_TAB_PREFIX)) {
      const session = sessionStore.getSession(tab.id.slice(TEAMMATE_TOPIC_TAB_PREFIX.length))
      if (session?.dmTeammateId === teammateId) appStore.closeCenterTab(tab.id)
    }
  }
}
</script>

<style scoped lang="scss">
.bot-sidebar {
  display: flex;
  flex-direction: column;
  min-width: 200px;
  max-width: 360px;
  height: auto;
  // 与主聊天区同属一张外卡：同底色，靠中间 1px 竖线分层
  background: transparent;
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
  // 搜索框是 flex item，不给 min-width:0 会卡在 input 的固有宽度上，把右侧「更多选项」挤出侧栏
  min-width: 0;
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
.new-menu-wrap,
.more-menu-wrap {
  position: relative;
  flex-shrink: 0;
}

.new-button {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--bg-primary);
  color: var(--text-secondary);
  cursor: pointer;
  transition: all var(--transition-fast);
  flex-shrink: 0;

  &:hover {
    background: var(--surface-glass-hover);
    border-color: var(--border-strong, var(--surface-border));
    color: var(--text-primary);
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
  @include scrollbar-overlay;
}

// ── 分组块：侧边栏已在一张外卡里，内部分组只靠间距和标签分层 ──
.sidebar-section {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 2px 4px;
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

// ── Router / 工单行：openbot agent-row 规格 ──
.sidebar-row {
  display: grid;
  grid-template-columns: 32px minmax(0, 1fr) auto;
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
}

.row-avatar {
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
  border: 2px solid var(--bg-elevated);

  &.status-idle {
    background: var(--text-disabled);
  }

  &.status-working {
    background: var(--success);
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

// ── 置顶瓦片（openbot SidebarPinnedGroup 风格）──
.pinned-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(64px, 1fr));
  gap: 6px;
  padding: 2px 4px 6px;
}

.pinned-tile {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 8px 4px 6px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast);

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  &.active {
    background: var(--surface-glass-active);
    color: var(--text-primary);
  }
}

.pinned-name {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 500;
}

// ── 分组头 ──
.group-header {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 28px;
  padding: 4px 8px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  &.collapsed .group-chevron {
    transform: rotate(-90deg);
  }
}

.group-chevron {
  flex-shrink: 0;
  color: var(--text-muted);
  transition: transform var(--transition-fast);

  &.is-collapsed {
    transform: rotate(-90deg);
  }
}

.group-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.group-count {
  flex-shrink: 0;
  font-size: 11px;
  font-weight: 400;
  color: var(--text-muted);
}

// ── 隐藏 / 已删除分组头 ──
.section-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-height: 30px;
  padding: 5px 8px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 600;
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }
}

.section-toggle-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>
