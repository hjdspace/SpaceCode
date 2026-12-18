<template>
  <div class="chat-header">
    <div class="header-left">
      <h2>{{ title }}</h2>
    </div>
    <div class="header-actions">
      <button
        class="history-btn"
        @click="emit('open-history')"
        :title="t('chatPanel.historyConversations')"
        :aria-label="t('chatPanel.historyConversations')"
      >
        <History :size="16" />
      </button>
      <span
        class="agent-badge"
        :class="{ 'agent-unapplied': agentUnapplied }"
        v-if="activeAgent"
        :title="agentUnapplied ? t('chatInput.agentNotApplied', { agent: activeAgent }) : activeAgent"
      >
        <span class="badge-dot agent-dot" aria-hidden="true"></span>
        {{ activeAgent }}
      </span>
      <ContextUsageChip
        v-if="showContextUsage"
        :session-id="sessionId"
        @open="emit('open-context')"
      />
      <!-- 只有异常状态才占位：provider / 就绪与否都能在设置页看到，常驻只会把面板开关挤出窄面板 -->
      <span
        v-if="!isConfigured"
        class="setup-warning"
        :title="t('chat.notConfigured')"
        data-testid="chat-header-setup-warning"
      >
        <span class="status-dot" aria-hidden="true"></span>
        <span class="status-text">{{ t('chat.notConfigured') }}</span>
      </span>
      <div class="panel-toggles">
        <button
          class="panel-toggle-btn"
          :class="{ 'is-active': appStore.terminalDockVisible }"
          @click="appStore.toggleTerminalDock()"
          :title="t('titleBar.toggleTerminal')"
          :aria-label="t('titleBar.toggleTerminal')"
        >
          <PanelBottom :size="16" />
        </button>
        <button
          class="panel-toggle-btn"
          :class="{ 'is-active': appStore.infoPanelVisible }"
          @click="appStore.toggleInfoPanel()"
          :title="t('titleBar.togglePanel')"
          :aria-label="t('titleBar.togglePanel')"
        >
          <PanelRight :size="16" />
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { History, PanelRight, PanelBottom } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import ContextUsageChip from '../chat/ContextUsageChip.vue'
import { useAppStore } from '@/stores/app'

// 会话头部：标题、历史入口、agent/provider/配置状态徽章、底部终端与右侧面板切换。
const props = defineProps<{
  title: string
  activeAgent: string
  agentUnapplied: boolean
  isConfigured: boolean
  showContextUsage: boolean
  /** 头部的用量芯片按这个会话读数；缺省 = 当前会话。 */
  sessionId?: string
}>()

const emit = defineEmits<{
  'open-history': []
  'open-context': []
}>()

const { t } = useI18n()
const appStore = useAppStore()

// 避免未使用 props 的 lint 告警（defineProps 的返回值在模板中使用）
void props
</script>

<style lang="scss" scoped>
.chat-header {
  height: 52px;
  flex-shrink: 0;
  padding: 0 24px;
  // 头部融入中央面板：无底色、无分隔线，整块面板读起来是一个整体
  background: transparent;
  @include flex-between;
  position: relative;

  .header-left {
    display: flex;
    align-items: center;
    gap: 12px;
    // 窄面板优先压缩标题，右侧动作区（含折叠面板按钮）永不越出容器
    flex: 1 1 auto;
    min-width: 0;
  }

  h2 {
    font-family: var(--font-display);
    font-size: var(--text-base-plus);
    font-weight: 600;
    color: var(--text-primary);
    @include truncate;
    max-width: 300px;
  }
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: 0 0 auto;
}

.agent-badge {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--text-2xs);
  font-weight: 600;
  padding: 4px 10px;
  border-radius: var(--radius-full);
  letter-spacing: 0.5px;
  text-transform: uppercase;
  background: color-mix(in srgb, var(--accent-secondary) 10%, transparent);
  color: var(--accent-primary, #6366f1);
  border: 1px solid color-mix(in srgb, var(--accent-secondary) 30%, transparent);

  .badge-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--accent-primary, #6366f1);
    flex-shrink: 0;
  }

  // 选了但引擎没落地：换成告警色，圆点改成空心，避免和「正在以该 agent 运行」长一个样
  &.agent-unapplied {
    background: color-mix(in srgb, var(--warning) 12%, transparent);
    color: var(--warning);
    border-color: color-mix(in srgb, var(--warning) 35%, transparent);

    .badge-dot {
      background: transparent;
      border: 1px solid var(--warning);
    }
  }
}

/* 未配置：唯一的常驻异常提示，配好即消失 */
.setup-warning {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--error) 10%, transparent);
  border: 1px solid color-mix(in srgb, var(--error) 30%, transparent);
  white-space: nowrap;

  .status-dot {
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--error);
    flex-shrink: 0;
  }

  .status-text {
    font-size: var(--text-2xs);
    font-weight: 500;
    color: var(--error);
  }
}

/* 两个视图开关成组：32px 按钮会各带 8px 内边距，沿用外层 8px 会让图标间空出 24px */
.panel-toggles {
  display: flex;
  align-items: center;
  gap: 2px;
}

/* 底部终端与右侧面板切换按钮：与会话绑定 */
.panel-toggle-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--radius-md);
  border: none;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: all 0.2s ease;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--accent-primary);
  }

  &.is-active {
    background: var(--surface-active);
    color: var(--accent-secondary);
  }
}

/* History Button */
.history-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: var(--radius-md);
  border: none;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: all 0.2s ease;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--accent-primary);
  }
}
</style>
