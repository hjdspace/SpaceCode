<template>
  <div class="channel-conversation-view" :data-testid="`channel-conversation-${channelId}`">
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
        presentation="im"
        @tool-submit="handleToolSubmit"
        @tool-skip="handleToolSkip"
      >
        <template #message-avatar="{ message }">
          <TeammateAvatar
            v-if="teammateForMessage(message)"
            :seed="teammateForMessage(message)!.avatarSeed"
            :hue="teammateForMessage(message)!.avatarHue"
            :color="teammateForMessage(message)!.avatarColor"
            :url="teammateForMessage(message)!.avatarUrl"
            :shape="teammateForMessage(message)!.avatarShape"
            :face="teammateForMessage(message)!.avatarFace"
            :size="30"
            :label="teammateForMessage(message)!.name"
          />
          <User v-else-if="message.role === 'user'" :size="16" />
          <Bot v-else :size="16" />
        </template>
        <!-- 等待助手回复期间，在消息流末尾挂与气泡同列的思考提示 -->
        <template #append>
          <div
            v-if="activeChannelTeammates.length > 0"
            class="channel-thinking"
            data-testid="channel-activity"
            role="status"
            aria-live="polite"
          >
            <span class="channel-thinking-avatars" aria-hidden="true">
              <TeammateAvatar
                v-for="teammate in activeChannelTeammates"
                :key="teammate.id"
                :seed="teammate.avatarSeed"
                :hue="teammate.avatarHue"
                :color="teammate.avatarColor"
                :url="teammate.avatarUrl"
                :shape="teammate.avatarShape"
                :face="teammate.avatarFace"
                :size="24"
                :label="teammate.name"
              />
            </span>
            <span class="channel-thinking-label">
              <span class="channel-thinking-name">{{ activeChannelTeammateNames }}</span>
              <span class="channel-thinking-phrase">{{ thinkingPhrase }}</span>
            </span>
          </div>
        </template>
        <!-- 消息菜单：本消息产生的任务，可直接停止 / 恢复 / 改派 -->
        <template #after-message="{ message }">
          <div
            v-if="tasksForMessage(message).length > 0"
            class="channel-message-task-actions"
            :data-testid="`message-task-actions-${message.id}`"
          >
            <span class="channel-message-task-label">{{ t('team.channelMessageTasks') }}</span>
            <template v-for="task in tasksForMessage(message)" :key="task.id">
              <button
                v-if="canStopTask(task)"
                class="message-task-action"
                @click="channelStore.taskAction(channelId, task.id, 'stop')"
              >
                {{ t('team.channelTaskActionStop') }}
              </button>
              <button
                v-if="canResumeTask(task)"
                class="message-task-action"
                @click="channelStore.taskAction(channelId, task.id, 'resume')"
              >
                {{ t('team.channelTaskActionResume') }}
              </button>
              <template v-if="canReassignTask(task)">
                <select
                  v-model="messageReassignTargets[task.id]"
                  class="message-task-reassign"
                  :aria-label="t('team.channelTaskActionReassign')"
                >
                  <option value="" disabled>{{ t('team.channelTaskReassignPlaceholder') }}</option>
                  <option v-for="member in reassignCandidates" :key="member.id" :value="member.id">
                    {{ member.name }}
                  </option>
                </select>
                <button
                  class="message-task-action"
                  :disabled="!messageReassignTargets[task.id]"
                  @click="submitMessageReassign(task)"
                >
                  {{ t('team.channelTaskActionReassign') }}
                </button>
              </template>
            </template>
          </div>
        </template>
      </MessageList>
    </div>

    <!-- 输入区域 -->
    <div class="channel-composer-wrapper">
      <!-- #164 频道内审批：复用主聊天的卡片，原地回答后引擎继续 -->
      <div
        v-if="pendingApprovals.length > 0"
        class="channel-approvals"
        data-testid="channel-approvals"
      >
        <div class="channel-approvals-title">
          {{ t('team.channelApprovalsTitle', { count: pendingApprovals.length }) }}
        </div>
        <PermissionRequestCard
          v-for="approval in pendingApprovals"
          :key="approval.id"
          :message-id="approval.id"
          :tool-use-id="approval.toolUseId ?? approval.requestId"
          :tool-name="approval.toolName"
          :input="approval.input"
          :responder="(decision) => channelStore.respondApproval(channelId, approval.id, decision)"
        />
      </div>

      <!-- #164 任务投影：所有者、状态、排队位置与生命周期动作都在卡片上 -->
      <details
        v-if="visibleTasks.length > 0"
        :key="channelId"
        class="channel-task-attention"
        data-testid="channel-tasks-section"
        open
      >
        <summary class="channel-task-attention-title">
          <span class="channel-task-attention-label">
            <CheckSquare :size="14" aria-hidden="true" />
            <span>{{ t('team.channelTasksActive', { count: visibleTasks.length }) }}</span>
          </span>
          <ChevronDown :size="14" class="channel-task-chevron" aria-hidden="true" />
        </summary>
        <ChannelTaskCard
          v-for="task in visibleTasks"
          :key="task.id"
          :task="task"
          :members="reassignCandidates"
          @open-ticket="handleOpenTicket"
          @action="handleTaskAction"
        />
      </details>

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
        :show-next-reply="false"
        appearance="im"
        :enable-teammate-mentions="true"
        :teammate-mentions="channelTeammateMentions"
        @send="handleSend"
        @stop="handleStop"
        @input="handleDraftInput"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 频道会话视图（PA-19 #148 / #164）。
 *
 * #164 后渲染层不再编排：发消息是一条命令，选主 / 路由 / 建任务 / 投递
 * 全部在主进程完成；这里只渲染消息与任务投影，生命周期动作也只发命令。
 *
 * 复用 MessageList 渲染频道消息；@ mention 仅用于输入提示，
 * 真正的所有者判定以主进程为准。
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Bot, Hash, User, AtSign, CheckSquare, ChevronDown } from 'lucide-vue-next'
import { useChannelStore } from '@/stores/channel'
import { useTeamStore } from '@/stores/team'
import { parseMentions } from '@/utils/channelMention'
import type {
  ChannelTaskAction,
  ChannelTaskSummary,
  TeammateSummary,
} from '@/shared/channels/team'
import type { Message } from '@/types'
import type { AllAttachments, SendOptions } from '../chat/ChatInput.vue'
import MessageList from '../chat/MessageList.vue'
import ChatInput from '../chat/ChatInput.vue'
import ChannelTaskCard from './ChannelTaskCard.vue'
import TeammateAvatar from './TeammateAvatar.vue'
import PermissionRequestCard from '../chat/tools/PermissionRequestCard.vue'
import { useActivityLabels } from '@/composables/useTurnActivity'

const props = defineProps<{
  channelId: string
}>()

const { t, locale } = useI18n()
const channelStore = useChannelStore()
const teamStore = useTeamStore()

// ── 频道信息 ────────────────────────────────────────────────────────────

const channelItem = computed(() => channelStore.channelById(props.channelId))

const channelName = computed(() => channelItem.value?.channel.name ?? '')
const boundDirectory = computed(() => channelItem.value?.channel.directories[0] ?? '')

/**
 * 频道执行时的默认工作目录：频道绑定目录优先，未绑定回退队友目录。
 */
const effectiveDirectory = computed(() => {
  if (boundDirectory.value) return boundDirectory.value
  const agentMembers = channelItem.value?.members.filter((m) => m.role === 'agent') ?? []
  for (const member of agentMembers) {
    const tm = teamStore.teammateById(member.memberId)
    if (tm?.directoryBindings[0]) return tm.directoryBindings[0]
  }
  return undefined
})

const channelTeammateMentions = computed(() => {
  const memberIds = new Set(
    channelItem.value?.members.filter((member) => member.role === 'agent').map((member) => member.memberId) ?? [],
  )
  return teamStore.teammates
    .filter((teammate) => teammate.archivedAt === null && memberIds.has(teammate.id))
    .map(({ id, name, title }) => ({ id, name, title }))
})

const channelTeammates = computed(() => channelTeammateMentions.value
  .map(({ id }) => teamStore.teammateById(id))
  .filter((teammate): teammate is TeammateSummary => !!teammate))

const reassignCandidates = computed(() =>
  channelTeammateMentions.value.map(({ id, name }) => ({ id, name })),
)

// ── 消息 ────────────────────────────────────────────────────────────────

const messages = computed(() => channelStore.getMessages(props.channelId).map((message) => {
  const authorId = message.metadata?.authorId
  const authorName = typeof authorId === 'string'
    ? teamStore.teammateById(authorId)?.name
    : undefined
  const resolvedAuthorName = authorName ?? (message.metadata?.authorKind === 'coordinator' ? t('team.routerName') : undefined)
  return resolvedAuthorName
    ? { ...message, metadata: { ...message.metadata, authorName: resolvedAuthorName } }
    : message
}))
const loading = computed(() => channelStore.isLoadingMessages(props.channelId))
const hasOlder = computed(() => channelStore.hasOlderHistory(props.channelId))
const loadingOlder = computed(() => channelStore.isLoadingMessages(props.channelId) && hasOlder.value)

const sending = ref(false)

const composerPlaceholder = computed(() =>
  t('team.channelComposerPlaceholder', { name: channelName.value }),
)

/** 频道会话的虚拟 sessionId（频道消息不绑定引擎会话，但 MessageList 需要 prop） */
const channelSessionId = computed(() => `channel-${props.channelId}`)

// ── @ 提及（输入提示） ──────────────────────────────────────────────────

const draftText = ref('')

const mentionedTeammateIds = computed(() =>
  parseMentions(draftText.value, channelTeammates.value),
)

const mentionHint = computed(() => {
  const ids = mentionedTeammateIds.value
  if (ids.length === 0) return ''
  const names = ids
    .map((id) => teamStore.teammateById(id)?.name)
    .filter((n): n is string => !!n)
  if (names.length === 0) return ''
  return t('team.channelMentionHint', { names: names.join(', ') })
})

function handleDraftInput(text: string) {
  draftText.value = text
}

// ── 频道任务投影（#164） ───────────────────────────────────────────────

const channelTasks = computed(() => channelStore.getTasks(props.channelId))

/** 仍在进行或需要人处理的任务（归档与终态不占输入区）。 */
const visibleTasks = computed(() => channelTasks.value.filter((task) =>
  task.archivedAt === null &&
  ['queued', 'running', 'waiting', 'paused', 'failed'].includes(task.state),
))

const activeChannelTeammates = computed(() => {
  const assigneeIds = new Set(channelTasks.value
    .filter((task) => task.state === 'running' || task.state === 'waiting')
    .map((task) => task.assigneeId))
  return [...assigneeIds]
    .map((id) => teamStore.teammateById(id))
    .filter((teammate): teammate is TeammateSummary => !!teammate)
})

const activeChannelTeammateNames = computed(() => activeChannelTeammates.value
  .map(({ name }) => name)
  .join(locale.value === 'zh-CN' ? '、' : ', '))

const pendingApprovals = computed(() => channelStore.getPendingApprovals(props.channelId))

// 等待队友回复时轮换「思考中 / 整理信息中…」等状态，避免静止的等待被误读成卡住。
const activityPhrases = useActivityLabels()
const phraseIndex = ref(0)
const thinkingPhrase = computed(() => {
  const pool = activityPhrases.value
  return pool.length ? pool[phraseIndex.value % pool.length] : ''
})
let phraseTimer: number | undefined
watch(
  () => activeChannelTeammates.value.length > 0,
  (working) => {
    if (working && phraseTimer === undefined) {
      phraseTimer = window.setInterval(() => { phraseIndex.value += 1 }, 2400)
    } else if (!working && phraseTimer !== undefined) {
      window.clearInterval(phraseTimer)
      phraseTimer = undefined
    }
  },
  { immediate: true },
)
onUnmounted(() => {
  if (phraseTimer !== undefined) window.clearInterval(phraseTimer)
})

function teammateForMessage(message: Message): TeammateSummary | undefined {
  const authorId = message.metadata?.authorId
  return typeof authorId === 'string' ? teamStore.teammateById(authorId) : undefined
}

/** 打开任务关联的工单（升级路径） */
function handleOpenTicket(ticketId: string) {
  // 工单跳转：由上层的 Super Agent 视图处理
  void ticketId
}

onMounted(() => {
  void channelStore.ensureLoaded()
  void teamStore.ensureLoaded()
  void channelStore.loadMessages(props.channelId)
  void channelStore.markRead(props.channelId)
  void channelStore.loadTasks(props.channelId)
  void channelStore.loadApprovals(props.channelId)
})

// 切换频道时重新加载
watch(
  () => props.channelId,
  (newId, oldId) => {
    if (newId === oldId) return
    void channelStore.loadMessages(newId)
    void channelStore.markRead(newId)
    void channelStore.loadTasks(newId)
    void channelStore.loadApprovals(newId)
  },
)

// ── 事件处理 ────────────────────────────────────────────────────────────

function handleLoadOlder() {
  void channelStore.loadOlder(props.channelId)
}

/**
 * 发送消息到频道（#164）：只做两件事 —— 消息落库、发一条 respond 命令。
 * 选主 / 路由 / 建任务 / 投递全部在主进程完成，渲染层不再阻塞等待。
 */
async function handleSend(content: string, _attachments: AllAttachments, _options?: SendOptions) {
  const text = content.trim()
  if (!text) return

  sending.value = true
  draftText.value = ''
  try {
    const message = await channelStore.sendMessage(props.channelId, text)
    if (!message) return
    // 不 await：协调者路由可能跑一整个引擎回合，输入框应立即恢复。
    void channelStore.respond(props.channelId, message.id)
  } catch (err) {
    console.error('[ChannelConversationView] send failed:', err)
  } finally {
    sending.value = false
  }
}

/** 输入区停止：停掉本频道所有在跑/排队的任务（逐任务服务端命令）。 */
async function handleStop() {
  const active = channelTasks.value.filter((task) =>
    task.archivedAt === null && ['queued', 'running', 'waiting'].includes(task.state),
  )
  await Promise.all(active.map((task) =>
    channelStore.taskAction(props.channelId, task.id, 'stop'),
  ))
}

/** 任务卡上的生命周期动作。 */
function handleTaskAction(
  action: ChannelTaskAction,
  task: ChannelTaskSummary,
  assigneeId?: string,
) {
  void channelStore.taskAction(props.channelId, task.id, action, assigneeId)
}

// ── 消息菜单里的任务动作（与任务卡同一批服务端命令） ──────────────────

const messageReassignTargets = ref<Record<string, string>>({})

function tasksForMessage(message: Message): ChannelTaskSummary[] {
  if (message.role !== 'user') return []
  return channelTasks.value.filter((task) => task.requestMessageId === message.id)
}

function canStopTask(task: ChannelTaskSummary): boolean {
  return ['queued', 'running', 'waiting'].includes(task.state)
}

function canResumeTask(task: ChannelTaskSummary): boolean {
  return task.state === 'paused' || task.state === 'failed'
}

function canReassignTask(task: ChannelTaskSummary): boolean {
  return reassignCandidates.value.length > 0 &&
    ['queued', 'running', 'waiting', 'paused', 'failed'].includes(task.state)
}

function submitMessageReassign(task: ChannelTaskSummary) {
  const target = messageReassignTargets.value[task.id]
  if (!target) return
  delete messageReassignTargets.value[task.id]
  void channelStore.taskAction(props.channelId, task.id, 'reassign', target)
}

async function handleToolSubmit(
  _messageId: string,
  _toolId: string,
  _updatedInput: Record<string, unknown>,
) {
  // 频道消息不直接绑定引擎会话；工具审批经 #164 的审批卡处理。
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

.channel-messages {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.channel-conversation-view :deep(.messages-container.im) {
  max-width: 1120px;
  width: 100%;
}

.channel-conversation-view :deep(.agent-timeline.im .event-text-content) {
  max-width: min(100%, 900px);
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

.channel-approvals {
  flex-shrink: 0;
  max-height: 40vh;
  overflow: auto;
  margin: 0 16px 8px;
  padding: 8px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-primary);
  @include scrollbar-thin;
}

.channel-approvals-title {
  padding: 2px 6px 8px;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 600;
}

.channel-task-attention {
  flex-shrink: 0;
  max-height: 32vh;
  overflow: auto;
  margin: 0 16px 8px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--bg-primary);
  padding: 8px;
  @include scrollbar-thin;
}

// 消息流末尾的等待提示：与气泡同列，头像 + 作者名 + 轮换状态文案
.channel-thinking {
  display: flex;
  align-items: center;
  gap: 9px;
  padding: 6px 2px 2px;
  color: var(--text-muted);
  font-size: 12.5px;
}

.channel-thinking-avatars {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}

.channel-thinking-avatars :deep(.teammate-avatar + .teammate-avatar) {
  margin-left: -7px;
  border: 2px solid var(--bg-primary);
}

.channel-thinking-label {
  display: inline-flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
}

.channel-thinking-name {
  max-width: 220px;
  overflow: hidden;
  color: var(--text-secondary);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.channel-thinking-phrase {
  color: var(--text-muted);
  white-space: nowrap;
  animation: channel-thinking-pulse 1.6s ease-in-out infinite;
}

@keyframes channel-thinking-pulse {
  0%,
  100% {
    opacity: 0.55;
  }

  50% {
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .channel-thinking-phrase {
    animation: none;
  }
}

.channel-task-attention-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 7px;
  padding: 2px 6px 6px;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
  list-style: none;

  &::-webkit-details-marker {
    display: none;
  }

  &:focus-visible {
    outline: 2px solid var(--accent-primary);
    outline-offset: 2px;
  }
}

.channel-task-attention-label {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}

.channel-task-chevron {
  flex-shrink: 0;
  transition: transform 0.16s ease;
}

.channel-task-attention[open] .channel-task-chevron {
  transform: rotate(180deg);
}

.channel-composer-wrapper {
  flex-shrink: 0;
  position: relative;
}

// 消息菜单：与任务卡同一组动作，挂在触发消息下方
.channel-message-task-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  margin: 2px 0 6px 42px;
  padding: 4px 8px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--surface-glass);
  width: fit-content;
}

.channel-message-task-label {
  color: var(--text-muted);
  font-size: 11px;
}

.message-task-action {
  padding: 1px 8px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-full);
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  cursor: pointer;

  &:hover:not(:disabled) {
    color: var(--text-primary);
    border-color: var(--border-medium, var(--border-subtle));
  }

  &:disabled {
    opacity: 0.5;
    cursor: default;
  }
}

.message-task-reassign {
  max-width: 140px;
  padding: 1px 5px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-elevated);
  color: var(--text-primary);
  font-size: 11px;
}

.mention-hint {  display: flex;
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
