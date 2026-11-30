<template>
  <div class="message-list-wrap">
    <ConversationMinimap
      :scroll-ref="listRef"
      :messages="props.messages"
    />
    <div class="message-list" ref="listRef" :class="{ 'has-messages': props.messages.length > 0 || props.loading || !!props.heldMessage }">
      <div class="messages-container" :class="{ im: props.presentation === 'im' }">
        <div v-if="props.messages.length === 0 && !props.loading && !props.heldMessage" class="empty-state">
          <MessageSquare :size="48" />
          <p>{{ t('chat.startConversation') }}</p>
          <span>{{ t('chat.startConversationDesc') }}</span>
        </div>

        <template v-for="item in displayItems" :key="item.key">
          <!-- 用户消息：始终用 MessageItem（bubble 渲染） -->
          <div v-if="item.type === 'user-group'" :data-minimap-id="item.group!.messages[0].id" class="minimap-anchor">
            <MessageItem
              :message="item.group!.messages[0]"
              :session-id="props.sessionId"
              :readonly="props.readonly"
              :presentation="props.presentation"
              :can-rewind="!props.readonly && mode !== 'design' && item.group!.messages[0].id !== props.messages[props.messages.length - 1]?.id"
              @tool-submit="(mId, tId, ans) => emit('toolSubmit', mId, tId, ans)"
              @tool-skip="(mId, tId) => emit('toolSkip', mId, tId)"
              @rewind="(msg) => emit('rewind', msg)"
              @edit-resend="(msg, newContent) => emit('editResend', msg.id, newContent)"
            />
          </div>
          <!-- 助手消息：统一用 AgentTimeline（design 模式也复用，仅通过 mode prop 剥离设计专用标签） -->
          <div v-else-if="item.type === 'assistant-group'" :data-minimap-id="item.group!.messages[0]?.id" class="minimap-anchor">
            <AgentTimeline
              :messages="item.group!.messages"
              :dialogs="dialogsForGroup(item.group!)"
              :session-id="props.sessionId"
              :readonly="props.readonly"
              :loading="props.loading && item.group!.id === messageGroups[messageGroups.length - 1]?.id"
              :turn-start-time="turnStartTime"
              :mode="mode === 'design' ? 'design' : undefined"
              :presentation="props.presentation"
              @tool-submit="(tId, ans) => emit('toolSubmit', item.group!.id, tId, ans)"
              @tool-skip="(tId) => emit('toolSkip', item.group!.id, tId)"
            />
            <!-- design 模式：在 AgentTimeline 之后追加设计专用 block（od-card / question-form / next-steps） -->
            <DesignBlocks
              v-if="mode === 'design'"
              :messages="item.group!.messages"
              @open-artifact="(path: string) => emit('openArtifact', path)"
              @submit-form="(answers: Record<string, unknown>) => emit('submitForm', answers)"
              @select-next="(prompt: string) => emit('selectNext', prompt)"
            />
            <!-- 生成式 UI 卡片：属于本组消息，渲染在时间线之后。只读面板保留卡片但禁用提交。 -->
            <div :inert="props.readonly ? true : undefined">
              <GenuiCardGroup :messages="item.group!.messages" />
            </div>
            <!-- IM 宿主按消息挂载工单等内容；后续助手回复不能把附件拖到整组末尾。 -->
            <slot v-if="splitAssistantMessages" name="assistant-message" :message="item.group!.messages[0]" />
            <!-- 原有分组插槽保持兼容；普通聊天仍合并连续助手消息。 -->
            <slot name="assistant-group" :group="item.group!" />
          </div>
          <CurrentTurnChangeCard
            v-else-if="mode !== 'design' && item.type === 'turn-card' && presentation !== 'im'"
            :card-data="item.card!"
            class="turn-change-card-wrapper"
          />
          <!-- 本轮产物清单：三种模式都可能产出可打开的交付物 -->
          <ArtifactSummaryCard
            v-else-if="item.type === 'artifact-card' && presentation !== 'im'"
            :artifacts="item.artifacts!"
          />
        </template>

        <!-- 没有任何 assistant 分组时（会话刚起就弹确认框），对话框没有时间线可挂 -->
        <div v-if="ungroupedDialogs.length" class="session-dialog-list">
          <ExtensionDialogCard
            v-for="dialog in ungroupedDialogs"
            :key="dialog.dialogId"
            :dialog="dialog"
            :inert="props.readonly ? true : undefined"
          />
        </div>

        <!-- 办公助手首消息路由：扣住的消息与候选卡锚在这条消息下面，不追加到末尾 -->
        <div
          v-if="props.heldMessage"
          :data-minimap-id="props.heldMessage.id"
          class="held-work-message minimap-anchor"
          data-test="held-work-message"
        >
          <MessageItem
            :message="props.heldMessage"
            :session-id="props.sessionId"
            :readonly="true"
            :can-rewind="false"
            :presentation="props.presentation"
          />
          <WorkRoutingCard
            v-if="props.workRoutingCard"
            :state="props.workRoutingCard"
            @pick="emit('routingPick', $event)"
            @general="emit('routingGeneral')"
            @gallery="emit('routingGallery')"
            @cancel="emit('routingCancel')"
            @retry="emit('routingRetry')"
          />
        </div>

        <slot name="append" />

        <div v-if="props.loading && !hasVisibleAssistantContent" class="loading-wrapper">
          <LoadingState
            :labels="engineStarting ? undefined : activityLabels"
            :label="engineStarting ? startingLabel : undefined"
            :start-time="turnStartTime"
            :note="mcpFailedText"
          />
        </div>
    </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, watch, nextTick, onMounted, computed, onUnmounted, useSlots } from 'vue'
import type { Message } from '@/types'
import type { TurnChangeCardData } from '@/types'
import type { WorkRoutingCardState } from '@/types/workRouting'
import MessageItem from './MessageItem.vue'
import AgentTimeline from './AgentTimeline.vue'
import DesignBlocks from './DesignBlocks.vue'
import GenuiCardGroup from '@/components/genui/GenuiCardGroup.vue'
import CurrentTurnChangeCard from './CurrentTurnChangeCard.vue'
import ArtifactSummaryCard from './ArtifactSummaryCard.vue'
import WorkRoutingCard from '@/components/work/WorkRoutingCard.vue'
import ConversationMinimap from './ConversationMinimap.vue'
import LoadingState from './LoadingState.vue'
import ExtensionDialogCard from './tools/ExtensionDialogCard.vue'
import { extensionDialogService, type ExtensionDialog } from '@/services/extensionDialogService'
import { MessageSquare } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import { useChatSessionStore } from '@/stores/chatSession'
import { useTurnStore } from '@/stores/turn'
import { registerSelectionHost } from '@/composables/useSelectionActions'
import { useActivityLabels } from '@/composables/useTurnActivity'
import {
  assignTurnCardsToGroups,
  getCompletedTurnTargets,
  type RewindTurnTarget,
  type TurnGroupAnchor,
} from '@/utils/turnCheckpointUtils'

const { t } = useI18n()
const sessionStore = useChatSessionStore()
const turnStore = useTurnStore()
const storeTurnChangeCards = computed(() => sessionStore.turnChangeCards)

const emit = defineEmits<{
  toolSubmit: [messageId: string, toolId: string, updatedInput: Record<string, unknown>]
  toolSkip: [messageId: string, toolId: string]
  rewind: [message: Message]
  editResend: [messageId: string, newContent: string]
  // design 模式专用事件
  openArtifact: [path: string]
  submitForm: [answers: Record<string, unknown>]
  selectNext: [prompt: string]
  // Work 首消息路由卡片
  routingPick: [name: string]
  routingGeneral: []
  routingGallery: []
  routingCancel: []
  routingRetry: []
}>()

const props = defineProps<{
  messages: Message[]
  loading: boolean
  /**
   * 这批消息实际属于哪个会话。分屏 pane、design pane、mini chat 都可能渲染非当前
   * 会话；扩展对话框必须按这个 id 取，不能用 sessionStore.currentSessionId (#54)。
   */
  sessionId?: string
  /**
   * 渲染模式：
   * - `design`：assistant 消息用 MessageItem(mode=design) 渲染 buildBlocks，跳过 turn-card；
   *   产物汇总卡片仍显示
   * - 不传：走原 MessageItem + AgentTimeline 渲染
   */
  mode?: 'design'
  /**
   * 只读镜像（流水线观察面板）：隐藏回退/编辑/授权等交互，也不触发
   * turn checkpoints 之类的当前会话副作用 —— 它渲染的往往不是 currentSessionId。
   */
  readonly?: boolean
  /**
   * 展示模式（只改展示面，不换渲染器）：
   * - `im`：Super Agent 的 Router 气泡流 —— 不显示推理折叠、工具卡片、
   *   token/模型统计与本轮改动汇总；Router 与宿主之间的建单协议块也剥掉。
   *   正文仍走同一套 Markdown 渲染，避免两种视图的排版漂移。
   * - 不传：主聊天原样渲染。
   */
  presentation?: 'im'
  /**
   * 被路由扣住的首消息：只在宿主会话里出现，不落盘、不发送。
   * 渲染在时间线里（首条消息位置），候选卡紧随其后。
   */
  heldMessage?: Message | null
  /** 扣住期间的路由状态（等待匹配 / 候选卡）。 */
  workRoutingCard?: WorkRoutingCardState | null
}>()

interface MessageGroup {
  id: string
  type: 'user' | 'assistant'
  messages: Message[]
}

interface DisplayItem {
  type: 'user-group' | 'assistant-group' | 'turn-card' | 'artifact-card'
  key: string
  group?: MessageGroup
  card?: TurnChangeCardData
  artifacts?: import('@/types').ArtifactSummaryEntry[]
}

// 只有 IM 宿主使用消息级插槽时才拆分；单条消息内的流式事件仍由 AgentTimeline 合并。
const slots = useSlots()
const splitAssistantMessages = computed(() => props.presentation === 'im' && !!slots['assistant-message'])

// ========== 优化1: 消息分组计算缓存 (类似useMemo) ==========
// 使用输入数组引用 + 数组形态作为缓存键. 关键约束:
//  - chat store 的 updateMessage() 每次流式 text_delta 都会执行
//    `session.messages = [...]` 整体替换数组, 同时把被改的 message 替换为
//    `{ ...old, ...updates }` 这个新对象. 因此每次内容增长 -> msgs 引用变 ->
//    缓存必须失效, 重建后下游拿到的才是最新的 message 引用.
//  - addMessage() 发送用户消息/追加 assistant 占位消息时使用 push(), 数组引用
//    不变但 length/lastId 会变, 所以不能只按引用缓存, 否则用户 bubble 会延迟显示.
//  - 更旧的实现只用 `length-firstId-lastId` 作为 key, 流式期间这三个值都不变,
//    缓存永久命中, 把第一次构建时持有的"僵尸 message 引用"一直传给
//    AgentTimeline, 导致 LLM 答复无法实时渲染, 必须切走会话再切回 (组件
//    remount, 缓存重置) 才能看到完整内容.
//  - 对于不替换数组、只改对象内部属性的更新 (例如 msg.timelineEvents = [...])
//    msgs 引用相同, 缓存命中是正确的: 下游 AgentTimeline 拿到的是同一批
//    message 引用, 它内部的内容感知缓存会再做一次细粒度失效.
let _cachedMessageGroups: MessageGroup[] | null = null
let _cachedMessagesRef: Message[] | null = null
let _cachedMessagesLength = -1
let _cachedFirstMessageId = ''
let _cachedLastMessageId = ''
let _cachedSplitAssistantMessages = false

function buildMessageGroups(msgs: Message[]): MessageGroup[] {
  const firstMessageId = msgs[0]?.id || ''
  const lastMessageId = msgs[msgs.length - 1]?.id || ''

  if (
    _cachedMessageGroups &&
    _cachedMessagesRef === msgs &&
    _cachedMessagesLength === msgs.length &&
    _cachedFirstMessageId === firstMessageId &&
    _cachedLastMessageId === lastMessageId &&
    _cachedSplitAssistantMessages === splitAssistantMessages.value
  ) {
    return _cachedMessageGroups
  }

  const groups: MessageGroup[] = []
  let currentGroup: MessageGroup | null = null
  const usedKeys = new Set<string>()

  for (const msg of msgs) {
    const groupType = msg.role === 'user' ? 'user' : 'assistant'

    if (!currentGroup || currentGroup.type !== groupType || (groupType === 'assistant' && splitAssistantMessages.value)) {
      // Ensure unique key: prefer msg.id, but append suffix if duplicated
      let key = msg.id
      let suffix = 1
      while (usedKeys.has(key)) {
        key = `${msg.id}-${suffix++}`
      }
      usedKeys.add(key)

      currentGroup = {
        id: key,
        type: groupType,
        messages: [msg]
      }
      groups.push(currentGroup)
    } else {
      currentGroup.messages.push(msg)
    }
  }

  _cachedMessageGroups = groups
  _cachedMessagesRef = msgs
  _cachedMessagesLength = msgs.length
  _cachedFirstMessageId = firstMessageId
  _cachedLastMessageId = lastMessageId
  _cachedSplitAssistantMessages = splitAssistantMessages.value
  return groups
}

const messageGroups = computed<MessageGroup[]>(() => {
  return buildMessageGroups(props.messages)
})

// 扩展对话框按会话存放，再按 assistant 分组分配：锚在本组的留在本组；没有锚或锚到
// 已被替换掉的旧消息的，只在最后一组出现一次，避免每个 AgentTimeline 各挂一份 (#54)。
const sessionDialogs = computed<ExtensionDialog[]>(() =>
  props.sessionId ? extensionDialogService.list(props.sessionId) : [],
)

const renderedMessageIds = computed(() => new Set(props.messages.map(m => m.id)))

const lastAssistantGroupId = computed(() => {
  for (let i = messageGroups.value.length - 1; i >= 0; i -= 1) {
    if (messageGroups.value[i].type === 'assistant') return messageGroups.value[i].id
  }
  return ''
})

function dialogsForGroup(group: MessageGroup): ExtensionDialog[] {
  const groupMessageIds = new Set(group.messages.map(m => m.id))
  const includeUnowned = group.id === lastAssistantGroupId.value
  return sessionDialogs.value.filter(dialog => {
    if (dialog.anchorMessageId) {
      if (groupMessageIds.has(dialog.anchorMessageId)) return true
      return includeUnowned && !renderedMessageIds.value.has(dialog.anchorMessageId)
    }
    return includeUnowned
  })
}

const ungroupedDialogs = computed<ExtensionDialog[]>(() => {
  if (lastAssistantGroupId.value) return []
  return sessionDialogs.value.filter(dialog =>
    !dialog.anchorMessageId || !renderedMessageIds.value.has(dialog.anchorMessageId))
})

// loading=true 时判断是否已有 assistant 内容可渲染。
// 当 LLM 首个 token 到达后，assistant 消息会获得 content / reasoning / toolCalls，
// AgentTimeline 即可接管展示（含其末尾的常驻活动指示行），本组件的占位行不再需要。
// 此外，当 engine 内部重试时（429/529），assistant 消息的 metadata.retryState
// 会被写入，此时也应由 AgentTimeline 接管展示重试提示。
const hasVisibleAssistantContent = computed(() => {
  if (!props.loading) return false
  // 检查最后一个 assistant group 是否已有可见内容
  for (let i = messageGroups.value.length - 1; i >= 0; i--) {
    const group = messageGroups.value[i]
    if (group.type === 'assistant') {
      return group.messages.some(
        m => (m.content?.trim() ?? '') !== '' ||
          (m.reasoning?.content?.trim() ?? '') !== '' ||
          (m.toolCalls?.length ?? 0) > 0 ||
          !!m.metadata?.retryState,
      )
    }
    // 遇到 user group 说明前面没有 assistant group
    break
  }
  return false
})

// 当前 turn 的发起时间：最后一条用户消息的 timestamp。
// 活动指示行（占位行与 AgentTimeline 末尾那行）以此为计时起点 —— 组件因页面切换
// 被卸载重建后，计时与文案轮询仍从消息发送时刻起算，不会归零重计。
const turnStartTime = computed(() => {
  const msgs = props.messages
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i].role === 'user') return msgs[i].timestamp || Date.now()
  }
  return msgs[msgs.length - 1]?.timestamp || Date.now()
})

// 引擎冷启动阶段：发送后尚未收到 system/init 时，等待状态固定显示「正在启动引擎」，
// 不轮询 —— 此刻连引擎都还没起来，报"思考中"是假的。
const engineStarting = computed(() => turnStore.isEngineStarting(props.sessionId))
// 最近一次 system/init 中连接失败的 MCP server 名单
const mcpFailedNames = computed(() => turnStore.getMcpFailures(props.sessionId))

const activityLabels = useActivityLabels()
const startingLabel = computed(() => t('chat.turnActivity.starting'))
const mcpFailedText = computed(() =>
  mcpFailedNames.value.length
    ? t('chat.turnActivity.mcpFailed', { names: mcpFailedNames.value.join(', ') })
    : undefined,
)

// 若某助手分组的回合产生了产物，返回对应的产物卡片项，否则 null。
// 卡片是否出现只取决于本轮有没有收集到文件 —— 三种模式都可能有交付物
// （例如 agent 用 python 脚本在工作区里写出的 xlsx）。
function artifactCardItem(group: MessageGroup): DisplayItem | null {
  const withArtifacts = group.messages.find(
    m => m.metadata?.artifacts && m.metadata.artifacts.length > 0
  )
  if (!withArtifacts) return null
  return {
    type: 'artifact-card',
    key: `artifact-card-${group.id}`,
    artifacts: withArtifacts.metadata!.artifacts,
  }
}

function buildDisplayItems(
  groups: MessageGroup[],
  cards: TurnChangeCardData[]
): DisplayItem[] {
  const userGroupAnchors: TurnGroupAnchor[] = []
  for (const g of groups) {
    if (g.type !== 'user') continue
    userGroupAnchors.push({
      groupIndex: userGroupAnchors.length,
      messageId: g.messages[0]?.id ?? '',
      timestamp: g.messages[0]?.timestamp ?? 0,
    })
  }
  const cardsByGroup = assignTurnCardsToGroups(userGroupAnchors, cards)

  const items: DisplayItem[] = []
  let userMsgIndex = -1

  for (let i = 0; i < groups.length; i++) {
    const group = groups[i]

    if (group.type === 'user') {
      userMsgIndex++
      items.push({ type: 'user-group', key: group.id, group })

      if (i + 1 < groups.length && groups[i + 1].type === 'assistant') {
        i++
        const assistantGroup = groups[i]
        items.push({ type: 'assistant-group', key: assistantGroup.id, group: assistantGroup })
        const acUser = artifactCardItem(assistantGroup)
        if (acUser) items.push(acUser)
      }

      const card = cardsByGroup.get(userMsgIndex)
      if (card) {
        items.push({
          type: 'turn-card',
          key: `turn-card-${card.targetUserMessageId}`,
          card,
        })
      }
    } else {
      items.push({ type: 'assistant-group', key: group.id, group })
      const acElse = artifactCardItem(group)
      if (acElse) items.push(acElse)
    }
  }

  return items
}

const displayItems = ref<DisplayItem[]>([])

watch(
  [messageGroups, () => storeTurnChangeCards.value],
  ([groups, cards]) => {
    displayItems.value = buildDisplayItems(groups, cards)
  },
  { immediate: true }
)

// ========== 优化2: 滚动位置记忆与恢复 ==========
const MAX_SCROLL_SNAPSHOTS = 10
const sessionScrollSnapshots = new Map<string, { scrollTop: number; wasAtBottom: boolean }>()

function rememberSessionScroll(sessionId: string, element: HTMLElement) {
  // LRU策略：超过10个时删除最旧的
  if (sessionScrollSnapshots.size >= MAX_SCROLL_SNAPSHOTS && !sessionScrollSnapshots.has(sessionId)) {
    const oldestSessionId = sessionScrollSnapshots.keys().next().value
    if (oldestSessionId) sessionScrollSnapshots.delete(oldestSessionId)
  }

  sessionScrollSnapshots.set(sessionId, {
    scrollTop: element.scrollTop,
    wasAtBottom: isNearScrollBottom(element),
  })
}

function restoreSessionScroll(sessionId: string, element: HTMLElement) {
  const snapshot = sessionScrollSnapshots.get(sessionId)

  if (snapshot && !snapshot.wasAtBottom) {
    // 恢复之前的滚动位置（用户在阅读历史）
    element.scrollTop = snapshot.scrollTop
  } else {
    // 新会话或之前在底部 → 自动滚到底部
    element.scrollTop = element.scrollHeight
  }
}

// ========== 优化3: 智能自动滚动控制 ==========
const listRef = ref<HTMLElement | null>(null)
let unregisterSelectionHost: (() => void) | undefined
const shouldAutoScrollRef = ref(true)
const isProgrammaticScrollingRef = ref(false)
const lastSessionIdRef = ref<string | null>(null)
let _scrollRafScheduled = false
// 平滑回底期间挂起普通 scroll 判定，结束后再按实际位置恢复自动跟随
let scrollSettleCleanup: (() => void) | null = null

const SCROLL_BOTTOM_THRESHOLD = 80 // 像素阈值，判断是否在底部附近

function isNearScrollBottom(element: HTMLElement): boolean {
  return element.scrollHeight - element.scrollTop - element.clientHeight < SCROLL_BOTTOM_THRESHOLD
}

function scrollToBottom(behavior: 'auto' | 'smooth' = 'auto') {
  if (scrollSettleCleanup) return
  // 节流：流式期间 streamScrollSignal 每个 delta 都会触发 scrollToBottom，
  // 使用 rAF 合并同一帧内的多次调用，避免每个 delta 触发 3 次滚动（nextTick + rAF + setTimeout）。
  if (_scrollRafScheduled) return
  _scrollRafScheduled = true
  requestAnimationFrame(() => {
    _scrollRafScheduled = false
    if (!listRef.value || !shouldAutoScrollRef.value) return
    isProgrammaticScrollingRef.value = true
    listRef.value.scrollTo({
      top: listRef.value.scrollHeight,
      behavior,
    })
    // 在下一帧清除标志，避免 scroll 事件误判
    requestAnimationFrame(() => {
      isProgrammaticScrollingRef.value = false
    })
  })
}

// 用户滚动事件处理
function handleScroll() {
  if (isProgrammaticScrollingRef.value || !listRef.value) return

  const isAtBottom = isNearScrollBottom(listRef.value)
  shouldAutoScrollRef.value = isAtBottom

  // 记录当前滚动位置
  const sessionId = sessionStore.currentSessionId
  if (sessionId) {
    rememberSessionScroll(sessionId, listRef.value)
  }
}

/**
 * 回到最新消息：平滑滚到底部，并在滚动期间保持自动跟随。
 * 平滑滚动的中间帧离底很远，若按 handleScroll 判定会把 autoScroll 关掉，
 * 所以用 scrollend（+ 超时兜底）圈出程序滚动窗口，结束后再按实际位置恢复。
 */
function scrollToLatest() {
  const el = listRef.value
  if (!el) return

  scrollSettleCleanup?.()
  shouldAutoScrollRef.value = true
  isProgrammaticScrollingRef.value = true
  el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })

  let timer: ReturnType<typeof setTimeout> | null = null
  const finish = () => {
    el.removeEventListener('scrollend', finish)
    if (timer) clearTimeout(timer)
    timer = null
    scrollSettleCleanup = null
    isProgrammaticScrollingRef.value = false
    shouldAutoScrollRef.value = isNearScrollBottom(el)
    const sessionId = sessionStore.currentSessionId
    if (sessionId) rememberSessionScroll(sessionId, el)
  }
  el.addEventListener('scrollend', finish, { once: true })
  timer = setTimeout(finish, 800)
  scrollSettleCleanup = () => {
    el.removeEventListener('scrollend', finish)
    if (timer) clearTimeout(timer)
    timer = null
    scrollSettleCleanup = null
  }
}

/** 视口是否停在最新消息处（false 时由宿主显示「回到最新」按钮）。 */
const isAtLatest = computed(() => shouldAutoScrollRef.value)

defineExpose({ isAtLatest, scrollToLatest })

const streamScrollSignal = computed(() => {
  const lastMessage = props.messages[props.messages.length - 1]
  if (!lastMessage) return 'empty'

  const timelineSignal = (lastMessage.timelineEvents || [])
    .map(event => `${event.id}:${event.status}:${(event.content || '').length}`)
    .join('|')

  return [
    props.messages.length,
    lastMessage.id,
    lastMessage.role,
    (lastMessage.content || '').length,
    (lastMessage.reasoning?.content || '').length,
    lastMessage.reasoning?.endTime ? 1 : 0,
    lastMessage.metadata ? 1 : 0,
    props.loading ? 1 : 0,
    timelineSignal,
  ].join(':')
})

// 监听消息数量、loading 和流式内容变化，智能决定是否自动滚动
watch(streamScrollSignal, () => {
  if (!listRef.value) return

  // 只有在底部时才自动滚动（用户正在看最新消息）
  if (shouldAutoScrollRef.value) {
    scrollToBottom('auto')
  }
}, { flush: 'post' })

// 末尾出现新的 user 消息 = 用户主动发起（或重发）了一轮对话。
// 上一轮结束时工具组折叠、turn/产物卡片延迟渲染都会让视口离底超过阈值，
// shouldAutoScrollRef 可能已被关掉；但发消息意味着要看最新内容，此时强制
// 恢复自动滚动并回底。流式期间向上滚动回溯历史不受影响 —— 那不会在末尾
// 追加新的 user 消息，打断机制仍然生效。会话切换不触发，避免覆盖滚动位置恢复。
const lastUserMessageId = computed(() => {
  const last = props.messages[props.messages.length - 1]
  return last && last.role === 'user' ? last.id : null
})

watch(
  [lastUserMessageId, () => props.sessionId ?? sessionStore.currentSessionId],
  ([userId, sessionId], [prevUserId, prevSessionId]) => {
    if (!userId || userId === prevUserId || sessionId !== prevSessionId) return
    shouldAutoScrollRef.value = true
    scrollToBottom()
  },
)

// 会话切换时恢复滚动位置
watch(() => sessionStore.currentSessionId, (newSessionId, oldSessionId) => {
  if (!listRef.value || !newSessionId) return

  // 记住旧会话的滚动位置
  if (oldSessionId) {
    rememberSessionScroll(oldSessionId, listRef.value)
  }

  // 恢复新会话的滚动位置（在下一个tick执行，确保DOM已更新）
  nextTick(() => {
    if (listRef.value && newSessionId) {
      restoreSessionScroll(newSessionId, listRef.value)
    }
  })

  lastSessionIdRef.value = newSessionId
}, { flush: 'post' })

// ========== 优化4: completedTurnTargets计算缓存 ==========
let _cachedTurnTargets: RewindTurnTarget[] | null = null
let _cachedTurnTargetsKey = ''

function getTurnTargetsCacheKey(msgs: Message[]): string {
  if (msgs.length === 0) return 'empty'

  const lastMessage = msgs[msgs.length - 1]
  const toolSignal = (lastMessage.toolCalls || [])
    .map(tool => `${tool.id}:${tool.status}:${tool.output?.length || 0}`)
    .join('|')
  const timelineSignal = (lastMessage.timelineEvents || [])
    .map(event => `${event.id}:${event.status}:${event.content?.length || 0}`)
    .join('|')

  return [
    msgs.length,
    lastMessage.id,
    lastMessage.role,
    lastMessage.content?.length || 0,
    lastMessage.reasoning?.content?.length || 0,
    lastMessage.reasoning?.endTime ? 1 : 0,
    toolSignal,
    timelineSignal,
    lastMessage.metadata ? 1 : 0,
  ].join(':')
}

function getCachedCompletedTurnTargets(msgs: Message[]): RewindTurnTarget[] {
  const key = getTurnTargetsCacheKey(msgs)

  if (_cachedTurnTargets && _cachedTurnTargetsKey === key) {
    return _cachedTurnTargets
  }

  _cachedTurnTargets = getCompletedTurnTargets(msgs)
  _cachedTurnTargetsKey = key
  return _cachedTurnTargets
}

const completedTurnTargets = computed(() => getCachedCompletedTurnTargets(props.messages))
const hasCompletedTurns = computed(() => completedTurnTargets.value.length > 0)

// 优化：使用防抖处理turnCheckpoints加载
let _turnCheckpointsTimeout: ReturnType<typeof setTimeout> | null = null

function debouncedLoadTurnCheckpoints(sessionId: string) {
  if (props.readonly) return
  if (_turnCheckpointsTimeout) {
    clearTimeout(_turnCheckpointsTimeout)
  }

  _turnCheckpointsTimeout = setTimeout(async () => {
    if (sessionId && !turnStore.isLoading && hasCompletedTurns.value) {
      await sessionStore.loadTurnCheckpoints(sessionId)
    }
  }, 100)
}

watch(() => sessionStore.currentSessionId, (sessionId) => {
  if (sessionId && !turnStore.isLoading && hasCompletedTurns.value) {
    debouncedLoadTurnCheckpoints(sessionId)
  }
})

watch(() => props.messages.length, () => {
  const sessionId = sessionStore.currentSessionId
  const isIdle = !turnStore.isLoading && !props.loading

  if (sessionId && isIdle && hasCompletedTurns.value) {
    debouncedLoadTurnCheckpoints(sessionId)
  }
})

onMounted(async () => {
  // 添加滚动监听
  if (listRef.value) {
    listRef.value.addEventListener('scroll', handleScroll, { passive: true })
  }

  // 选中文字浮动操作条(聊天场景)
  if (listRef.value) {
    unregisterSelectionHost = registerSelectionHost(listRef.value, { context: 'chat' })
  }

  if (props.messages.length > 0) {
    scrollToBottom()
  }

  const sessionId = sessionStore.currentSessionId
  if (!props.readonly && sessionId && !props.loading && hasCompletedTurns.value) {
    await sessionStore.loadTurnCheckpoints(sessionId)
  }

  lastSessionIdRef.value = sessionId
})

onUnmounted(() => {
  scrollSettleCleanup?.()

  if (listRef.value) {
    listRef.value.removeEventListener('scroll', handleScroll)
  }

  unregisterSelectionHost?.()

  if (_turnCheckpointsTimeout) {
    clearTimeout(_turnCheckpointsTimeout)
  }
})
</script>

<style lang="scss" scoped>
.message-list-wrap {
  position: relative;
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.message-list {
  flex: 1;
  min-height: 0;
  max-height: 100%;
  overflow-y: auto;
  @include scrollbar;
  display: flex;
  flex-direction: column;
}

.messages-container {
  flex: 0 0 auto;
  min-height: 100%;
  padding: 16px 20px;
  max-width: 900px;
  margin: 0 auto;
  width: 100%;
  display: flex;
  flex-direction: column;

  > * {
    flex-shrink: 0;
  }
}

/*
 * IM 气泡流（设计 §10.2）：更窄的单列，条目之间靠间距而不是分隔线拉开。
 * 只影响 presentation='im' 的宿主（Super Agent Router），主聊天排版不变。
 */
.messages-container.im {
  max-width: 720px;
  gap: 10px;
  padding: 18px 20px 12px;
}

.session-dialog-list {
  display: flex;
  flex-direction: column;
}

.empty-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  gap: 12px;
  flex: 1;
  min-height: 0;

  p {
    font-size: var(--text-lg-plus);
    font-weight: 500;
    color: var(--text-secondary);
  }

  span {
    font-size: var(--text-md);
    text-align: center;
    max-width: 280px;
  }
}

.loading-wrapper {
  display: flex;
  align-items: center;
  padding: 12px 16px;
}

.turn-change-card-wrapper {
  margin: 12px 16px;
}
</style>
