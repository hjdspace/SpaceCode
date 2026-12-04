<template>
  <div class="channel-conversation-view" :data-testid="`channel-conversation-${channelId}`">
    <!-- 频道头部：频道名 + 用途 + 绑定目录 -->
    <div class="channel-header" data-testid="channel-conversation-header">
      <Hash :size="16" aria-hidden="true" />
      <span class="channel-header-name" dir="auto">{{ channelName }}</span>
      <span v-if="channelPurpose" class="channel-header-purpose" dir="auto">{{ channelPurpose }}</span>
      <span v-if="boundDirectory" class="channel-header-directory" :title="boundDirectory">
        <Folder :size="12" aria-hidden="true" />
        <span>{{ shortDirectory }}</span>
      </span>
    </div>

    <!-- 频道消息区域 -->
    <div class="channel-messages">
      <!-- 历史分页入口 -->
      <button
        v-if="hasOlder"
        class="channel-load-older"
        data-testid="channel-load-older"
        :disabled="loadingOlder"
        @click="handleLoadOlder"
      >
        {{ loadingOlder ? t('team.channelLoadingOlder') : t('team.channelLoadOlder') }}
      </button>

      <!-- 空态卡 -->
      <div v-if="!loading && messages.length === 0" class="channel-empty-state">
        <Hash :size="48" />
        <p class="channel-empty-title">{{ t('team.channelEmptyTitle') }}</p>
        <p class="channel-empty-desc">{{ t('team.channelEmptyDesc', { name: channelName }) }}</p>
      </div>

      <!-- 消息列表（复用 DM 的 MessageList） -->
      <MessageList
        v-else
        :messages="messages"
        :loading="loading"
        :readonly="false"
        :session-id="channelSessionId"
        @tool-submit="handleToolSubmit"
        @tool-skip="handleToolSkip"
      />
    </div>

    <!-- 频道任务区（PA-20 #149） -->
    <div v-if="channelTasks.length > 0" class="channel-tasks-section" data-testid="channel-tasks-section">
      <div class="channel-tasks-header">
        <CheckSquare :size="12" aria-hidden="true" />
        <span>{{ t('team.channelTasksTitle') }}</span>
      </div>
      <ChannelTaskCard
        v-for="task in channelTasks"
        :key="task.id"
        :task="task"
        @open-ticket="handleOpenTicket"
      />
    </div>

    <!-- 输入区域 -->
    <div class="channel-composer-wrapper">
      <!-- @ 提及提示条 -->
      <div v-if="mentionHint" class="mention-hint" data-testid="mention-hint">
        <AtSign :size="12" aria-hidden="true" />
        <span>{{ mentionHint }}</span>
      </div>
      <ChatInput
        class="channel-composer"
        :disabled="sending"
        :is-sending="sending"
        :placeholder="composerPlaceholder"
        :working-directory="effectiveDirectory"
        :show-work-gallery-action="false"
        :draft-scope="'none'"
        @send="handleSend"
        @stop="handleStop"
        @input="handleDraftInput"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 频道会话视图（PA-19 #148）。
 *
 * 功能：
 * - 复用 MessageList 渲染频道消息（富块与 DM 一致）
 * - 输入框发消息到频道
 * - @ 某队友才触发其发言；未 @ 任何队友时没有队友被触发
 * - 频道绑定目录作为默认工作目录；未绑定时回退队友目录
 * - 频道历史注入有预算上限，不无限拼接
 *
 * 参考 OpenBot ConversationView.tsx + ConversationComposer.tsx：
 * - 头部信息区 + 消息时间线 + 底部输入框三段布局
 * - @ mention 用 hint 条预览被触发的队友
 */
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Hash, Folder, AtSign, CheckSquare } from 'lucide-vue-next'
import { useChannelStore } from '@/stores/channel'
import { useTeamStore } from '@/stores/team'
import { useTeamDmStore } from '@/stores/teamDm'
import { parseMentions } from '@/utils/channelMention'
import { buildChannelHistoryContext } from '@/utils/channelHistoryBudget'
import type { TeammateSummary, ChannelMessageSummary } from '@/shared/channels/team'
import type { Message } from '@/types'
import type { AllAttachments, SendOptions } from '../chat/ChatInput.vue'
import MessageList from '../chat/MessageList.vue'
import ChatInput from '../chat/ChatInput.vue'
import ChannelTaskCard from './ChannelTaskCard.vue'

const props = defineProps<{
  channelId: string
}>()

const { t } = useI18n()
const channelStore = useChannelStore()
const teamStore = useTeamStore()
const teamDm = useTeamDmStore()

// ── 频道信息 ────────────────────────────────────────────────────────────

const channelItem = computed(() => channelStore.channelById(props.channelId))

const channelName = computed(() => channelItem.value?.channel.name ?? '')
const channelPurpose = computed(() => channelItem.value?.channel.purpose ?? '')
const boundDirectory = computed(() => channelItem.value?.channel.directories[0] ?? '')

const shortDirectory = computed(() => {
  const dir = boundDirectory.value
  if (!dir) return ''
  const parts = dir.replace(/\\/g, '/').split('/')
  return parts[parts.length - 1] || dir
})

/**
 * 频道执行时的默认工作目录：频道绑定目录优先，未绑定回退队友目录。
 * 验收标准：绑定目录被用于该频道的执行，未绑定时回退队友目录
 */
const effectiveDirectory = computed(() => {
  if (boundDirectory.value) return boundDirectory.value
  // 回退：频道成员中第一个 agent 队友的目录绑定
  const agentMembers = channelItem.value?.members.filter((m) => m.role === 'agent') ?? []
  for (const member of agentMembers) {
    const tm = teamStore.teammateById(member.memberId)
    if (tm?.directoryBindings[0]) return tm.directoryBindings[0]
  }
  return undefined
})

// ── 消息 ────────────────────────────────────────────────────────────────

const messages = computed(() => channelStore.getMessages(props.channelId))
const loading = computed(() => channelStore.isLoadingMessages(props.channelId))
const hasOlder = computed(() => channelStore.hasOlderHistory(props.channelId))
const loadingOlder = computed(() => channelStore.isLoadingMessages(props.channelId) && hasOlder.value)

const sending = ref(false)

const composerPlaceholder = computed(() =>
  t('team.channelComposerPlaceholder', { name: channelName.value }),
)

/** 频道会话的虚拟 sessionId（频道消息不绑定引擎会话，但 MessageList 需要 prop） */
const channelSessionId = computed(() => `channel-${props.channelId}`)

// ── @ 提及 ──────────────────────────────────────────────────────────────

/** 当前输入框草稿（追踪 @ mention） */
const draftText = ref('')

/** 被解析出的 @ 队友 ID 列表 */
const mentionedTeammateIds = computed(() =>
  parseMentions(draftText.value, teamStore.teammates),
)

/** @ 提及提示文案：展示被触发的队友名 */
const mentionHint = computed(() => {
  const ids = mentionedTeammateIds.value
  if (ids.length === 0) return ''
  const names = ids
    .map((id) => teamStore.teammateById(id)?.name)
    .filter((n): n is string => !!n)
  if (names.length === 0) return ''
  return t('team.channelMentionHint', { names: names.join(', ') })
})

/** 输入框草稿变化时更新（用于实时解析 @ mention） */
function handleDraftInput(text: string) {
  draftText.value = text
}

// ── 生命周期 ────────────────────────────────────────────────────────────

// ── 频道任务（PA-20 #149） ──────────────────────────────────────────────

const channelTasks = computed(() => channelStore.getTasks(props.channelId))

/** 打开任务关联的工单（升级路径） */
function handleOpenTicket(ticketId: string) {
  // 工单跳转：由上层的 SuperAgent 视图处理
  // 这里通过事件向父级传递，或直接调用 app store 的导航
  void ticketId
}

onMounted(() => {
  void channelStore.ensureLoaded()
  void teamStore.ensureLoaded()
  void channelStore.loadMessages(props.channelId)
  void channelStore.markRead(props.channelId)
  void channelStore.loadTasks(props.channelId)
})

// 切换频道时重新加载
watch(
  () => props.channelId,
  (newId, oldId) => {
    if (newId !== oldId) {
      void channelStore.loadMessages(newId)
      void channelStore.markRead(newId)
      void channelStore.loadTasks(newId)
    }
  },
)

// ── 辅助：Message → ChannelMessageSummary（用于构建历史上下文） ──────────

function messageToSummary(msg: Message): ChannelMessageSummary {
  const meta = msg.metadata
  return {
    id: msg.id,
    channelId: props.channelId,
    authorId: meta?.authorId ?? 'unknown',
    authorKind: (meta?.authorKind ?? 'human') as 'human' | 'agent' | 'coordinator',
    body: msg.content,
    replyToMessageId: meta?.replyToMessageId ?? null,
    seq: meta?.seq ?? 0,
    createdAt: new Date(msg.timestamp).toISOString(),
  }
}

// ── 事件处理 ────────────────────────────────────────────────────────────

function handleLoadOlder() {
  void channelStore.loadOlder(props.channelId)
}

/**
 * 发送消息到频道：
 * 1. 消息落库（人类用户身份）
 * 2. 解析 @ mentions → 触发被提及的队友
 * 3. 未 @ 任何队友时不触发任何队友
 *
 * 验收标准：
 * - 未 @ 任何队友时没有队友被触发
 * - @ 一个队友只触发该队友，其他成员不动
 */
async function handleSend(content: string, _attachments: AllAttachments, _options?: SendOptions) {
  const text = content.trim()
  if (!text) return

  sending.value = true
  draftText.value = ''

  try {
    // 1. 消息落库
    const sent = await channelStore.sendMessage(props.channelId, text)
    if (!sent) return

    // 2. 解析 @ mentions
    const mentionIds = parseMentions(text, teamStore.teammates)

    // 3. 未 @ 任何队友 → 不触发
    if (mentionIds.length === 0) return

    // 4. 为每个被 @ 的队友构建上下文并发送
    const historyCtx = buildChannelHistoryContext(
      messages.value.map(messageToSummary),
    )

    for (const teammateId of mentionIds) {
      const tm = teamStore.teammateById(teammateId)
      if (!tm || tm.archivedAt) continue

      // 通过 DM store 触发队友：把频道消息和上下文注入到队友的 DM 会话
      const triggerMessage = historyCtx
        ? `${text}\n\n${historyCtx}`
        : text
      await teamDm.sendDmMessage(
        tm as TeammateSummary,
        triggerMessage,
        text,
      )
    }
  } catch (err) {
    console.error('[ChannelConversationView] send failed:', err)
  } finally {
    sending.value = false
  }
}

async function handleStop() {
  // 频道消息发送是同步落库，无需中止；@ 触发的队友 DM 中止由各自的 DM store 管理
}

async function handleToolSubmit(
  _messageId: string,
  _toolId: string,
  _updatedInput: Record<string, unknown>,
) {
  // 频道消息的工具卡处理：频道消息不直接绑定引擎会话，
  // @ 触发的队友 DM 会话自行管理工具问答
}

async function handleToolSkip(_messageId: string, _toolId: string) {
  // 同上
}
</script>

<style scoped lang="scss">
.channel-conversation-view {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.channel-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 16px;
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;

  .channel-header-name {
    font-size: 14px;
    font-weight: 600;
    color: var(--text-primary);
  }

  .channel-header-purpose {
    font-size: 12px;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .channel-header-directory {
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

.channel-messages {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.channel-load-older {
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

  &:disabled {
    opacity: 0.6;
    cursor: default;
  }
}

.channel-empty-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: var(--text-muted);
  padding: 24px;

  .channel-empty-title {
    font-size: 16px;
    font-weight: 600;
    color: var(--text-secondary);
    margin: 0;
  }

  .channel-empty-desc {
    font-size: 13px;
    line-height: 1.5;
    text-align: center;
    max-width: 360px;
    margin: 0;
  }
}

.channel-tasks-section {
  flex-shrink: 0;
  padding: 0 16px 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 200px;
  overflow-y: auto;

  .channel-tasks-header {
    display: flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    font-weight: 600;
    color: var(--text-muted);
    text-transform: uppercase;
    letter-spacing: 0.03em;
    margin-bottom: 2px;
  }
}

.channel-composer-wrapper {
  flex-shrink: 0;
  position: relative;
}

.mention-hint {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 16px 4px;
  padding: 4px 10px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--accent-primary) 8%, var(--surface-glass));
  color: var(--text-secondary);
  font-size: 11.5px;
}

.channel-composer {
  flex-shrink: 0;
}
</style>
