<template>
  <div class="info-panel-tab-bar">
    <button v-if="tabs.length > 0" class="home-btn" :class="{ active: appStore.panelHome }" @click="handleGoHome" :title="t('panel.home')">
      <LayoutGrid :size="14" />
    </button>
    <div v-if="tabs.length > 0" class="tabs-scroll-container" ref="scrollContainer">
      <div
        v-for="tab in tabs"
        :key="tab.id"
        class="info-tab"
        :class="{ active: tab.id === activeTabId }"
        @click="handleTabClick(tab)"
        :title="tab.title"
      >
        <component :is="tab.icon" :size="12" class="tab-icon" />
        <span class="tab-label">{{ tab.title }}</span>
        <button
          v-if="tab.closeable"
          class="tab-close"
          @click.stop="handleClose(tab.id)"
          :title="t('infoPanel.closeTab')"
        >
        <X :size="12" />
        </button>
      </div>
    </div>
    <div v-else class="tabs-spacer"></div>
    <button
      class="fullscreen-btn"
      @click="toggleFullscreen"
      :title="isFullscreen ? t('infoPanel.exitFullscreen') : t('infoPanel.enterFullscreen')"
    >
      <Minimize2 v-if="isFullscreen" :size="14" />
      <Maximize2 v-else :size="14" />
    </button>
    <button class="close-panel-btn" @click="handleClosePanel" :title="t('infoPanel.closePanel')">
      <X :size="14" />
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useAppStore, type InfoPanelTab } from '@/stores/app'
import { useI18n } from 'vue-i18n'
import { X, LayoutGrid, Maximize2, Minimize2 } from 'lucide-vue-next'
import { useDialog } from '@/composables/useDialog'

const appStore = useAppStore()
const { t } = useI18n()
const { showConfirm } = useDialog()

const tabs = computed<InfoPanelTab[]>(() => appStore.infoPanelTabs)
const activeTabId = computed(() => appStore.activeInfoTabId)
const isFullscreen = computed(() => appStore.infoPanelFullscreen)

function toggleFullscreen() {
  appStore.toggleInfoPanelFullscreen()
}

function handleTabClick(tab: InfoPanelTab) {
  appStore.panelHome = false
  appStore.activeInfoTabId = tab.id
}

function handleGoHome() {
  appStore.goPanelHome()
}

/** 关闭的 tab 若是有未保存修改的文件，先弹确认；取消则保留 tab */
async function handleClose(tabId: string) {
  const tab = appStore.infoPanelTabs.find(t => t.id === tabId)
  const tabPath = (tab?.data as { path?: string } | null)?.path
  if (appStore.fileEditDirtyPath && tabPath && tabPath === appStore.fileEditDirtyPath) {
    const confirmed = await showConfirm(t('codeViewer.discardChangesConfirm'), {
      title: t('codeViewer.unsavedChanges'),
      confirmText: t('codeViewer.discardChanges'),
      cancelText: t('common.cancel'),
      variant: 'warning',
    })
    if (!confirmed) return
    appStore.setFileEditDirtyPath(null)
  }
  appStore.closeInfoTab(tabId)
}

async function handleClosePanel() {
  if (appStore.fileEditDirtyPath) {
    const confirmed = await showConfirm(t('codeViewer.discardChangesConfirm'), {
      title: t('codeViewer.unsavedChanges'),
      confirmText: t('codeViewer.discardChanges'),
      cancelText: t('common.cancel'),
      variant: 'warning',
    })
    if (!confirmed) return
    appStore.setFileEditDirtyPath(null)
  }
  appStore.closeAllInfoTabs()
}
</script>

<style lang="scss" scoped>
.info-panel-tab-bar {
  display: flex;
  align-items: stretch;
  background: var(--bg-secondary);
  padding: 0;
  height: 36px;
  min-height: 36px;
  gap: 0;
  position: relative;
}

.tabs-spacer {
  flex: 1;
}

.tabs-scroll-container {
  display: flex;
  align-items: flex-end;
  gap: 0;
  flex: 1;
  overflow-x: auto;
  overflow-y: hidden;
  padding: 0 4px;
  @include scrollbar-hidden;
}

.info-tab {
  display: flex;
  align-items: center;
  gap: 5px;
  box-sizing: border-box;
  height: 31px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: var(--radius-md) var(--radius-md) 0 0;
  background: transparent;
  cursor: pointer;
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
  max-width: 160px;
  min-width: 60px;
  transition: background var(--transition-fast), color var(--transition-fast);
  position: relative;
  flex-shrink: 0;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  // 活跃 tab 与下方内容同一表面（bg-primary），上缘圆角 + 三边细描边，
  // 沉入内容区形成一体，不再用横线与内容隔离
  &.active {
    background: var(--bg-primary);
    border-color: var(--surface-border);
    border-bottom-color: transparent;
    color: var(--text-primary);
    font-weight: 500;
  }
}

.tab-icon {
  flex-shrink: 0;
  opacity: 0.7;
}

.tab-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: 11px;
}

.tab-close {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-muted, #9ca3af);
  border-radius: var(--radius-sm, 4px);
  cursor: pointer;
  opacity: 0;
  transition: all 0.15s ease;
  flex-shrink: 0;

  &:hover {
    background: var(--surface-glass-hover, rgba(0,0,0,0.1));
    color: var(--text-primary, #111827);
  }

  .info-tab:hover &,
  .info-tab.active & {
    opacity: 1;
  }
}

.home-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  flex-shrink: 0;
  transition: all 0.15s ease;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }

  &.active {
    color: var(--accent-primary);
  }
}

.fullscreen-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-muted, #9ca3af);
  cursor: pointer;
  flex-shrink: 0;
  transition: all 0.15s ease;

  &:hover {
    background: var(--surface-glass-hover, rgba(0,0,0,0.05));
    color: var(--text-primary, #111827);
  }

  &.is-active {
    color: var(--accent-primary);
  }
}

.close-panel-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-muted);
  border-radius: 0;
  cursor: pointer;
  flex-shrink: 0;
  transition: all 0.15s ease;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--error, #ef4444);
  }
}
</style>
