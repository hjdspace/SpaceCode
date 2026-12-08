<template>
  <div class="bot-layout">
    <!-- 左栏：IM 风格侧边栏 -->
    <BotSidebar
      :style="{ width: sidebarWidth + 'px' }"
      @add-agent="showCreateAgent = true"
      @add-channel="showCreateChannel = true"
      @add-folder="showCreateFolder = true"
    />

    <!-- 左侧拖拽分隔条 -->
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
            <div
              v-for="tab in botTabs"
              :key="tab.id"
              class="bot-tab"
              :class="{ active: appStore.activeCenterTab === tab.id }"
            >
              <button class="bot-tab-select" type="button" @click="appStore.activeCenterTab = tab.id">
                <TeammateAvatar
                  v-if="tab.avatar"
                  v-bind="tab.avatar"
                  :size="18"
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
            <!-- 新话题：为当前队友开启一条独立线程（openbot thread 的 + 按钮） -->
            <button
              v-if="canStartTopic"
              class="bot-tab-new"
              type="button"
              :title="t('sidebar.botView.sidebar.newTopic')"
              :aria-label="t('sidebar.botView.sidebar.newTopic')"
              data-testid="bot-new-topic-btn"
              @click="handleNewTopic"
            >
              <Plus :size="15" />
            </button>
          </nav>
          <ChatPanel />
        </div>
      </template>
    </div>

    <!-- 右侧拖拽分隔条 -->
    <div
      v-if="!showCreateAgent && (appStore.infoPanelVisible || appStore.infoPanelTabs.length > 0)"
      class="bot-resize-handle"
      @mousedown="startRightResize"
    />

    <!-- 右栏：保留原有 InfoPanel -->
    <div
      v-if="!showCreateAgent && (appStore.infoPanelVisible || appStore.infoPanelTabs.length > 0)"
      v-show="appStore.infoPanelVisible"
      class="bot-right-panel"
      :style="{ width: rightWidth + 'px' }"
    >
      <InfoPanel :class="{ 'info-panel-fullscreen': appStore.infoPanelFullscreen }" />
    </div>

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
import { computed, defineAsyncComponent, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { Plus, X } from 'lucide-vue-next'
import { useAppStore } from '@/stores/app'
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
import type { TeammateSummary } from '@/shared/channels/team'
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

const botTabs = computed(() => appStore.centerTabs
  .filter((tab) => tab.id !== 'chat' || appStore.activeCenterTab === 'chat')
  .map((tab) => ({ ...tab, avatar: resolveTabAvatar(tab.id) })))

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
  const isBotTab = tab === 'teammate-router' || tab === 'super-agent'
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
  onMousedown: startRightResize,
} = useResizablePanel({
  initial: 560,
  min: 200,
  max: () => Math.max(650, window.innerWidth - 400),
  direction: 'horizontal',
  reverse: true,
})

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
.bot-layout {
  display: flex;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--bg-primary);
}

.bot-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  padding: 8px;
}

// Tab 栏与聊天区共处一个圆角容器（openbot tab+chat 一体式）
.bot-main-card {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-lg);
  background: var(--bg-primary);

  // Router 工卡挂点：卡顶提到 tab 行内（-46px = tab 行总高，挂绳 18px 从卡顶算起，
  // 卡顶落在胶囊带的下沿附近）。中间层（chat-panel / 各视图 wrapper）平时靠
  // overflow: hidden 兜底，这里只在 bot 布局放开，让挂绳能探进 tab 行；
  // 最终裁切仍由本容器的圆角 overflow: hidden 承担。
  --router-badge-top: -46px;

  :deep(.chat-panel),
  :deep(.super-agent-wrapper),
  :deep(.teammate-dm-wrapper) {
    overflow: visible;
  }
}

// ── Tab 栏：openbot ui-sliding-tabs 胶囊分段控件（圆角容器 + 圆角 pill），与主聊天区同底色无分割线 ──
.bot-tabs {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  overflow-x: auto;
  background: transparent;
  @include scrollbar-hidden;
}

.bot-tab {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
  min-width: 0;
  max-width: 220px;
  height: 30px;
  padding: 0 4px 0 6px;
  border-radius: var(--radius-full);
  color: var(--text-muted);
  background: transparent;
  transition: color var(--transition-fast), background var(--transition-fast);

  &:hover {
    color: var(--text-primary);
    background: var(--surface-glass-hover);
  }

  &.active {
    color: var(--text-primary);
    background: var(--bg-elevated);
    box-shadow: inset 0 0 0 1px var(--surface-border);
  }
}

.bot-tab-select {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  padding: 0 8px 0 10px;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: var(--text-base);
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;

  > span {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

.bot-tab-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  border-radius: var(--radius-full);
  border: 0;
  background: transparent;
  color: inherit;
  cursor: pointer;

  &:hover {
    background: var(--surface-glass-active);
    color: var(--text-primary);
  }
}

// ── 新话题按钮（openbot tab 栏的 +）：圆角按钮，与 tab 行同高 ──
.bot-tab-new {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  margin-left: 2px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-full);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: color var(--transition-fast), background var(--transition-fast), border-color var(--transition-fast);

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

.bot-resize-handle {
  width: 4px;
  flex-shrink: 0;
  cursor: col-resize;
  background: transparent;
  transition: background var(--transition-fast);

  &:hover {
    background: var(--border-strong);
  }
}

.bot-right-panel {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border-left: 1px solid var(--surface-border);
}
</style>
