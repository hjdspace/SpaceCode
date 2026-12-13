<template>
  <div class="bot-layout">
    <!-- 侧边栏、tab 行与聊天区同属一张圆角卡片；侧边栏与聊天区之间只留一条竖线 -->
    <div
      class="bot-workbench"
      :class="{ 'has-info-panel': infoPanelDocked }"
      v-show="!appStore.infoPanelFullscreen"
    >
      <!-- 左栏：IM 风格侧边栏 -->
      <BotSidebar
        :style="{ width: sidebarWidth + 'px' }"
        @add-agent="showCreateAgent = true"
        @add-channel="showCreateChannel = true"
        @add-folder="showCreateFolder = true"
      />

      <!-- 左侧拖拽分隔条（同时是侧边栏与聊天区之间的竖线） -->
      <div class="bot-resize-handle" @mousedown="startSidebarResize" />

      <!-- 中栏：个人助手、频道与 Router 共用主聊天路由。 -->
      <div class="bot-main">
        <CreateAgentModal
          v-if="showCreateAgent"
          @close="showCreateAgent = false"
          @created="handleAgentCreated"
        />
        <template v-else>
          <!-- Tab 与主聊天区同属一个圆角容器：openbot 的 tab+chat 一体式布局 -->
          <div class="bot-main-card">
            <nav class="bot-tabs" :aria-label="t('sidebar.botView.title')">
              <div class="bot-tabs-scroll">
                <div
                  v-for="tab in botTabs"
                  :key="tab.id"
                  class="bot-tab"
                  :class="{ active: appStore.activeCenterTab === tab.id }"
                >
                  <button class="bot-tab-select" type="button" @click="handleTabSelect(tab.id)">
                    <TeammateAvatar
                      v-if="tab.avatar"
                      v-bind="tab.avatar"
                      :size="18"
                      class="bot-tab-avatar"
                    />
                    <ChannelAvatar
                      v-else-if="tab.channelMembers"
                      :members="tab.channelMembers"
                      :size="18"
                      :max-avatars="3"
                      layout="row"
                      class="bot-tab-avatar"
                    />
                    <component v-else :is="tab.icon" :size="14" aria-hidden="true" />
                    <span>{{ tab.label }}</span>
                  </button>
                  <button
                    v-if="tab.closable"
                    class="bot-tab-close"
                    :aria-label="t('common.close')"
                    type="button"
                    @click.stop="appStore.closeCenterTab(tab.id)"
                  ><X :size="12" /></button>
                </div>
              </div>
              <!-- 新话题：openbot thread 的 + 按钮；chevron 打开当前助手的话题列表 -->
              <template v-if="canStartTopic">
                <button
                  class="bot-tab-new"
                  type="button"
                  :title="t('sidebar.botView.sidebar.newTopic')"
                  :aria-label="t('sidebar.botView.sidebar.newTopic')"
                  data-testid="bot-new-topic-btn"
                  @click="handleNewTopic"
                >
                  <Plus :size="15" />
                </button>
                <div class="bot-tab-menu-wrap" ref="topicMenuWrap">
                  <button
                    class="bot-tab-menu-btn"
                    type="button"
                    :title="t('sidebar.botView.sidebar.topicList')"
                    :aria-label="t('sidebar.botView.sidebar.topicList')"
                    aria-haspopup="menu"
                    :aria-expanded="topicMenuOpen"
                    data-testid="bot-topic-menu-btn"
                    @click="topicMenuOpen = !topicMenuOpen"
                  >
                    <ChevronDown :size="14" />
                  </button>
                  <Transition name="dropdown">
                    <div v-if="topicMenuOpen" class="bot-tab-menu" role="menu">
                      <button class="bot-tab-menu-item" role="menuitem" @click="handleNewTopic">
                        <MessageCirclePlus :size="14" />
                        <span>{{ t('sidebar.botView.sidebar.newTopic') }}</span>
                      </button>
                      <template v-if="topicTabs.length > 0">
                        <div class="bot-tab-menu-divider" />
                        <button
                          v-for="topic in topicTabs"
                          :key="topic.id"
                          class="bot-tab-menu-item"
                          :class="{ active: appStore.activeCenterTab === topic.id }"
                          role="menuitem"
                          @click="selectTopic(topic.id)"
                        >
                          <MessagesSquare :size="14" />
                          <span class="bot-tab-menu-label">{{ topic.label }}</span>
                        </button>
                      </template>
                    </div>
                  </Transition>
                </div>
              </template>
              <!-- 工作流页签入口：与 Router 设置同挂在 tab 行右端（#163） -->
              <div class="bot-tab-tools">
                <button
                  class="bot-tab-settings"
                  type="button"
                  :title="t('team.workflowSection')"
                  :aria-label="t('team.workflowSection')"
                  data-testid="bot-tab-workflow"
                  @click="appStore.openWorkflowTab()"
                >
                  <Workflow :size="15" />
                </button>
                <!-- Router 的授权策略入口：挂在 tab 行右端，不再单独占一行 -->
                <button
                  v-if="showRouterSettingsEntry"
                  class="bot-tab-settings"
                  type="button"
                  :title="t('superAgent.authorization.entry')"
                  :aria-label="t('superAgent.authorization.entry')"
                  data-testid="bot-tab-settings"
                  @click="toggleRouterSettings"
                >
                  <Settings :size="15" />
                </button>
              </div>
            </nav>
            <ChatPanel />
          </div>
        </template>
      </div>
    </div>

    <!-- 右侧拖拽分隔条：与主聊天区共用同一张卡片的分隔线，全屏时让位 -->
    <div
      v-if="infoPanelDocked"
      class="bot-panel-divider"
      @mousedown="startRightResize"
      :class="{ active: isRightResizing }"
    />

    <!-- 右栏：保留原有 InfoPanel；停靠时与工作台拼成同一张卡片 -->
    <InfoPanel
      v-if="!showCreateAgent && (appStore.infoPanelVisible || appStore.infoPanelTabs.length > 0)"
      v-show="appStore.infoPanelVisible"
      :class="{ 'info-panel-docked': infoPanelDocked }"
      :style="appStore.infoPanelFullscreen ? undefined : { width: rightWidth + 'px' }"
    />

    <!-- 新建频道弹窗 -->
    <CreateChannelModal
      v-if="showCreateChannel"
      @close="showCreateChannel = false"
      @created="handleChannelCreated"
    />

    <!-- 新建文件夹弹窗 -->
    <CreateFolderModal
      v-if="showCreateFolder"
      @close="showCreateFolder = false"
      @created="handleFolderCreated"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronDown, MessageCirclePlus, MessagesSquare, Plus, Settings, Workflow, X } from 'lucide-vue-next'
import { isBotBaseTabId, useAppStore } from '@/stores/app'
import { useResizablePanel } from '@/composables/useResizablePanel'
import { useTeamStore } from '@/stores/team'
import { useTeamDmStore } from '@/stores/teamDm'
import { useChannelStore } from '@/stores/channel'
import { useChatSessionStore } from '@/stores/chatSession'
import ChatPanel from '../layout/ChatPanel.vue'
import BotSidebar from './BotSidebar.vue'
import CreateAgentModal from './CreateAgentModal.vue'
import CreateChannelModal from './CreateChannelModal.vue'
import CreateFolderModal from './CreateFolderModal.vue'
import TeammateAvatar from '../team/TeammateAvatar.vue'
import ChannelAvatar from '../team/ChannelAvatar.vue'
import type { ChannelMemberSummary, TeammateSummary } from '@/shared/channels/team'
import type {
  TeammateAvatarFace,
  TeammateAvatarHue,
  TeammateAvatarShape,
} from '@/shared/teammateAvatar'

const InfoPanel = defineAsyncComponent({
  loader: () => import('../layout/InfoPanel.vue'),
  delay: 0,
})

const appStore = useAppStore()
const { t } = useI18n()
const teamStore = useTeamStore()
const teamDmStore = useTeamDmStore()
const channelStore = useChannelStore()
const sessionStore = useChatSessionStore()
const TEAMMATE_TOPIC_TAB_PREFIX = 'teammate-topic-'

interface TabAvatarProps {
  seed: string
  hue: TeammateAvatarHue | null
  color: string | null
  url: string | null
  shape: TeammateAvatarShape | null
  face: TeammateAvatarFace | null
}

/** 队友 tab 用头像替掉通用图标：单助手对话的身份由 tab 承担，聊天区不再重复。 */
function resolveTabAvatar(tabId: string): TabAvatarProps | null {
  if (tabId === 'teammate-router') {
    return { seed: 'router', hue: null, color: null, url: null, shape: null, face: null }
  }
  let teammateId: string | null = null
  if (tabId.startsWith(TEAMMATE_TOPIC_TAB_PREFIX)) {
    teammateId = sessionStore.getSession(tabId.slice(TEAMMATE_TOPIC_TAB_PREFIX.length))?.dmTeammateId ?? null
  } else if (tabId.startsWith('teammate-')) {
    teammateId = tabId.slice('teammate-'.length)
  }
  if (!teammateId) return null
  const teammate = teamStore.teammateById(teammateId)
  if (!teammate) return null
  return {
    seed: teammate.avatarSeed,
    hue: teammate.avatarHue,
    color: teammate.avatarColor,
    url: teammate.avatarUrl,
    shape: teammate.avatarShape,
    face: teammate.avatarFace,
  }
}

/** 频道 tab 用成员头像堆叠替掉 # 图标（openbot channel cluster）。 */
function resolveChannelMembers(tabId: string): ChannelMemberSummary[] | null {
  if (!tabId.startsWith('channel-')) return null
  return channelStore.channelById(tabId.slice('channel-'.length))?.members ?? null
}

/** 唯一的 Bot 主页 tab（当前助手/频道/Router）；话题 tab 不算。 */
const baseBotTab = computed(() =>
  appStore.centerTabs.find((tab) => isBotBaseTabId(tab.id)) ?? null)

/** 主页 tab 指向的助手 id；Router/频道/无主页时为 null。 */
const baseTeammateId = computed<string | null>(() => {
  const id = baseBotTab.value?.id ?? ''
  if (!id.startsWith('teammate-') || id === 'teammate-router') return null
  return id.slice('teammate-'.length)
})

/** 只显示当前助手自己的话题 tab（openbot 每助手一套 thread tab）。 */
const botTabs = computed(() => appStore.centerTabs
  .filter((tab) => {
    if (tab.id === 'chat') return appStore.activeCenterTab === 'chat'
    if (tab.id.startsWith(TEAMMATE_TOPIC_TAB_PREFIX)) {
      const teammateId = sessionStore.getSession(tab.id.slice(TEAMMATE_TOPIC_TAB_PREFIX.length))?.dmTeammateId
      return !!baseTeammateId.value && teammateId === baseTeammateId.value
    }
    return true
  })
  .map((tab) => ({
    ...tab,
    avatar: resolveTabAvatar(tab.id),
    channelMembers: resolveChannelMembers(tab.id),
  })))

const topicTabs = computed(() =>
  botTabs.value.filter((tab) => tab.id.startsWith(TEAMMATE_TOPIC_TAB_PREFIX)))

const topicMenuOpen = ref(false)
const topicMenuWrap = ref<HTMLElement | null>(null)

function selectTopic(tabId: string) {
  appStore.activeCenterTab = tabId
  topicMenuOpen.value = false
}

/** Router 的授权策略入口只在 Router 主页 tab 上出现。 */
const showRouterSettingsEntry = computed(() => appStore.activeCenterTab === 'teammate-router')

function toggleRouterSettings() {
  window.dispatchEvent(new CustomEvent('bot:toggle-router-settings'))
}

/**
 * tab 点击：首次点击只切换；再次点击当前助手/频道 tab 才打开其设置面板。
 * Router 的设置入口是 tab 行右端的齿轮（授权策略），不参与再次点击。
 */
function handleTabSelect(tabId: string) {
  const wasActive = appStore.activeCenterTab === tabId
  appStore.activeCenterTab = tabId
  if (!wasActive) return
  if (tabId.startsWith('channel-')) {
    const item = channelStore.channelById(tabId.slice('channel-'.length))
    if (item) appStore.openChannelSettings(item.channel.id, item.channel.name)
    return
  }
  if (tabId === 'teammate-router' || !tabId.startsWith('teammate-')) return
  if (tabId.startsWith(TEAMMATE_TOPIC_TAB_PREFIX)) return
  const teammate = teamStore.teammateById(tabId.slice('teammate-'.length))
  if (teammate) appStore.openTeammateSettings(teammate.id, teammate.name)
}

function handleTopicMenuOutside(e: MouseEvent) {
  if (topicMenuWrap.value && !topicMenuWrap.value.contains(e.target as Node)) {
    topicMenuOpen.value = false
  }
}

onMounted(() => document.addEventListener('click', handleTopicMenuOutside))
onUnmounted(() => document.removeEventListener('click', handleTopicMenuOutside))

/** 当前 tab 指向的队友 id（规范 DM tab 或话题 tab）；非队友 tab 为 null。 */
const activeTeammateId = computed<string | null>(() => {
  const tab = appStore.activeCenterTab
  if (tab.startsWith(TEAMMATE_TOPIC_TAB_PREFIX)) {
    return sessionStore.getSession(tab.slice(TEAMMATE_TOPIC_TAB_PREFIX.length))?.dmTeammateId ?? null
  }
  if (tab === 'teammate-router' || !tab.startsWith('teammate-')) return null
  return tab.slice('teammate-'.length)
})

/** + 只在队友对话（含话题）上出现：为当前队友开新话题。 */
const canStartTopic = computed(() => !!activeTeammateId.value)

/** 为当前队友开启一条新话题线程，并以新 tab 打开。 */
async function handleNewTopic() {
  topicMenuOpen.value = false
  const teammateId = activeTeammateId.value
  if (!teammateId) return
  const teammate = teamStore.teammateById(teammateId)
  if (!teammate) return
  const session = await teamDmStore.createDmTopic(teammate)
  const topicIndex = appStore.centerTabs.filter((tab) => {
    if (!tab.id.startsWith(TEAMMATE_TOPIC_TAB_PREFIX)) return false
    return sessionStore.getSession(tab.id.slice(TEAMMATE_TOPIC_TAB_PREFIX.length))?.dmTeammateId === teammate.id
  }).length + 1
  appStore.openTeammateTopicTab(
    `${teammate.name} · ${t('sidebar.botView.sidebar.newTopic')} ${topicIndex}`,
    session.id,
  )
}

onMounted(() => {
  // 从会话等非 bot 标签进入时落到 Router DM（super agent 工作台主页）；
  // 已在 bot 标签（Router/队友/频道）上则保持原样
  const tab = appStore.activeCenterTab
  const isBotTab = tab === 'teammate-router' || tab === 'super-agent' || tab === 'workflow'
    || tab.startsWith('teammate-') || tab.startsWith('channel-')
  if (!tab || !isBotTab) {
    appStore.openRouterTab()
  }
})

// ── 弹窗状态 ──
const showCreateAgent = ref(false)
const showCreateChannel = ref(false)
const showCreateFolder = ref(false)

async function handleAgentCreated(teammate: TeammateSummary) {
  showCreateAgent.value = false
  await teamStore.ensureLoaded()
  await teamDmStore.ensureDmSession(teammate)
  appStore.openTeammateTab(teammate.id, teammate.name)
  void teamDmStore.sendDmWelcome(teammate).catch((error: unknown) => {
    console.error('[BotLayout] Failed to send teammate welcome:', error)
  })
}

function handleChannelCreated() {
  showCreateChannel.value = false
  // 弹窗前侧边栏已加载过（幂等缓存），必须 refresh 才能看到新频道
  void channelStore.refresh()
}

function handleFolderCreated() {
  showCreateFolder.value = false
}

// ── 右侧面板拖拽（复用通用 composable）──
const {
  size: rightWidth,
  isResizing: isRightResizing,
  onMousedown: startRightResize,
} = useResizablePanel({
  initial: 560,
  min: 200,
  max: () => Math.max(650, window.innerWidth - 400),
  direction: 'horizontal',
  reverse: true,
})

/** 停靠态：右侧面板与工作台拼成同一张卡片（全屏时各占整行）。 */
const infoPanelDocked = computed(() =>
  !showCreateAgent.value && appStore.infoPanelVisible && !appStore.infoPanelFullscreen)

// ── 左侧侧边栏拖拽 ──
const sidebarWidth = ref(280)

function startSidebarResize(e: MouseEvent) {
  e.preventDefault()
  const startX = e.clientX
  const startWidth = sidebarWidth.value

  const onMove = (ev: MouseEvent) => {
    const delta = ev.clientX - startX
    const newWidth = Math.max(200, Math.min(360, startWidth + delta))
    sidebarWidth.value = newWidth
  }

  const onUp = () => {
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', onUp)
    document.body.style.cursor = ''
    document.body.style.userSelect = ''
    document.body.classList.remove('panel-resizing')
  }

  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', onUp)
  document.body.style.cursor = 'col-resize'
  document.body.style.userSelect = 'none'
  document.body.classList.add('panel-resizing')
}
</script>

<style scoped lang="scss">
// 画布色与 TitleBar / 左图标栏一致：卡片外留白不再是近白色断层
.bot-layout {
  display: flex;
  flex: 1;
  min-width: 0;
  height: 100%;
  overflow: hidden;
  background: var(--shell-canvas);
}

// 侧边栏 + tab 行 + 聊天区：一整张圆角卡片（openbot workspace shell）
// 侧边栏与聊天区同属一张面板色卡片，只靠中间 1px 竖线分层
.bot-workbench {
  flex: 1;
  min-width: 0;
  display: flex;
  margin: 8px;
  overflow: hidden;
  border: 1px solid var(--shell-panel-border);
  border-radius: var(--radius-xl);
  background: var(--shell-panel);
  box-shadow: var(--shell-panel-shadow);
}

// 右面板停靠时，工作台让出右半边：与右面板拼成同一张卡片，交接处不画边
.bot-workbench.has-info-panel {
  margin-right: 0;
  border-right: none;
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

.bot-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 0;
}

// Tab 栏与聊天区同底色，不另起色带
.bot-main-card {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: transparent;

  // Router 工卡挂点：卡顶提到 tab 行内（-38px = tab 行总高）。
  --router-badge-top: -38px;

  :deep(.chat-panel),
  :deep(.super-agent-wrapper),
  :deep(.teammate-dm-wrapper) {
    overflow: visible;
  }
}

// ── Tab 栏：openbot conversation-header 规格（38px 行高、28px tab、8px 圆角）──
.bot-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 38px;
  padding: 0 12px 0 8px;
  background: transparent;
}

// 只有 tab 列表横向滚动；+/菜单在滚动层外，下拉不会被裁切
.bot-tabs-scroll {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
  height: 100%;
  overflow-x: auto;
  @include scrollbar-hidden;
}

.bot-tab {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  min-width: 0;
  max-width: 180px;
  height: 28px;
  padding: 0 4px 0 6px;
  border-radius: var(--radius-md);
  color: var(--text-secondary);
  background: transparent;
  transition: color var(--transition-fast), background var(--transition-fast);

  &:hover {
    color: var(--text-primary);
    background: var(--surface-glass-hover);
  }

  &.active {
    color: var(--text-primary);
    // 卡片底色就是面板色，白色药丸会消失；用一层淡灰保持选中感
    background: var(--surface-glass-active);
    box-shadow: inset 0 0 0 1px var(--surface-border);
  }
}

.bot-tab-select {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 0 4px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;

  > span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

// 关闭按钮只在 hover/聚焦时露出（openbot tab 的 X 行为）
.bot-tab-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  border-radius: var(--radius-full);
  border: 0;
  background: transparent;
  color: inherit;
  opacity: 0;
  cursor: pointer;
  transition: opacity var(--transition-fast), background var(--transition-fast);

  &:hover {
    background: var(--surface-glass-active);
    color: var(--text-primary);
  }
}

.bot-tab:hover .bot-tab-close,
.bot-tab:focus-within .bot-tab-close {
  opacity: 1;
}

// ── 新话题按钮 + 话题菜单 + Router 设置齿轮（openbot ThreadHeader）──
.bot-tab-new,
.bot-tab-menu-btn,
.bot-tab-settings {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  border: 0;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: color var(--transition-fast), background var(--transition-fast);

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent-primary);
    outline-offset: -2px;
  }
}

// 齿轮与工作流入口靠右端，和新话题入口分开
.bot-tab-tools {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

.bot-tab-menu-wrap {
  position: relative;
  flex-shrink: 0;
}

.bot-tab-menu {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  min-width: 220px;
  max-width: 320px;
  padding: 6px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--bg-elevated);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
  z-index: 100;
}

.bot-tab-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 10px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: 12.5px;
  font-family: inherit;
  text-align: left;
  cursor: pointer;

  > svg {
    flex-shrink: 0;
    color: var(--text-muted);
  }

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);

    > svg {
      color: var(--accent-primary);
    }
  }

  &.active {
    color: var(--text-primary);
    background: var(--surface-glass-active);
  }
}

.bot-tab-menu-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bot-tab-menu-divider {
  height: 1px;
  margin: 4px 0;
  background: var(--surface-border);
}

.dropdown-enter-active,
.dropdown-leave-active {
  transition: opacity 0.15s ease, transform 0.15s ease;
}

.dropdown-enter-from,
.dropdown-leave-to {
  opacity: 0;
  transform: translateY(-4px);
}

// 1px 竖线，7px 命中区；hover 高亮
.bot-resize-handle {
  position: relative;
  width: 1px;
  flex-shrink: 0;
  cursor: col-resize;
  background: var(--surface-border);
  transition: background var(--transition-fast);

  &::before {
    content: '';
    position: absolute;
    inset: 0 -3px;
  }

  &:hover {
    background: var(--accent-primary);
  }
}

/*
 * 工作台与右面板之间的分隔条：本身是同一张卡片的一部分（面板底色），
 * 上下补齐卡片的横边框，中线画一条 1px 竖线；拖动/悬停只高亮这条线。
 * 与主界面 App.vue 的 .panel-divider 保持同一套外观。
 */
.bot-panel-divider {
  position: relative;
  z-index: 2;
  width: 5px;
  flex-shrink: 0;
  margin: 8px 0;
  cursor: col-resize;
  background:
    linear-gradient(var(--shell-panel-border), var(--shell-panel-border)) top left / 100% 1px no-repeat,
    linear-gradient(var(--shell-panel-border), var(--shell-panel-border)) bottom left / 100% 1px no-repeat,
    var(--shell-panel);

  &::after {
    content: '';
    position: absolute;
    top: 0;
    bottom: 0;
    // 落在整像素上，避免 1px 线被抗锯齿摊成两条半透明线
    left: calc(50% - 0.5px);
    width: 1px;
    background: var(--border-default);
    transition: background var(--transition-fast);
  }

  &:hover::after {
    background: var(--border-strong);
  }

  &.active::after {
    background: var(--accent-primary);
  }
}
</style>
