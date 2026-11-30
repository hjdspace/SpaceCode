<template>
  <div class="composer-float-row">
    <!-- 悬浮任务/改动状态栏 -->
    <ComposerStatusBar
      v-if="statusBarVisible"
      :session-id="sessionId"
      :open-task-panel="openTaskPanel"
    />
    <button
      v-if="scrollToLatestVisible"
      type="button"
      class="scroll-to-latest-btn"
      :title="t('chat.scrollToBottom')"
      :aria-label="t('chat.scrollToBottom')"
      @click="emit('scroll-to-latest')"
      @mousedown.middle.prevent="emit('scroll-to-latest')"
    >
      <ArrowDown :size="16" />
    </button>
  </div>
</template>

<script setup lang="ts">
import { ArrowDown } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import ComposerStatusBar from './ComposerStatusBar.vue'

// 输入框上方的悬浮行：状态胶囊与「回到最新消息」按钮共处一行。
// 行整体居中 —— 只有按钮时它在正中，胶囊出现后按钮自然落在胶囊右侧。
defineProps<{
  sessionId?: string
  statusBarVisible: boolean
  scrollToLatestVisible: boolean
  openTaskPanel: boolean
}>()

const emit = defineEmits<{
  'scroll-to-latest': []
}>()

const { t } = useI18n()
</script>

<style lang="scss" scoped>
.composer-float-row {
  position: absolute;
  bottom: calc(100% + 8px);
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 8px;
  max-width: calc(100% - 16px);
  z-index: 30;
}

.scroll-to-latest-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 1px solid var(--surface-border-strong);
  border-radius: 50%;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.08);
  cursor: pointer;
  transition: all 0.2s ease;

  &:hover {
    color: var(--text-primary);
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.1);
  }
}
</style>
