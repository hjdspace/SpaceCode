<template>
  <Transition name="modal-fade">
    <div
      v-if="show"
      class="history-modal-overlay"
      @click.self="emit('update:show', false)"
    >
      <div class="history-modal-content">
        <div class="history-modal-header">
          <h3>{{ t('chatPanel.restoreHistory') }}</h3>
          <button class="history-close-btn" @click="emit('update:show', false)">×</button>
        </div>

        <div class="history-modal-body">
          <!-- Search Input -->
          <input
            type="text"
            v-model="historySearchQuery"
            :placeholder="t('chatPanel.searchPlaceholder')"
            class="history-search-input"
            autofocus
          />

          <!-- Session List -->
          <HistorySessionList
            :search-query="historySearchQuery"
            @select="handleRestoreHistorySession"
          />
        </div>
      </div>
    </div>
  </Transition>
</template>

<script setup lang="ts">
import { ref, nextTick, defineAsyncComponent } from 'vue'
import { useI18n } from 'vue-i18n'
import { api } from '@/services/electronAPI'
import { useChatSessionStore } from '@/stores/chatSession'
import { useSplitLayoutStore } from '@/stores/splitLayout'
import { buildMessagesFromHistory } from '@/utils/sessionRestore'
import type { HistorySessionSummary } from '@/shared/channels/claudeCode'

const HistorySessionList = defineAsyncComponent(() => import('../explorer/HistorySessionList.vue'))

// 历史会话恢复：列出引擎 JSONL 历史，恢复后把会话放进当前 pane（有 paneId 时）。
const props = defineProps<{
  show: boolean
  paneId?: string
}>()

const emit = defineEmits<{
  'update:show': [value: boolean]
}>()

const { t } = useI18n()
const sessionStore = useChatSessionStore()
const splitLayout = useSplitLayoutStore()

const historySearchQuery = ref('')

async function handleRestoreHistorySession(session: HistorySessionSummary) {
  try {
    const claudeCode = api.claudeCode
    if (!claudeCode || !session?.sessionId) return

    const existingSession = sessionStore.sessions.find(s => s.id === session.sessionId)

    if (existingSession) {
      console.log('[ChatPanel] Reusing existing session:', session.sessionId)
      if (!existingSession.engineType && session.engineType) {
        existingSession.engineType = session.engineType
        existingSession.engineSessionId = session.engineSessionId
        sessionStore.saveToStorage()
      }
      sessionStore.selectSession(session.sessionId)
      emit('update:show', false)
      await nextTick()
      const reusedProjectPath = existingSession.workingDirectory || session.projectPath
      try {
        await sessionStore.loadTurnCheckpoints(session.sessionId, reusedProjectPath)
      } catch (err) {
        console.warn('[ChatPanel] loadTurnCheckpoints failed:', err)
      }
      return
    }

    const fullSession = await claudeCode.getFullSession(
      session.projectPath,
      session.sessionId,
      session.engineType,
    )
    // getFullSession 的 IPC 面按宽松记录声明（H5 侧同名方法另有实现），逐字段收窄后再用。
    if (!fullSession || !Array.isArray(fullSession.messages)) return
    const historyMessages: unknown[] = fullSession.messages
    const historyEngineType = fullSession.engineType
    const historyEngineSessionId = fullSession.engineSessionId

    const restoredSession = sessionStore.createSession(
      session.metadata?.customTitle ||
      (session.firstUserMessage ? session.firstUserMessage.slice(0, 60) : t('chatPanel.historyRestoreTitle')),
      session.projectPath,
      session.sessionId
    )
    // 恢复出的会话必须记住历史条目的引擎：pi 的续聊只认
    // pi-sessions.json 里原来的 SpaceCode sessionId，换 id 或换引擎都会变空白会话。
    restoredSession.engineType =
      session.engineType || (historyEngineType === 'claude-code' || historyEngineType === 'pi' ? historyEngineType : undefined)
    restoredSession.engineSessionId =
      session.engineSessionId || (typeof historyEngineSessionId === 'string' ? historyEngineSessionId : undefined)
    sessionStore.saveToStorage()

    const restoredMessages = buildMessagesFromHistory(historyMessages)

    for (const msg of restoredMessages) {
      // 子代理（sidechain）消息会被构建成 teammate-message，仅用于队友转录，
      // 不应进入主时间线（否则会被渲染成普通用户/助手消息）。其转录由下方
      // recordTeammateMessage 单独处理。
      if (msg.metadata?.kind === 'teammate-message') continue
      sessionStore.addMessage(msg, restoredSession.id)
    }

    for (const raw of historyMessages) {
      sessionStore.recordTeammateMessage(raw, restoredSession.id)
    }

    emit('update:show', false)

    // 分屏模式下：把恢复的会话放入当前 pane
    if (props.paneId) {
      const tabId = `session-${restoredSession.id}`
      splitLayout.setPaneContent(props.paneId, { kind: 'session', tabId })
      splitLayout.setActivePane(props.paneId)
    }

    // 历史会话加载后显式触发轮次变更卡片加载，避免依赖 MessageList watcher
    // 的时序（destructured props / 异步消息追加可能导致 watcher 未在合适时机触发）。
    await nextTick()
    try {
      await sessionStore.loadTurnCheckpoints(restoredSession.id, session.projectPath)
    } catch (err) {
      console.warn('[ChatPanel] loadTurnCheckpoints failed:', err)
    }

    console.log(
      '[ChatPanel] History session restored with original ID:',
      restoredSession.id,
      '| Messages loaded:',
      restoredSession.messages.length
    )
  } catch (error) {
    console.error('[ChatPanel] Failed to restore history session:', error)
  }
}
</script>

<style lang="scss" scoped>
.history-modal-overlay {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(4px);
  -webkit-backdrop-filter: blur(4px);
  z-index: 1000;
  display: flex;
  align-items: flex-start;
  justify-content: center;
  padding-top: 10vh;
}

.history-modal-content {
  width: 90%;
  max-width: 640px;
  max-height: 75vh;
  background: var(--bg-primary);
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-lg);
  box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5);
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

.history-modal-header {
  padding: 16px 24px;
  border-bottom: 1px solid var(--surface-border);
  @include flex-between;

  h3 {
    font-size: var(--text-lg);
    font-weight: 600;
    color: var(--text-primary);
    margin: 0;
  }
}

.history-close-btn {
  width: 28px;
  height: 28px;
  border-radius: var(--radius-md);
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--text-xl);
  cursor: pointer;
  transition: all 0.2s ease;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--error);
  }
}

.history-modal-body {
  padding: 12px;
  overflow-y: auto;
  @include scrollbar-overlay;
  flex: 1;
}

.history-search-input {
  width: 100%;
  padding: 10px 14px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--bg-primary);
  color: var(--text-primary);
  font-size: var(--text-md);
  outline: none;
  transition: all 0.2s ease;
  margin-bottom: 8px;

  &::placeholder {
    color: var(--text-muted);
  }

  &:focus {
    border-color: var(--accent-primary);
    box-shadow: 0 0 0 2px rgba(var(--accent-rgb), 0.15);
  }
}

/* Modal Transition */
.modal-fade-enter-active,
.modal-fade-leave-active {
  transition: all 0.25s ease;
}

.modal-fade-enter-from,
.modal-fade-leave-to {
  opacity: 0;

  .history-modal-content {
    transform: translateY(-10px) scale(0.98);
  }
}
</style>
