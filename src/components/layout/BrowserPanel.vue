<template>
  <div class="browser-panel">
    <!-- Tab 条（对齐 OpenBot BrowserTabStrip：chip 行 + 新建按钮） -->
    <div class="browser-tab-strip" role="tablist" :aria-label="t('browserPanel.tabs')">
      <div
        v-for="tab in tabs"
        :key="tab.id"
        class="browser-tab-chip"
        :class="{ active: tab.id === activeTabId }"
      >
        <button
          class="chip-main"
          type="button"
          role="tab"
          :aria-selected="tab.id === activeTabId"
          :title="tab.title"
          @click="activate(tab.id)"
        >
          <span class="chip-title">{{ tab.title }}</span>
        </button>
        <button class="chip-close" type="button" @click.stop="closeTab(tab.id)" :title="t('browserPanel.closeTab')">
          <X :size="12" />
        </button>
      </div>
    </div>

    <!-- 地址栏（对齐 OpenBot BrowserAddressRow：后退/前进/刷新 + 胶囊输入） -->
    <div class="browser-address-row">
      <button class="nav-btn" :disabled="!activeTab" @click="history('back')" :title="t('browserPanel.back')">
        <ArrowLeft :size="14" />
      </button>
      <button class="nav-btn" :disabled="!activeTab" @click="history('forward')" :title="t('browserPanel.forward')">
        <ArrowRight :size="14" />
      </button>
      <button class="nav-btn" :disabled="!activeTab" @click="history('reload')" :title="t('browserPanel.reload')">
        <RotateCw :size="14" />
      </button>
      <form class="address-capsule" @submit.prevent="submitAddress">
        <input
          v-model="addressInput"
          class="address-input"
          type="text"
          spellcheck="false"
          autocomplete="off"
          :placeholder="t('browserPanel.addressPlaceholder')"
          :aria-label="t('browserPanel.addressPlaceholder')"
        />
        <button v-if="tabs.length === 0" class="address-go" type="submit">{{ t('browserPanel.newTab') }}</button>
      </form>
    </div>

    <!-- 接管 / secret 横幅（对齐 OpenBot：接管横幅 + Needs you 提示在页面区上方） -->
    <div v-if="holdBanner" class="browser-hold-banner" :data-kind="holdBanner.kind" role="status">
      <ShieldAlert v-if="holdBanner.kind === 'takeover'" :size="14" />
      <Lock v-else :size="14" />
      <div class="banner-text">
        <strong>{{ holdBanner.kind === 'takeover' ? t('browserPanel.takeoverBannerTitle') : t('browserPanel.secretBannerTitle') }}</strong>
        <span>{{ holdBanner.kind === 'takeover' ? t('browserPanel.takeoverBannerBody') : t('browserPanel.secretBannerBody') }}</span>
      </div>
      <!-- secret 输入在页面内浮层（不跳对话框） -->
      <form v-if="holdBanner.kind === 'secret'" class="banner-secret-form" @submit.prevent="submitSecret">
        <input
          v-model="secretInput"
          class="banner-secret-input"
          type="password"
          autocomplete="off"
          :placeholder="t('browserPanel.secretPlaceholder')"
        />
        <button class="banner-btn primary" type="submit">{{ t('browserPanel.secretSubmit') }}</button>
        <button class="banner-btn" type="button" @click="cancelSecret">{{ t('browserPanel.secretCancel') }}</button>
      </form>
    </div>

    <!-- 页面区：WebContentsView 由主进程挂载到主窗口；这里是它的占位容器 -->
    <div class="browser-surface" :data-empty="tabs.length === 0">
      <div v-if="tabs.length === 0" class="browser-empty-state">
        <strong>{{ t('browserPanel.emptyTitle') }}</strong>
        <span>{{ t('browserPanel.emptyDescription') }}</span>
      </div>
      <div v-else class="browser-view-anchor" :data-tab="activeTabId" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowLeft, ArrowRight, RotateCw, X, ShieldAlert, Lock } from 'lucide-vue-next'
import { browser } from '@/services/api/browser'
import { useChatSessionStore } from '@/stores/chatSession'
import { useAppStore } from '@/stores/app'
import type { BrowserProjectionPayload } from '@/shared/channels/browser'

const { t } = useI18n()
const sessionStore = useChatSessionStore()
const appStore = useAppStore()

const projection = ref<BrowserProjectionPayload>({ tabs: [], holds: [], activeTabId: null })
const addressInput = ref('')
const secretInput = ref('')
let unsubscribe: (() => void) | null = null
let disposed = false

const tabs = computed(() => projection.value.tabs)
const activeTabId = computed(() => projection.value.activeTabId)
const activeTab = computed(() => tabs.value.find(tab => tab.id === activeTabId.value) ?? null)
/** 当前会话归属的 tab 里第一个需要人的（接管/secret 提示，OpenBot 的 Needs you 口径） */
const holdBanner = computed(() => {
  const holds = projection.value.holds
  if (holds.length === 0) return null
  return holds[0]
})

function activate(tabId: string): void {
  void browser.activateTab(tabId)
}

/** InfoPanel 用 v-show 隐藏时组件不会卸载，必须显式同步可见性，否则 WebContentsView 仍盖在窗口上。 */
function syncPanelVisible(): void {
  if (disposed) return
  void browser.setPanelVisible(appStore.infoPanelVisible === true)
}

function closeTab(tabId: string): void {
  void browser.closeTab(tabId)
}

async function submitAddress(): Promise<void> {
  const url = addressInput.value.trim()
  if (!url) return
  // 无活动 tab 时先开一个（面板空态的入口）；openPanel 投影刷新后 listTabs 会出现
  if (!activeTabId.value) {
    const projectionData = await browser.openPanel(sessionStore.currentSessionId ?? null)
    projection.value = projectionData
    // 空态时 openPanel 不会建 tab，需要用 MCP 之外的通道 —— 这里直接提示用户先在聊天里打开
    if (!projectionData.tabs.length) {
      addressInput.value = ''
      return
    }
  }
  const tabId = activeTabId.value
  if (!tabId) return
  void browser.navigate(tabId, url)
  addressInput.value = ''
}

function history(direction: 'back' | 'forward' | 'reload'): void {
  const tabId = activeTabId.value
  if (!tabId) return
  void browser.history(tabId, direction)
}

function submitSecret(): void {
  // secret 不经本通道：ExtensionDialog 卡（turn store）负责应答；这里的提交按钮
  // 仅触发同一 dialogId 的应答流程由卡片完成。面板侧清空输入即可。
  secretInput.value = ''
}

function cancelSecret(): void {
  secretInput.value = ''
}

onMounted(() => {
  unsubscribe = browser.onProjection(data => {
    projection.value = data
  })
  void browser.openPanel(sessionStore.currentSessionId ?? null).then(data => {
    projection.value = data
    syncPanelVisible()
  }).catch(() => {
    syncPanelVisible()
  })
})

watch(() => appStore.infoPanelVisible, () => {
  syncPanelVisible()
})

onUnmounted(() => {
  disposed = true
  // 卸载（切 mode / 关面板）必须把主进程挂载的 WebContentsView 摘下，否则它会一直盖在窗口上常驻合成
  void browser.setPanelVisible(false)
  unsubscribe?.()
  unsubscribe = null
})
</script>

<style scoped lang="scss">
.browser-panel {
  display: flex;
  flex: 1;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
}

.browser-tab-strip {
  display: flex;
  flex: none;
  gap: 4px;
  align-items: center;
  padding: 4px 6px 0;
  overflow-x: auto;

  @include scrollbar-hidden;
}

.browser-tab-chip {
  position: relative;
  display: inline-flex;
  min-width: 120px;
  max-width: 200px;
  flex: 0 1 200px;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border-radius: var(--radius-md);
  background: transparent;
  cursor: pointer;
  color: var(--text-secondary);
  font-size: 12px;

  &:hover {
    background: var(--bg-hover);
  }

  &.active {
    background: var(--bg-elevated);
    color: var(--text-primary);
  }

  .chip-main {
    display: flex;
    flex: 1;
    min-width: 0;
    align-items: center;
    padding: 0;
    border: none;
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
  }

  .chip-title {
    @include truncate;

    flex: 1;
    min-width: 0;
    text-align: left;
  }

  .chip-close {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    padding: 2px;
    border: none;
    border-radius: var(--radius-full);
    background: transparent;
    color: var(--text-muted);
    cursor: pointer;

    &:hover {
      background: var(--bg-hover);
      color: var(--text-primary);
    }
  }
}

.browser-address-row {
  display: flex;
  height: 40px;
  flex: none;
  gap: 2px;
  align-items: center;
  padding: 0 8px;
  border-bottom: 1px solid var(--border-subtle);
  color: var(--text-secondary);
}

.nav-btn {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;

  &:hover:not(:disabled) {
    background: var(--bg-hover);
    color: var(--text-primary);
  }

  &:disabled {
    opacity: 0.4;
    cursor: default;
  }
}

.address-capsule {
  display: flex;
  height: 30px;
  flex: 1;
  min-width: 0;
  align-items: center;
  margin: 0 4px;
  padding: 0 10px;
  border-radius: var(--radius-full);
  background: var(--bg-hover);
  transition: background-color 0.15s ease, box-shadow 0.15s ease;

  &:focus-within {
    background: var(--bg-elevated);
    box-shadow: inset 0 0 0 1px var(--border-strong, var(--border-default));
  }
}

.address-input {
  flex: 1;
  min-width: 0;
  height: 100%;
  border: none;
  background: transparent;
  color: var(--text-primary);
  font-size: 12px;
  outline: none;
}

.browser-hold-banner {
  display: flex;
  flex: none;
  gap: 8px;
  align-items: center;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-subtle);
  background: color-mix(in srgb, var(--warning, #f59e0b) 12%, transparent);
  color: var(--text-primary);
  font-size: 12px;

  &[data-kind='secret'] {
    background: color-mix(in srgb, var(--accent) 10%, transparent);
  }

  .banner-text {
    display: flex;
    flex: 1;
    min-width: 0;
    flex-direction: column;
    gap: 1px;

    strong {
      font-size: 12px;
    }

    span {
      color: var(--text-secondary);
    }
  }

  .banner-secret-form {
    display: flex;
    flex: none;
    gap: 6px;
    align-items: center;
  }

  .banner-secret-input {
    width: 200px;
    height: 26px;
    padding: 0 8px;
    border: 1px solid var(--border-default);
    border-radius: var(--radius-md);
    background: var(--bg-elevated);
    color: var(--text-primary);
    font-size: 12px;
    outline: none;
  }

  .banner-btn {
    height: 26px;
    padding: 0 10px;
    border: 1px solid var(--border-default);
    border-radius: var(--radius-md);
    background: transparent;
    color: var(--text-primary);
    font-size: 12px;
    cursor: pointer;

    &.primary {
      background: var(--accent);
      border-color: var(--accent);
      color: var(--accent-text, #fff);
    }
  }
}

.browser-surface {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;

  &[data-empty='true'] {
    @include flex-center;
  }
}

.browser-empty-state {
  display: flex;
  flex-direction: column;
  gap: 4px;
  align-items: center;
  color: var(--text-muted);
  font-size: 12px;
  text-align: center;

  strong {
    color: var(--text-secondary);
    font-size: 13px;
  }
}

.browser-view-anchor {
  position: absolute;
  inset: 0;
}
</style>
