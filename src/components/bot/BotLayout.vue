<template>
  <div class="bot-layout">
    <!-- 左栏：IM 风格侧边栏 -->
    <BotSidebar
      :style="{ width: sidebarWidth + 'px' }"
      @add-agent="$emit('add-agent')"
      @add-channel="$emit('add-channel')"
    />

    <!-- 左侧拖拽分隔条 -->
    <div class="bot-resize-handle" @mousedown="startSidebarResize" />

    <!-- 中栏：主会话区（复用 SuperAgentView）-->
    <div class="bot-main">
      <SuperAgentView />
    </div>

    <!-- 右侧拖拽分隔条 -->
    <div
      v-if="appStore.infoPanelVisible || appStore.infoPanelTabs.length > 0"
      class="bot-resize-handle"
      @mousedown="startRightResize"
    />

    <!-- 右栏：保留原有 InfoPanel -->
    <div
      v-if="appStore.infoPanelVisible || appStore.infoPanelTabs.length > 0"
      v-show="appStore.infoPanelVisible"
      class="bot-right-panel"
      :style="{ width: rightWidth + 'px' }"
    >
      <InfoPanel :class="{ 'info-panel-fullscreen': appStore.infoPanelFullscreen }" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { defineAsyncComponent, ref } from 'vue'
import { useAppStore } from '@/stores/app'
import { useResizablePanel } from '@/composables/useResizablePanel'
import BotSidebar from './BotSidebar.vue'
import SuperAgentView from '../superAgent/SuperAgentView.vue'

const InfoPanel = defineAsyncComponent({
  loader: () => import('../layout/InfoPanel.vue'),
  delay: 0,
})

defineEmits<{
  'add-agent': []
  'add-channel': []
}>()

const appStore = useAppStore()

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
const sidebarWidth = ref(260)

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
