<template>
  <div class="teammate-dm-view" :data-testid="`teammate-dm-${teammateId}`">
    <!-- 顶部身份区：与频道一致，头像 + 名字 + 角色 + 绑定目录 -->
    <div v-if="teammate" class="dm-header" data-testid="teammate-dm-header">
      <TeammateAvatar
        :seed="teammate.avatarSeed"
        :hue="teammate.avatarHue"
        :color="teammate.avatarColor"
        :url="teammate.avatarUrl"
        :shape="teammate.avatarShape"
        :face="teammate.avatarFace"
        :size="28"
        :label="teammate.name"
      />
      <span class="dm-header-name" dir="auto">{{ teammate.name }}</span>
      <span v-if="teammate.title" class="dm-header-title" dir="auto">{{ teammate.title }}</span>
      <span v-if="workingDirectory" class="dm-header-directory" :title="workingDirectory">
        <Folder :size="12" aria-hidden="true" />
        <span>{{ shortDirectory }}</span>
      </span>
    </div>

    <!-- 归档队友（PA-07 遗留验收项）：DM 转只读 —— 横幅说明 + 只读消息流，不渲染输入框 -->
    <div v-if="archived" class="dm-archived-banner" data-testid="teammate-dm-archived-banner">
      <Archive :size="14" aria-hidden="true" />
      <span>{{ t('team.dmArchivedBanner') }}</span>
    </div>

    <!-- 就绪空态（OpenBot AgentChatEmptyState 式）：身份卡 + 首条消息才 spawn -->
    <TeammateDmPlaceholder v-if="showEmptyState" :teammate-id="teammateId" @select="handleQuickStart" />

    <div v-else class="dm-messages">
      <!-- 历史分页（PA-09）：SQLite 里还有更早的一页时提供入口 -->
      <button
        v-if="hasOlderHistory"
        class="dm-load-older"
        data-testid="dm-load-older"
        @click="handleLoadOlder"
      >
        {{ t('team.dmLoadOlder') }}
      </button>
      <MessageList
        :messages="messages"
        :loading="isLoading"
        :session-id="dmSessionId"
        :readonly="archived"
        presentation="im-rich"
        :assistant-author-name="teammate?.name"
        @tool-submit="handleToolSubmit"
        @tool-skip="handleToolSkip"
      >
        <template #message-avatar="{ message }">
          <TeammateAvatar
            v-if="message.role === 'assistant' && teammate"
            :seed="teammate.avatarSeed"
            :hue="teammate.avatarHue"
            :color="teammate.avatarColor"
            :url="teammate.avatarUrl"
            :shape="teammate.avatarShape"
            :face="teammate.avatarFace"
            :size="30"
            :label="teammate.name"
          />
          <User v-else-if="message.role === 'user'" :size="16" />
          <Bot v-else :size="16" />
        </template>
      </MessageList>
    </div>

    <!-- 空闲挂起提示：进程已停、上下文保留，发送即自动恢复（OpenBot 占位链同款信息量） -->
    <p v-if="suspendedHint" class="dm-suspended-hint" data-testid="teammate-dm-suspended-hint">
      {{ t('team.dmSuspendedHint') }}
    </p>

    <ChatInput
      v-if="!archived"
      class="dm-composer"
      @send="handleSend"
      @slash-command="handleSlashCommand"
      @update:model="handleModelChange"
      @stop="handleStop"
      :disabled="isLoading"
      :is-sending="isLoading"
      :model-value="currentModel"
      :working-directory="workingDirectory"
      :placeholder="composerPlaceholder"
      :session-id="dmSessionId"
      :show-work-gallery-action="false"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Archive, Bot, Folder, User } from 'lucide-vue-next'
import { useTeamStore } from '@/stores/team'
import { useTeamDmStore } from '@/stores/teamDm'
import { useChatSessionStore } from '@/stores/chatSession'
import { useTurnStore } from '@/stores/turn'
import { useSettingsStore } from '@/stores/settings'
import { buildOutgoingMessage } from '@/lib/composer-outgoing'
import TeammateDmPlaceholder from './TeammateDmPlaceholder.vue'
import TeammateAvatar from './TeammateAvatar.vue'
import MessageList from '../chat/MessageList.vue'
import ChatInput, { type AllAttachments, type SendOptions } from '../chat/ChatInput.vue'

const props = defineProps<{
  teammateId: string
}>()

const { t } = useI18n()
const teamStore = useTeamStore()
const teamDm = useTeamDmStore()
const sessionStore = useChatSessionStore()
const turnStore = useTurnStore()
const settingsStore = useSettingsStore()

/** 投影可能晚于 tab 打开到达；找不到队友时占位卡退化为通用文案。 */
const teammate = computed(() => teamStore.teammateById(props.teammateId))

/** 归档即只读（PA-07 遗留验收项：归档队友的会话转只读保留历史）。 */
const archived = computed(() => teammate.value?.archivedAt != null)

const session = computed(() => teamDm.dmSessionByTeammate(props.teammateId))
const dmSessionId = computed(() => session.value?.id)

const messages = computed(() =>
  session.value ? sessionStore.getDisplayMessages(session.value.id) : [],
)

const showEmptyState = computed(() => !archived.value && messages.value.length === 0)

/** 首条消息发送前 loading 恒为 false；发送后按 DM 会话自己的 turn 寻址。 */
const isLoading = computed(() =>
  session.value ? turnStore.getIsLoading(session.value.id) : false,
)

const workingDirectory = computed(() =>
  teammate.value?.directoryBindings[0] ?? session.value?.workingDirectory ?? undefined,
)

/** 头部目录 chip 只显示末级目录，完整路径放在 title 里。 */
const shortDirectory = computed(() => {
  const dir = workingDirectory.value
  if (!dir) return ''
  const parts = dir.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1] || dir
})

const composerPlaceholder = computed(() =>
  t('team.dmComposerPlaceholder', { name: teammate.value?.name ?? t('team.navTitle') }),
)

/** 模型：DM 会话自己的选择优先，之后是全局最近选择；变更记录到会话（下一次 spawn 生效）。 */
const currentModel = computed(
  () => session.value?.model || settingsStore.lastSelectedModel || settingsStore.config.model || '',
)

/** 挂起提示只在有历史的 DM 上出现：空会话没有可恢复的上下文，提示反而误导。 */
const suspendedHint = computed(
  () =>
    !archived.value
    && messages.value.length > 0
    && session.value?.processStatus === 'suspended',
)

onMounted(() => {
  void teamStore.ensureLoaded()
})

/** 历史分页（PA-09）：SQLite 里还有更早的一页时展示「加载更早」。 */
const hasOlderHistory = computed(
  () =>
    !archived.value
    && messages.value.length > 0
    && teamDm.dmHistoryHasMore(props.teammateId),
)

function handleLoadOlder() {
  void teamDm.loadOlderDmHistory(props.teammateId)
}

// 重启后打开队友 tab：从 SQLite 拉最新一页历史（分页合并）。SQLite 里还没有
// 这份会话时（PA-09 之前的旧 DM），store 会退回引擎转录水合并回填。挂载时
// 与会话晚到时都要触发，所以 watch 而不是只在 onMounted 里做一次。
watch(
  dmSessionId,
  (sessionId) => {
    if (!sessionId) return
    void teamDm.hydrateDmHistory(props.teammateId)
  },
  { immediate: true },
)

// ── 切换队友即挂起：旧队友的 DM 停进程（轮次在飞时由 idle sweeper 收尾后挂起）──
watch(
  () => props.teammateId,
  (_next, previous) => {
    if (previous && previous !== _next) teamDm.suspendDm(previous)
  },
)

// 关闭 DM tab / 切到非队友 tab：视图卸载前挂起当前 DM
onUnmounted(() => {
  teamDm.suspendDm(props.teammateId)
})

// ── 发送 / 中止：复用 turn 管线（流式、工具卡、权限卡全部沿用）──
async function handleSend(content: string, attachments: AllAttachments, options?: SendOptions) {
  const tm = teammate.value
  if (!tm || tm.archivedAt) return
  const hasContent =
    content.trim().length > 0 || attachments.files.length > 0 || attachments.images.length > 0
  if (!hasContent) return

  const { messageContent, userContent } = buildOutgoingMessage(content, attachments, options)
  try {
    await teamDm.sendDmMessage(tm, messageContent, userContent, attachments)
  } catch (error) {
    console.error('[TeammateDmView] send failed:', error)
  }
}

function handleQuickStart(prompt: string) {
  void handleSend(prompt, { files: [], images: [] })
}

async function handleStop() {
  try {
    await teamDm.abortDm(props.teammateId)
  } catch (error) {
    console.error('[TeammateDmView] stop failed:', error)
  }
}

/**
 * 斜杠命令按普通消息发给引擎：引擎原生命令（/help /cost 等）由 CLI 自己处理；
 * 宿主 UI 命令在 DM 里没有对应的弹窗宿主，转发原文是最诚实的行为。
 */
async function handleSlashCommand(
  command: string,
  args: string,
  _attachments: AllAttachments,
  displayLabel?: string,
) {
  const tm = teammate.value
  if (!tm || tm.archivedAt) return
  const text = displayLabel || `/${command}${args ? ` ${args}` : ''}`
  try {
    await teamDm.sendDmMessage(tm, text, text, { files: [], images: [] })
  } catch (error) {
    console.error('[TeammateDmView] slash command failed:', error)
  }
}

/**
 * 模型选择记录到 DM 会话：与普通会话同一口径（输入框拥有选择权），
 * 下一次 spawn 生效（挂起恢复 / 漂移重启都会带上它）。
 */
function handleModelChange(model: string) {
  const s = session.value
  if (!s || s.model === model) return
  s.model = model
  sessionStore.saveToStorage()
}

// ── 工具问答 / 授权：与主聊天同源，按 DM 会话自己的 id 寻址 ──
async function handleToolSubmit(
  messageId: string,
  toolId: string,
  updatedInput: Record<string, unknown>,
) {
  const sid = dmSessionId.value
  if (!sid) return
  if (turnStore.hasPendingPermissionForToolUse(toolId)) {
    await turnStore.allowPermission(messageId, toolId, updatedInput)
    return
  }
  const answers = (updatedInput?.answers as Record<string, string> | undefined) ?? {}
  await turnStore.submitToolAnswer(sid, messageId, toolId, answers)
}

async function handleToolSkip(messageId: string, toolId: string) {
  const sid = dmSessionId.value
  if (!sid) return
  if (turnStore.hasPendingPermissionForToolUse(toolId)) {
    await turnStore.denyPermission(messageId, toolId, 'User skipped')
    return
  }
  await turnStore.skipToolAnswer(sid, messageId, toolId)
}
</script>

<style scoped lang="scss">
.teammate-dm-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.dm-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;

  .dm-header-name {
    font-size: 14px;
    font-weight: 600;
    color: var(--text-primary);
  }

  .dm-header-title {
    font-size: 12px;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .dm-header-directory {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    margin-left: auto;
    font-size: 11px;
    color: var(--text-muted);
    background: var(--surface-glass);
    border: 1px solid var(--surface-border);
    padding: 2px 8px;
    border-radius: var(--radius-full);
    max-width: 200px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

/* 与频道一致的 IM 气泡列宽：工具/权限卡需要比默认 720px 更宽的落点 */
.teammate-dm-view :deep(.messages-container.im) {
  max-width: 1120px;
  width: 100%;
}

.dm-archived-banner {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  margin: 12px 16px 0;
  padding: 7px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--surface-glass);
  color: var(--text-secondary);
  font-size: 12px;
}

.dm-messages {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.dm-load-older {
  align-self: center;
  margin: 10px 0 2px;
  padding: 4px 14px;
  border: 1px solid var(--border-subtle);
  border-radius: 999px;
  background: var(--surface-glass);
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;

  &:hover {
    color: var(--text-primary);
    border-color: var(--border-medium, var(--border-subtle));
  }
}

.dm-suspended-hint {
  margin: 0 16px 6px;
  text-align: center;
  font-size: 11.5px;
  color: var(--text-muted);
}

.dm-composer {
  flex-shrink: 0;
}
</style>
