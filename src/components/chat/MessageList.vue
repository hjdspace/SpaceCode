<template>
  <div class="message-list-wrap">
    <ConversationMinimap
      :scroll-ref="listRef"
      :messages="props.messages"
      :virtual-offsets="minimapOffsets"
      :jump-handler="scrollToMessageId"
    />
    <div class="message-list" ref="listRef" :class="{ 'has-messages': props.messages.length > 0 || props.loading || !!props.heldMessage }">
      <div ref="containerRef" class="messages-container" :class="{ im: isIm }">
        <div v-if="props.messages.length === 0 && !props.loading && !props.heldMessage" class="empty-state">
          <MessageSquare :size="48" />
          <p>{{ t('chat.startConversation') }}</p>
          <span>{{ t('chat.startConversationDesc') }}</span>
        </div>

        <!-- 长会话窗口化：历史区用占位块撑起滚动高度，只挂载视口附近的项 -->
        <div
          v-if="topSpacerHeight > 0"
          class="window-spacer"
          :style="{ height: `${topSpacerHeight}px` }"
          aria-hidden="true"
        />

        <div
          v-for="item in renderedItems"
          :key="item.key"
          :data-window-key="item.key"
          ref="itemElRefs"
          class="window-item"
          :class="{ 'is-windowed': windowEnabled }"
        >
          <!-- 用户消息：始终用 MessageItem（bubble 渲染）。
               历史恢复等路径可能产生连续用户消息，必须逐条渲染 —— 只取 messages[0]
               会把后面的真实消息静默吞掉（如模型切换面包屑后紧跟的用户 prompt）。 -->
          <div v-if="item.type === 'user-group'" :data-minimap-id="item.group!.messages[0].id" class="minimap-anchor">
            <MessageItem
              v-for="userMsg in item.group!.messages"
              :key="userMsg.id"
              :message="userMsg"
              :session-id="props.sessionId"
              :readonly="props.readonly"
              :presentation="props.presentation"
              :can-rewind="!props.readonly && mode !== 'design' && userMsg.id !== props.messages[props.messages.length - 1]?.id"
              @tool-submit="(mId, tId, ans) => emit('toolSubmit', mId, tId, ans)"
              @tool-skip="(mId, tId) => emit('toolSkip', mId, tId)"
              @rewind="(msg) => emit('rewind', msg)"
              @edit-resend="(msg, newContent) => emit('editResend', msg.id, newContent)"
            >
              <template #avatar="{ message }">
                <slot name="message-avatar" :message="message" />
              </template>
            </MessageItem>
            <!-- 宿主可在单条消息之后挂消息级操作（如频道任务菜单）。 -->
            <slot
              name="after-message"
              :message="item.group!.messages[item.group!.messages.length - 1]"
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
              :assistant-author-name="props.assistantAuthorName"
              @tool-submit="(tId, ans) => emit('toolSubmit', item.group!.id, tId, ans)"
              @tool-skip="(tId) => emit('toolSkip', item.group!.id, tId)"
            >
              <template #message-avatar="{ message }">
                <slot name="message-avatar" :message="message" />
              </template>
            </AgentTimeline>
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
            v-else-if="mode !== 'design' && item.type === 'turn-card' && !isIm"
            :card-data="item.card!"
            class="turn-change-card-wrapper"
          />
          <!-- 本轮产物清单：三种模式都可能产出可打开的交付物 -->
          <ArtifactSummaryCard
            v-else-if="item.type === 'artifact-card' && presentation !== 'im'"
            :artifacts="item.artifacts!"
          />
        </div>

        <div
          v-if="bottomSpacerHeight > 0"
          class="window-spacer"
          :style="{ height: `${bottomSpacerHeight}px` }"
          aria-hidden="true"
        />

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
          <span v-if="isIm && $slots['activity-avatar']" class="loading-avatar">
            <slot name="activity-avatar" />
          </span>
          <LoadingState
            :labels="engineStarting ? undefined : activityLabels"
            :label="engineStarting ? startingLabel : undefined"
            :start-time="turnStartTime"
            :note="mcpFailedText"
            :slow-after-ms="engineStarting ? ENGINE_SLOW_START_MS : undefined"
            :slow-note="engineStarting ? slowStartNote : undefined"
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
import {
  buildOffsets,
  computeWindowRange,
  findItemIndexAtOffset,
} from '@/utils/messageWindow'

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
   * - `im-rich`：队友 DM 的气泡流 —— 保留工具与权限卡（DM 是执行面），
   *   只把正文换成 IM 气泡外观。
   * - 不传：主聊天原样渲染。
   */
  presentation?: 'im' | 'im-rich'
  /**
   * IM 模式下单助手宿主的作者名（Router / 队友 DM）。
   * 多作者（频道）仍逐条读 message.metadata.authorName。
   */
  assistantAuthorName?: string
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
const isIm = computed(() => props.presentation === 'im' || props.presentation === 'im-rich')
const splitAssistantMessages = computed(() =>
  isIm.value && (!!slots['assistant-message'] || !!slots['message-avatar']),
)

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
          !!m.metadata?.retryState ||
          // 压缩标记本身就是要展示的状态（且自带转圈动效），占位行到此让位
          (m.timelineEvents?.some(e => e.type === 'compaction') ?? false),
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
// 正常冷启动 2-3 秒；超过这个时长仍在启动，多半是机器被其它会话的重命令拖住了，
// 补一句说明，免得用户以为卡死或以为消息丢了。
const ENGINE_SLOW_START_MS = 8000
const slowStartNote = computed(() => t('chat.turnActivity.slowStart'))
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

// ========== 优化2: 长会话窗口化渲染 ==========
// 只窗口化历史区：最后一条用户消息之后（当前回合 / 流式输出）始终全量渲染，
// 流式贴底跟随与工具卡片交互不受影响。高度采用「按内容估算 + ResizeObserver
// 实测校正」，实测变化时用视口顶部项做锚点补偿 scrollTop，避免历史区跳动。
// 无 ResizeObserver 的环境（jsdom / SSR）或短会话自动退化为全量渲染。
const VIRTUALIZE_MIN_ITEMS = 50
const WINDOW_OVERSCAN_PX = 800
const FALLBACK_VIEWPORT_HEIGHT = 720

const canMeasureLayout = typeof ResizeObserver !== 'undefined'
const viewportHeight = ref(0)
// 初始视为在底部：长会话首帧直接渲染尾部，避免先渲染顶部再跳到底
const scrollTopPos = ref(Number.MAX_SAFE_INTEGER)
const pinnedIndex = ref<number | null>(null)
const measuredItemHeights = new Map<string, number>()
const measurementTick = ref(0)
const itemElRefs = ref<HTMLElement[]>([])
const itemElements = new Map<string, HTMLElement>()
let itemResizeObserver: ResizeObserver | null = null
let viewportResizeObserver: ResizeObserver | null = null
let measureRaf = 0
let scrollTrackRaf = 0
const pendingMeasureKeys = new Set<string>()

const windowEnabled = computed(
  () => canMeasureLayout && displayItems.value.length > VIRTUALIZE_MIN_ITEMS,
)

function estimateItemHeight(item: DisplayItem): number {
  if (item.type === 'user-group') {
    const content = item.group?.messages[0]?.content ?? ''
    return 72 + Math.min(240, Math.ceil(content.length / 48) * 22)
  }
  if (item.type === 'assistant-group') {
    let height = 96
    for (const message of item.group?.messages ?? []) {
      height += Math.ceil((message.content?.length ?? 0) / 48) * 22
      height += (message.reasoning?.content?.length ?? 0) > 0 ? 40 : 0
      height += (message.toolCalls?.length ?? 0) * 64
      height += (message.timelineEvents?.length ?? 0) * 48
    }
    return Math.min(height, 4000)
  }
  return item.type === 'artifact-card' ? 180 : 140
}

const itemOffsets = computed(() => {
  void measurementTick.value
  return buildOffsets(
    displayItems.value.map(item => measuredItemHeights.get(item.key) ?? estimateItemHeight(item)),
  )
})

// 尾部起点：最后一条用户消息（含本轮 turn/产物卡片）；没有用户消息时兜底最后 8 项
const tailStartIndex = computed(() => {
  const items = displayItems.value
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i].type === 'user-group') return i
  }
  return Math.max(0, items.length - 8)
})

const windowRange = computed(() => {
  if (!windowEnabled.value) {
    return { start: 0, end: displayItems.value.length, topPadding: 0, bottomPadding: 0 }
  }
  return computeWindowRange({
    offsets: itemOffsets.value,
    tailStart: tailStartIndex.value,
    scrollTop: scrollTopPos.value,
    viewportHeight: viewportHeight.value || FALLBACK_VIEWPORT_HEIGHT,
    overscan: WINDOW_OVERSCAN_PX,
    pinnedIndex: pinnedIndex.value,
  })
})

const renderedItems = computed(() => {
  const items = displayItems.value
  if (!windowEnabled.value) return items
  const { start, end } = windowRange.value
  const tailStart = tailStartIndex.value
  // end 恒 <= tailStart，窗口与常驻尾部不会重叠
  const visible = items.slice(start, end)
  visible.push(...items.slice(tailStart))
  return visible
})

const topSpacerHeight = computed(() => (windowEnabled.value ? windowRange.value.topPadding : 0))
const bottomSpacerHeight = computed(() => (windowEnabled.value ? windowRange.value.bottomPadding : 0))

const minimapOffsets = computed<Map<string, number> | undefined>(() => {
  if (!windowEnabled.value) return undefined
  const offsets = itemOffsets.value
  const map = new Map<string, number>()
  displayItems.value.forEach((item, index) => {
    const id = item.group?.messages[0]?.id
    if (id) map.set(id, offsets[index] ?? 0)
  })
  return map
})

function handleItemResize(entries: ResizeObserverEntry[]) {
  if (!windowEnabled.value) return
  for (const entry of entries) {
    const key = (entry.target as HTMLElement).dataset?.windowKey
    if (key) pendingMeasureKeys.add(key)
  }
  scheduleMeasureFlush()
}

function scheduleMeasureFlush() {
  if (measureRaf) return
  measureRaf = requestAnimationFrame(() => {
    measureRaf = 0
    flushMeasurements()
  })
}

function measureItemEl(el: HTMLElement): number {
  return Math.ceil(el.getBoundingClientRect().height)
}

function flushMeasurements() {
  if (!windowEnabled.value) {
    pendingMeasureKeys.clear()
    return
  }
  if (pendingMeasureKeys.size === 0) return

  // 先按「视口顶部所在项」记录锚点，测量后把 scrollTop 补偿同样的偏移量
  const beforeOffsets = itemOffsets.value
  const anchorIndex = findItemIndexAtOffset(
    beforeOffsets,
    scrollTopPos.value,
    displayItems.value.length,
  )
  const beforeAnchorOffset = anchorIndex >= 0 ? beforeOffsets[anchorIndex] : 0

  let changed = false
  for (const key of pendingMeasureKeys) {
    const el = itemElements.get(key)
    if (!el) continue
    const height = measureItemEl(el)
    if (height > 0 && measuredItemHeights.get(key) !== height) {
      measuredItemHeights.set(key, height)
      changed = true
    }
  }
  pendingMeasureKeys.clear()
  if (!changed) return

  measurementTick.value += 1
  void nextTick(() => {
    if (!listRef.value) return
    if (shouldAutoScrollRef.value) {
      scrollToBottom()
      return
    }
    if (anchorIndex < 0) return
    const delta = (itemOffsets.value[anchorIndex] ?? 0) - beforeAnchorOffset
    if (Math.abs(delta) >= 1) {
      listRef.value.scrollTop += delta
      scrollTopPos.value = listRef.value.scrollTop
    }
  })
}

function syncObservedItems() {
  const next = new Map<string, HTMLElement>()
  for (const raw of itemElRefs.value) {
    const el = raw as HTMLElement | null
    const key = el?.dataset?.windowKey
    if (el && key) next.set(key, el)
  }
  for (const [key, el] of itemElements) {
    if (next.get(key) !== el) itemResizeObserver?.unobserve(el)
  }
  for (const [key, el] of next) {
    if (itemElements.get(key) !== el) itemResizeObserver?.observe(el)
  }
  itemElements.clear()
  for (const [key, el] of next) itemElements.set(key, el)
  scheduleMeasureAll()
}

function scheduleMeasureAll() {
  if (!windowEnabled.value) {
    pendingMeasureKeys.clear()
    return
  }
  for (const key of itemElements.keys()) pendingMeasureKeys.add(key)
  scheduleMeasureFlush()
}

function trackScrollPosition() {
  if (!windowEnabled.value || scrollTrackRaf) return
  scrollTrackRaf = requestAnimationFrame(() => {
    scrollTrackRaf = 0
    if (listRef.value) scrollTopPos.value = listRef.value.scrollTop
  })
}

/**
 * 窗口化下跳转到指定消息：先把目标拉进渲染窗口并滚到估算位置，
 * 下一帧再按真实 DOM 位置校正。非窗口化场景返回 false，交给 minimap 原有平滑滚动。
 */
function scrollToMessageId(messageId: string): boolean {
  const el = listRef.value
  if (!el || !windowEnabled.value) return false
  // minimap 的 assistant marker 可能是组内首条有内容的消息，按整组匹配
  const index = displayItems.value.findIndex(item =>
    item.group?.messages.some(message => message.id === messageId),
  )
  if (index < 0) return false
  const anchorId = displayItems.value[index].group?.messages[0]?.id ?? messageId

  // 主动跳往历史 = 关闭自动跟随，避免紧随的流式 delta 把视口拉回底部
  shouldAutoScrollRef.value = false
  pinnedIndex.value = index
  el.scrollTop = Math.max(0, itemOffsets.value[index] ?? 0)
  scrollTopPos.value = el.scrollTop
  void nextTick(() => {
    const target = Array.from(el.querySelectorAll<HTMLElement>('[data-minimap-id]'))
      .find(node => node.dataset.minimapId === anchorId || node.dataset.minimapId === messageId)
    if (target) {
      const containerTop = el.getBoundingClientRect().top
      const top = target.getBoundingClientRect().top - containerTop + el.scrollTop
      el.scrollTop = Math.max(0, top - 24)
      scrollTopPos.value = el.scrollTop
    }
    pinnedIndex.value = null
  })
  return true
}

function findScrollAnchor(element: HTMLElement): { key: string | null; inset: number } {
  if (!windowEnabled.value) return { key: null, inset: 0 }
  const containerTop = element.getBoundingClientRect().top
  for (const item of renderedItems.value) {
    const node = itemElements.get(item.key)
    if (!node || !node.isConnected) continue
    const rect = node.getBoundingClientRect()
    const top = rect.top - containerTop + element.scrollTop
    if (top + rect.height > element.scrollTop + 1) {
      return { key: item.key, inset: top - element.scrollTop }
    }
  }
  return { key: null, inset: 0 }
}

function offsetForItemKey(key: string): number | null {
  const index = displayItems.value.findIndex(item => item.key === key)
  return index >= 0 ? (itemOffsets.value[index] ?? null) : null
}

// 显示项集合变化时清理已不存在的实测高度，避免切会话后无限增长
watch(
  () => displayItems.value.map(item => item.key).join('|'),
  () => {
    if (measuredItemHeights.size <= displayItems.value.length * 2) return
    const alive = new Set(displayItems.value.map(item => item.key))
    for (const key of measuredItemHeights.keys()) {
      if (!alive.has(key)) measuredItemHeights.delete(key)
    }
  },
)

// 渲染窗口变化时同步 ResizeObserver 的观察目标
watch(
  () => renderedItems.value.map(item => item.key).join('|'),
  () => syncObservedItems(),
  { flush: 'post' },
)

// ========== 优化3: 滚动位置记忆与恢复 ==========
const MAX_SCROLL_SNAPSHOTS = 10
interface SessionScrollSnapshot {
  scrollTop: number
  wasAtBottom: boolean
  anchorKey: string | null
  anchorInset: number
}
const sessionScrollSnapshots = new Map<string, SessionScrollSnapshot>()

function rememberSessionScroll(sessionId: string, element: HTMLElement) {
  // LRU策略：超过10个时删除最旧的
  if (sessionScrollSnapshots.size >= MAX_SCROLL_SNAPSHOTS && !sessionScrollSnapshots.has(sessionId)) {
    const oldestSessionId = sessionScrollSnapshots.keys().next().value
    if (oldestSessionId) sessionScrollSnapshots.delete(oldestSessionId)
  }

  const anchor = findScrollAnchor(element)
  sessionScrollSnapshots.set(sessionId, {
    scrollTop: element.scrollTop,
    wasAtBottom: isNearScrollBottom(element),
    anchorKey: anchor.key,
    anchorInset: anchor.inset,
  })
}

function restoreSessionScroll(sessionId: string, element: HTMLElement) {
  const snapshot = sessionScrollSnapshots.get(sessionId)
  const wasAtBottom = !snapshot || snapshot.wasAtBottom

  if (snapshot && !snapshot.wasAtBottom) {
    // 优先按「视口顶部项 + 项内偏移」恢复，窗口化后 scrollTop 坐标系会随实测高度变化
    const anchorOffset = snapshot.anchorKey ? offsetForItemKey(snapshot.anchorKey) : null
    element.scrollTop = anchorOffset != null
      ? Math.max(0, anchorOffset - snapshot.anchorInset)
      : snapshot.scrollTop
  } else {
    // 新会话或之前在底部 → 自动滚到底部
    element.scrollTop = element.scrollHeight
  }
  // 跟随状态直接由快照决定：既不能让恢复出的历史位置被内容增高拽回底部，
  // 也不能把「本来在底部」的会话停在离底的位置。
  shouldAutoScrollRef.value = wasAtBottom
  scrollTopPos.value = element.scrollTop
}


// ========== 优化3: 智能自动滚动控制 ==========
const listRef = ref<HTMLElement | null>(null)
const containerRef = ref<HTMLElement | null>(null)
let unregisterSelectionHost: (() => void) | undefined
let contentResizeObserver: ResizeObserver | null = null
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
    scrollTopPos.value = listRef.value.scrollTop
    // 在下一帧清除标志，避免 scroll 事件误判
    requestAnimationFrame(() => {
      isProgrammaticScrollingRef.value = false
    })
  })
}

/**
 * 内容高度变化即贴底（跟随状态下）。
 *
 * 回合改动卡、产物卡、工具组折叠/展开、流式工具输出、加载行都只改变
 * `.messages-container` 的高度、不经过 messages —— 只靠 streamScrollSignal
 * 会漏掉；窗口化时 item ResizeObserver 能兜一部分，短会话（未窗口化）
 * 则完全没有兜底，视口会静默停在离底的位置。
 */
function handleContentResize() {
  if (!shouldAutoScrollRef.value) return
  scrollToBottom()
}

// 用户滚动事件处理
function handleScroll() {
  trackScrollPosition()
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
  scrollTopPos.value = el.scrollTop

  let timer: ReturnType<typeof setTimeout> | null = null
  const finish = () => {
    el.removeEventListener('scrollend', finish)
    if (timer) clearTimeout(timer)
    timer = null
    scrollSettleCleanup = null
    isProgrammaticScrollingRef.value = false
    const wasFollowing = shouldAutoScrollRef.value
    shouldAutoScrollRef.value = isNearScrollBottom(el)
    scrollTopPos.value = el.scrollTop
    // 平滑滚动期间历史项被实测/挂载会改变总高度，旧目标已过期：
    // 仍在跟随就补贴到新的底部，否则按实际位置记住快照。
    if (wasFollowing && !shouldAutoScrollRef.value) {
      shouldAutoScrollRef.value = true
      scrollToBottom()
      return
    }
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

// 新增 user 消息 = 用户主动发起（或重发）了一轮对话。
// 上一轮结束时工具组折叠、turn/产物卡片延迟渲染都会让视口离底超过阈值，
// shouldAutoScrollRef 可能已被关掉；但发消息意味着要看最新内容，此时强制
// 恢复自动滚动并回底。流式期间向上滚动回溯历史不受影响 —— 那不会新增 user
// 消息，打断机制仍然生效。会话切换不触发，避免覆盖滚动位置恢复。
//
// 判据用「user 消息条数」而不是「末尾是不是 user」：beginTurn 的 assistant
// 占位行可能与 user 消息落在同一次 flush，末尾恒为 assistant，按末尾判断
// 会一次都不触发（发送后不贴底）。
const userMessageCount = computed(() => {
  let count = 0
  for (const message of props.messages) {
    if (message.role === 'user') count += 1
  }
  return count
})

watch(
  [userMessageCount, () => props.sessionId ?? sessionStore.currentSessionId],
  ([count, sessionId], [prevCount, prevSessionId]) => {
    if (count <= prevCount || sessionId !== prevSessionId) return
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

  // 窗口化：测量视口高度并观察已渲染项；无 ResizeObserver 时保持全量渲染
  if (canMeasureLayout && listRef.value) {
    viewportHeight.value = listRef.value.clientHeight
    itemResizeObserver = new ResizeObserver(handleItemResize)
    viewportResizeObserver = new ResizeObserver(() => {
      if (!listRef.value) return
      const nextHeight = listRef.value.clientHeight
      if (nextHeight > 0 && nextHeight !== viewportHeight.value) {
        viewportHeight.value = nextHeight
        scheduleMeasureAll()
      }
    })
    viewportResizeObserver.observe(listRef.value)
    syncObservedItems()
  }

  // 内容高度跟着贴底（与窗口化无关：短会话也要跟住回合卡片/工具组变化）
  if (typeof ResizeObserver !== 'undefined' && containerRef.value) {
    contentResizeObserver = new ResizeObserver(handleContentResize)
    contentResizeObserver.observe(containerRef.value)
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

  if (scrollTrackRaf) cancelAnimationFrame(scrollTrackRaf)
  if (measureRaf) cancelAnimationFrame(measureRaf)
  itemResizeObserver?.disconnect()
  viewportResizeObserver?.disconnect()
  contentResizeObserver?.disconnect()
  itemResizeObserver = null
  viewportResizeObserver = null
  contentResizeObserver = null
  itemElements.clear()
  pendingMeasureKeys.clear()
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
 * 窗口化占位块：撑起未挂载历史项的高度。窗口项建立 BFC，让子项 margin
 * 计入实测高度，占位总高才与真实布局一致；未启用窗口化时用 display: contents
 * 保持原有 DOM 布局（包裹层不参与 flex 排版）。
 */
.window-spacer,
.window-item {
  flex-shrink: 0;
}

.window-item {
  display: contents;

  > * {
    flex-shrink: 0;
  }

  &.is-windowed {
    display: flow-root;
  }
}

/*
 * IM 气泡流（设计 §10.2）：条目之间靠间距而不是分隔线拉开。
 * 气泡宽度按 openbot 的 message bubble 变量收敛：
 * 助手最多 min(100%, max(720px,70%),1200px)，用户最多 min(92%, max(420px,50%),800px)。
 */
.messages-container.im {
  --message-wide-bubble-width: min(100%, max(720px, 70%), 1200px);
  --message-narrow-bubble-width: min(92%, max(420px, 50%), 800px);
  max-width: 1120px;
  gap: 12px;
  padding: 12px 16px;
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

.loading-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-right: 10px;
  flex-shrink: 0;
}

.turn-change-card-wrapper {
  margin: 12px 16px;
}
</style>
