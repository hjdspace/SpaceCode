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
      </MessageList>
    </div>

    <!-- 输入区域 -->
    <div class="channel-composer-wrapper">
      <details
        v-if="failedChannelTasks.length > 0"
        :key="channelId"
        class="channel-task-attention"
        data-testid="channel-tasks-section"
      >
        <summary class="channel-task-attention-title">
          <span class="channel-task-attention-label">
            <CheckSquare :size="14" aria-hidden="true" />
            <span>{{ t('team.channelTasksNeedsAttention', { count: failedChannelTasks.length }) }}</span>
          </span>
          <ChevronDown :size="14" class="channel-task-chevron" aria-hidden="true" />
        </summary>
        <ChannelTaskCard
          v-for="task in failedChannelTasks"
          :key="task.id"
          :task="task"
          @open-ticket="handleOpenTicket"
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
 * 频道会话视图（PA-19 #148）。
 *
 * 功能：
 * - 复用 MessageList 渲染频道消息（富块与 DM 一致）
 * - 输入框发消息到频道
 * - 未 @ 队友时由协调者回复并分发给其他频道成员
 * - @ 队友时只触发被提及的队友
 * - 频道绑定目录作为默认工作目录；未绑定时回退队友目录
 * - 频道历史注入有预算上限，不无限拼接
 *
 * 参考 OpenBot ConversationView.tsx + ConversationComposer.tsx：
 * - 消息时间线 + 底部输入框两段布局
 * - @ mention 用 hint 条预览被触发的队友
 */
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { Bot, Hash, User, AtSign, CheckSquare, ChevronDown } from 'lucide-vue-next'
import { useChannelStore } from '@/stores/channel'
import { useTeamStore } from '@/stores/team'
import { useTeamDmStore } from '@/stores/teamDm'
import { parseMentions } from '@/utils/channelMention'
import { buildChannelHistoryContext } from '@/utils/channelHistoryBudget'
import { assignmentsForChannelMembers } from '@/lib/channelRouting'
import type { TeammateSummary, ChannelMessageSummary } from '@/shared/channels/team'
import type { Message } from '@/types'
import type { AllAttachments, SendOptions } from '../chat/ChatInput.vue'
import MessageList from '../chat/MessageList.vue'
import ChatInput from '../chat/ChatInput.vue'
import ChannelTaskCard from './ChannelTaskCard.vue'
import TeammateAvatar from './TeammateAvatar.vue'
import { useActivityLabels } from '@/composables/useTurnActivity'

const props = defineProps<{
  channelId: string
}>()

const { t, locale } = useI18n()
const channelStore = useChannelStore()
const teamStore = useTeamStore()
const teamDm = useTeamDmStore()

// ── 频道信息 ────────────────────────────────────────────────────────────

const channelItem = computed(() => channelStore.channelById(props.channelId))

const channelName = computed(() => channelItem.value?.channel.name ?? '')
const channelPurpose = computed(() => channelItem.value?.channel.purpose ?? '')
const boundDirectory = computed(() => channelItem.value?.channel.directories[0] ?? '')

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

// ── @ 提及 ──────────────────────────────────────────────────────────────

/** 当前输入框草稿（追踪 @ mention） */
const draftText = ref('')

/** 被解析出的 @ 队友 ID 列表 */
const mentionedTeammateIds = computed(() =>
  parseMentions(draftText.value, channelTeammates.value),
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
const activeChannelTeammateIds = ref<string[]>([])
const activeChannelTeammates = computed(() => {
  const assigneeIds = new Set(channelTasks.value
    .filter((task) => task.status === 'running')
    .map((task) => task.assigneeId))
  activeChannelTeammateIds.value.forEach((id) => assigneeIds.add(id))
  return [...assigneeIds]
    .map((id) => teamStore.teammateById(id))
    .filter((teammate): teammate is TeammateSummary => !!teammate)
})
const activeChannelTeammateNames = computed(() => activeChannelTeammates.value
  .map(({ name }) => name)
  .join(locale.value === 'zh-CN' ? '、' : ', '))
const failedChannelTasks = computed(() => channelTasks.value.filter((task) => task.status === 'failed'))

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

interface ActiveChannelRun {
  channelId: string
  sourceMessageId?: string
  cancelled: boolean
  activeTeammateIds: Set<string>
}

let activeRun: ActiveChannelRun | null = null

interface CoordinatorAssignment {
  teammateId: string
  title: string
  task: string
}

interface CoordinatorPlan {
  assignments: CoordinatorAssignment[]
  reply: string
}

function parseCoordinatorPlan(response: string, eligibleIds: Set<string>): CoordinatorPlan | null {
  const fenced = response.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]
  const objectText = fenced ?? response.slice(response.indexOf('{'), response.lastIndexOf('}') + 1)
  if (!objectText.trim()) return null

  try {
    const value = JSON.parse(objectText) as Partial<CoordinatorPlan>
    if (!Array.isArray(value.assignments) || typeof value.reply !== 'string') return null
    const assignedIds = new Set<string>()
    const assignments = value.assignments.flatMap((item) => {
      if (
        !item ||
        typeof item.teammateId !== 'string' ||
        !eligibleIds.has(item.teammateId) ||
        assignedIds.has(item.teammateId) ||
        typeof item.task !== 'string' ||
        !item.task.trim()
      ) return []
      assignedIds.add(item.teammateId)
      const title = typeof item.title === 'string' && item.title.trim()
        ? item.title.trim()
        : item.task.trim().split('\n')[0]?.slice(0, 200) ?? ''
      return [{ teammateId: item.teammateId, title, task: item.task.trim() }]
    })
    return { assignments, reply: value.reply.trim() }
  } catch {
    return null
  }
}

function channelCoordinatorPrompt(text: string, history: string, members: TeammateSummary[]): string {
  return [
    'You coordinate requests in a shared channel. Decide which members have expertise that materially helps with this request.',
    'Return only JSON with this shape: {"assignments":[{"teammateId":"...","title":"...","task":"..."}],"reply":"..."}.',
    'Assign only members whose expertise is relevant. Do not assign everyone by default. If the user explicitly asks every member to answer or asks what everyone can do, assign every other member.',
    'For a greeting, an unclear request, or a request you can answer yourself, leave assignments empty and answer in reply. Do not answer on behalf of assigned members.',
    'Use only teammate IDs from the roster. Keep each task focused on that member’s contribution.',
    `Channel: ${channelName.value}`,
    `Purpose: ${channelPurpose.value || '(none)'}`,
    `Roster: ${JSON.stringify(members.map(({ id, name, title, instructions }) => ({ id, name, title, instructions })))}`,
    `Request: ${text}`,
    history ? `Recent channel messages:\n${history}` : '',
  ].filter(Boolean).join('\n\n')
}

async function dispatchTeammateTask(
  teammate: TeammateSummary,
  taskText: string,
  taskTitle: string,
  sourceMessageId: string,
  history: string,
): Promise<string | null> {
  const run = activeRun
  const task = await channelStore.assignTask(
    run?.channelId ?? props.channelId,
    taskTitle,
    taskText,
    teammate.id,
    'local-user',
    false,
    sourceMessageId,
  )
  if (task) await channelStore.updateTaskStatus(run?.channelId ?? props.channelId, task.id, run?.cancelled ? 'cancelled' : 'running')
  if (run?.cancelled) return null
  try {
    const context = [
      `You are responding to a task assigned to you in the ${channelName.value} channel.`,
      `Task: ${taskText}`,
      history ? `Recent channel messages:\n${history}` : '',
      'Reply with your result for the channel. Do not claim that another teammate has completed work.',
    ].filter(Boolean).join('\n\n')
    const reply = await sendChannelDm(teammate, context, taskText)
    if (task) {
      await channelStore.updateTaskStatus(
        run?.channelId ?? props.channelId,
        task.id,
        run?.cancelled ? 'cancelled' : reply ? 'completed' : 'failed',
      )
    }
    return reply
  } catch (error) {
    if (task) {
      await channelStore.updateTaskStatus(
        run?.channelId ?? props.channelId,
        task.id,
        run?.cancelled ? 'cancelled' : 'failed',
      )
    }
    if (run?.cancelled) return null
    throw error
  }
}

async function sendChannelDm(
  teammate: TeammateSummary,
  content: string,
  userMessageContent: string,
): Promise<string | null> {
  const run = activeRun
  run?.activeTeammateIds.add(teammate.id)
  activeChannelTeammateIds.value = [...(run?.activeTeammateIds ?? [])]
  try {
    return await teamDm.sendDmMessage(teammate, content, userMessageContent, undefined, run?.channelId)
  } finally {
    run?.activeTeammateIds.delete(teammate.id)
    activeChannelTeammateIds.value = [...(run?.activeTeammateIds ?? [])]
  }
}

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
      if (activeRun?.channelId === oldId) void handleStop()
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
 * 2. 未 @ 队友时由协调者分发给其他成员，并收集各自答复
 * 3. @ 队友时只触发被提及的队友
 *
 * 验收标准：
 * - 未 @ 队友时协调者和其他频道成员分别回复
 * - @ 一个队友时只触发该队友，其他成员不动
 */
async function handleSend(content: string, _attachments: AllAttachments, _options?: SendOptions) {
  const text = content.trim()
  if (!text) return

  sending.value = true
  draftText.value = ''
  const run: ActiveChannelRun = {
    channelId: props.channelId,
    cancelled: false,
    activeTeammateIds: new Set(),
  }
  activeRun = run

  try {
    // 1. 消息落库
    const sourceMessage = await channelStore.sendMessage(run.channelId, text)
    if (!sourceMessage) return
    run.sourceMessageId = sourceMessage.id
    if (run.cancelled) return

    // 2. 解析频道成员提及。显式提及按指定队友分配，其余消息交给协调者路由。
    const mentionIds = parseMentions(text, channelTeammates.value)
    const historyCtx = buildChannelHistoryContext(
      messages.value.map(messageToSummary),
    )

    const eligibleMembers = channelTeammates.value

    if (mentionIds.length === 0) {
      const configuredCoordinatorId = channelItem.value?.channel.coordinatorId
      const coordinator = eligibleMembers.find(({ id }) => id === configuredCoordinatorId) ?? eligibleMembers[0]
      if (!coordinator) {
        await channelStore.sendAgentMessage(
          run.channelId,
          t('team.channelCoordinatorUnavailable'),
          'coordinator',
          sourceMessage.id,
        )
        return
      }

      const coordinatorResponse = await sendChannelDm(
        coordinator,
        channelCoordinatorPrompt(text, historyCtx, eligibleMembers),
        text,
      )
      if (run.cancelled) return
      const plan = coordinatorResponse
        ? parseCoordinatorPlan(coordinatorResponse, new Set(eligibleMembers.map(({ id }) => id)))
        : null

      const assignments = assignmentsForChannelMembers(
        eligibleMembers,
        coordinator.id,
        plan?.assignments ?? [],
      ).map((assignment) => ({
        assignment,
        teammate: teamStore.teammateById(assignment.teammateId),
      })).filter((item): item is { assignment: CoordinatorAssignment; teammate: TeammateSummary } => !!item.teammate)
      const coordinatorReply = plan?.reply || (plan ? '' : coordinatorResponse ?? '')
      if (coordinatorReply.trim()) {
        await channelStore.sendAgentMessage(run.channelId, coordinatorReply.trim(), coordinator.id, sourceMessage.id)
      }
      await Promise.allSettled(assignments.map(async ({ assignment, teammate }) => {
        const reply = await dispatchTeammateTask(
          teammate,
          assignment.task,
          assignment.title,
          sourceMessage.id,
          historyCtx,
        )
        if (reply && !run.cancelled) {
          await channelStore.sendAgentMessage(run.channelId, reply, teammate.id, sourceMessage.id)
        }
      }))
      return
    }

    await Promise.allSettled(mentionIds.map(async (teammateId) => {
      const teammate = eligibleMembers.find((member) => member.id === teammateId)
      if (!teammate) return null
      const reply = await dispatchTeammateTask(teammate, text, text.slice(0, 200), sourceMessage.id, historyCtx)
      if (reply && !run.cancelled) {
        await channelStore.sendAgentMessage(run.channelId, reply, teammate.id, sourceMessage.id)
      }
    }))
  } catch (err) {
    if (!run.cancelled) console.error('[ChannelConversationView] send failed:', err)
  } finally {
    if (activeRun === run) activeRun = null
    sending.value = false
  }
}

async function handleStop() {
  const run = activeRun
  if (!run) return
  run.cancelled = true
  await Promise.all([...run.activeTeammateIds].map((teammateId) =>
    teamDm.abortDm(teammateId, run.channelId),
  ))
  if (!run.sourceMessageId) return
  const tasks = channelStore.getTasks(run.channelId).filter((task) =>
    task.sourceMessageId === run.sourceMessageId &&
    ['pending', 'assigned', 'running'].includes(task.status),
  )
  await Promise.all(tasks.map((task) =>
    channelStore.updateTaskStatus(run.channelId, task.id, 'cancelled'),
  ))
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

.channel-author-fallback {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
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

.channel-task-attention {
  flex-shrink: 0;
  margin: 0 16px 8px;
  overflow: hidden;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--bg-primary);
  padding: 8px;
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
