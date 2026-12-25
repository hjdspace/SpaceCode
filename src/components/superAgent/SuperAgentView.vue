<template>
  <div class="super-agent-view">
    <!-- 顶部操作区：只放"此刻需要人处理"的东西。
         派工不再有独立入口 —— Router 已能按对话建单（super-agent:route），
         两个入口并存只会让人纠结"该在这儿填还是跟它说"。
         系统问题平时不占位：计数为 0 就没有可做的事；面板展开期间保留入口，
         否则忽略掉最后一条问题后没人能把面板收起来。
         授权策略是低频设置，收进右侧齿轮，不与运维入口并排挂在主区。 -->
    <header
      v-if="!settingsEntryInTabBar || superAgentStore.healthProblemCount > 0 || superAgentStore.healthPanelOpen"
      class="health-entry"
    >
      <div class="entry-group">
        <button
          v-if="superAgentStore.healthProblemCount > 0 || superAgentStore.healthPanelOpen"
          class="health-chip"
          :class="{ open: superAgentStore.healthPanelOpen }"
          type="button"
          aria-haspopup="dialog"
          :aria-expanded="superAgentStore.healthPanelOpen"
          data-testid="super-agent-health-entry"
          @click="superAgentStore.toggleHealthPanel()"
        >
          <HeartPulse :size="14" />
          <span>{{ t('superAgent.health.entry') }}</span>
          <span v-if="superAgentStore.healthProblemCount > 0" class="count">
            {{ superAgentStore.healthProblemCount }}
          </span>
        </button>
      </div>
      <button
        v-if="!settingsEntryInTabBar"
        class="settings-chip"
        :class="{ open: authorizationPanelOpen }"
        type="button"
        :title="t('superAgent.authorization.entry')"
        :aria-label="t('superAgent.authorization.entry')"
        aria-haspopup="dialog"
        :aria-expanded="authorizationPanelOpen"
        data-testid="super-agent-authorization-entry"
        @click="toggleAuthorizationPanel"
      >
        <Settings :size="14" />
      </button>
    </header>

    <!-- Router 工卡：夹在消息区上沿，折叠态只报「这些话落在哪个目录」 -->
    <RouterWorkBadge v-if="routerSessionId" />

    <!-- 执行队列（T05）：串行调度现状，running + 排队位置 + 脏区提示，广播驱动。 -->
    <div
      v-if="queueVisible"
      class="dispatch-queue"
      data-testid="super-agent-queue"
    >
      <div class="queue-heading">{{ t('superAgent.queue.title') }}</div>
      <!-- 点击条目在右侧打开 Worker 只读标签（T07 #77）：多标签并存、只读不接管 -->
      <div
        v-for="entry in queueEntries"
        :key="entry.ticketId"
        class="queue-entry"
        :data-state="entry.state"
        :data-testid="`super-agent-queue-entry-${entry.ticketId}`"
        role="button"
        tabindex="0"
        @click="appStore.openWorkerTab(entry.ticketId, entry.title)"
        @keydown.enter.prevent="appStore.openWorkerTab(entry.ticketId, entry.title)"
      >
        <span class="queue-title">{{ entry.title }}</span>
        <span class="queue-state">
          {{ entry.state === 'running'
            ? t('superAgent.queue.running')
            : `${t('superAgent.queue.queued')} · ${t('superAgent.queue.position', { position: entry.position })}` }}
        </span>
        <span v-if="entry.dirty" class="queue-dirty">{{ t('superAgent.queue.dirtyHint') }}</span>
      </div>
    </div>

    <!-- 系统问题弹窗（T13 #83，T20 #90 升级为可操作）：处置回显随 hint 进底栏。
         不再内联展开 —— 顶部那条带里有 z-index 30 的悬浮工卡。 -->
    <SuperAgentHealth
      :visible="superAgentStore.healthPanelOpen"
      :problems="superAgentStore.healthProblems"
      :hint="healthActionHint"
      :hint-failed="healthActionFailed"
      @close="superAgentStore.toggleHealthPanel()"
      @retry="handleHealthRetry"
      @dismiss="handleHealthDismiss"
      @reevaluate="handleHealthReevaluate"
    />

    <!-- 授权策略弹窗（T25 #96）：acceptMode 默认 off（外部候选默认不建单），
         保存后 version 递增；发生变化时回显被丢弃重排的运行中 Eval。 -->
    <AuthorizationPolicyPanel
      :visible="authorizationPanelOpen"
      :policy="superAgentStore.authorizationPolicy?.policy ?? null"
      :repo-root="superAgentStore.authorizationPolicy?.repoRoot ?? ''"
      :loading="authorizationLoading"
      :saving="authorizationSaving"
      :hint="authorizationHint"
      :hint-failed="authorizationHintFailed"
      @save="handleAuthorizationSave"
      @close="closeAuthorizationPanel"
    />

    <!-- Router 已绑定：复用主聊天时间线 + Composer。Router 是唯一对话者，
         loading/中止都按 routerSessionId 寻址 —— 不会触碰任何 Worker。
         工单单位（卡片 + 该单的 Worker 提问 + 待验收超时提醒）锚定在创建时间最近的
         那条助手回复下方（派工播报会在建单后一两秒落盘，所以不是「之前最近」）；
         早于整段对话的旧单钳到最早那条回复，只有助手回复全部缺失时才整体落在末尾。
         产物清单跟着「报告之后的第一条助手回复」（完成播报）走，它才是产物到达人的时刻。 -->
    <template v-if="routerSessionId">
      <div class="super-agent-messages">
        <MessageList
          :messages="messages"
          :loading="isLoading"
          :session-id="routerSessionId"
          presentation="im"
          :assistant-author-name="t('team.routerName')"
          @tool-submit="handleToolSubmit"
          @tool-skip="handleToolSkip"
        >
          <template #message-avatar="{ message }">
            <TeammateAvatar
              v-if="message.role === 'assistant'"
              seed="router"
              :size="30"
              :label="t('team.routerName')"
            />
          </template>
          <template #assistant-message="{ message }">
            <div v-if="cardsForMessage(message).length" class="ticket-cards" data-testid="super-agent-tickets">
              <TicketTimelineEntry
                v-for="card in cardsForMessage(message)"
                :key="card.ticketId"
                :card="card"
                :progress="superAgentStore.ticketProgress[card.ticketId] ?? null"
                :attentions="attentionsByTicket.get(card.ticketId) ?? []"
                :review-reminder="reviewReminderByTicket.get(card.ticketId) ?? null"
                :show-artifacts="!hasArtifactAnchor(card)"
                @open="handleTicketOpen"
                @accept="handleTicketAccept"
                @stop="handleTicketStop"
                @retry="handleTicketRetry"
                @message="handleTicketMessage"
              />
            </div>
            <div v-if="artifactTicketsForMessage(message).length" class="ticket-artifacts">
              <TicketArtifactSummary
                v-for="card in artifactTicketsForMessage(message)"
                :key="`artifacts-${card.ticketId}`"
                :artifacts="card.artifacts!"
              />
            </div>
          </template>
          <template #append>
            <!-- 历史缺失时只在末尾展示一次；动作失败提示也始终保留。 -->
            <div
              v-if="unanchoredCards.length || orphanAttentions.length"
              class="ticket-cards"
              data-testid="super-agent-tickets"
            >
              <TicketTimelineEntry
                v-for="card in unanchoredCards"
                :key="card.ticketId"
                :card="card"
                :progress="superAgentStore.ticketProgress[card.ticketId] ?? null"
                :attentions="attentionsByTicket.get(card.ticketId) ?? []"
                :review-reminder="reviewReminderByTicket.get(card.ticketId) ?? null"
                :show-artifacts="!hasArtifactAnchor(card)"
                @open="handleTicketOpen"
                @accept="handleTicketAccept"
                @stop="handleTicketStop"
                @retry="handleTicketRetry"
                @message="handleTicketMessage"
              />
              <!-- 卡片已不在看板上（清理/断档）时，提问仍落在末尾，不能静默消失 -->
              <AttentionBubble
                v-for="bubble in orphanAttentions"
                :key="bubble.attentionId"
                :attention="bubble"
              />
            </div>
            <p v-if="ticketActionHint" class="ticket-action-hint" data-testid="super-agent-ticket-action-hint">
              {{ ticketActionHint }}
            </p>
          </template>
        </MessageList>
      </div>

      <ChatInput
        class="super-agent-composer"
        appearance="im"
        @send="handleSend"
        @slash-command="handleSlashCommand"
        @update:model="handleModelChange"
        @update:effort="handleEffortChange"
        @update:agent="handleAgentChange"
        @open-skills="handleOpenSkills"
        @stop="handleStop"
        :disabled="isLoading"
        :is-sending="isLoading"
        :model-value="currentModel"
        :working-directory="workingDirectory"
        :placeholder="t('superAgent.composerPlaceholder')"
        :session-id="routerSessionId"
        :show-work-gallery-action="false"
        :show-next-reply="false"
        :excluded-commands="routerExcludedCommands"
      >
        <!-- Agent 上下文行：工作区 / 目录 / 分支，挂在 composer 上方 -->
        <template #context-toolbar>
          <AgentContextRow />
        </template>
      </ChatInput>
    </template>

    <!-- 未绑定（无项目根 / bind 未完成）：保留 T01 的空态 -->
    <div v-else class="super-agent-empty">
      <div class="empty-icon">
        <Sparkles :size="30" />
      </div>
      <h2>{{ t('superAgent.emptyTitle') }}</h2>
      <p>{{ t('superAgent.emptyHint') }}</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, toRaw, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { HeartPulse, Settings, Sparkles } from 'lucide-vue-next'
import { useAppStore } from '@/stores/app'
import { useSettingsStore } from '@/stores/settings'
import { useChatSessionStore } from '@/stores/chatSession'
import { useTurnStore } from '@/stores/turn'
import { useSuperAgentStore } from '@/stores/superAgent'
import { createUuid } from '@/utils/uuid'
import type {
  SuperAgentAttentionView,
  SuperAgentAuthorizationPolicySetCommand,
  SuperAgentQueueEntry,
  SuperAgentTicketCard,
} from '@/shared/channels/superAgent'
import type { SuperAgentReviewReminderItem } from '@/stores/superAgent'
import MessageList from '../chat/MessageList.vue'
import TeammateAvatar from '../team/TeammateAvatar.vue'
import ChatInput, { type AllAttachments, type SendOptions } from '../chat/ChatInput.vue'
import AgentContextRow from './AgentContextRow.vue'
import SuperAgentHealth from './SuperAgentHealth.vue'
import AuthorizationPolicyPanel from './AuthorizationPolicyPanel.vue'
import AttentionBubble from './AttentionBubble.vue'
import TicketTimelineEntry from './TicketTimelineEntry.vue'
import TicketArtifactSummary from './TicketArtifactSummary.vue'
import RouterWorkBadge from './RouterWorkBadge.vue'
import { buildOutgoingMessage } from '@/lib/composer-outgoing'
import {
  generateCostMessage,
  generateHelpMessage,
  generateKeybindingsMessage,
} from '@/lib/slashCommandMessages'
import { findCommand } from '@/lib/constants/commands'
import type { EffortLevel } from '@/shared/effort'
import type { Message } from '@/types'

const props = withDefaults(defineProps<{
  /** Bot 工作台把授权策略齿轮挂在 tab 行：视图内不再渲染，改由行内齿轮发事件。 */
  settingsEntryInTabBar?: boolean
}>(), { settingsEntryInTabBar: false })

const { t } = useI18n()
const appStore = useAppStore()
const settingsStore = useSettingsStore()
const sessionStore = useChatSessionStore()
const turnStore = useTurnStore()
const superAgentStore = useSuperAgentStore()

/**
 * Router 宿主裁剪的命令：context/diff/rewind(checkpoint) 依赖主聊天本地 UI
 * （上下文弹窗 / Diff 面板 / 回退选择器），在 Super Agent 中只隐藏不实现。
 */
const routerExcludedCommands = ['context', 'diff', 'rewind', 'checkpoint']

// ── Router 会话接线 ───────────────────────────────────────────────
const routerSessionId = computed(() => superAgentStore.boundSessionId)

const messages = computed(() =>
  routerSessionId.value ? sessionStore.getDisplayMessages(routerSessionId.value) : []
)

/**
 * Router turn 进行中：真源是主进程 RouterRunner 的 router-status（会话归它），
 * 不是本地 turn —— 渲染端只是观察者，关掉窗口也不影响 Router 收尾。
 */
const isLoading = computed(() => superAgentStore.routerRunning)

/**
 * 输入框 @ 上下文读的工作目录 = 本页绑定的项目根（主进程那份快照才是引擎真正的 cwd）。
 * 不读实时项目指针：切项目的瞬间若这里先动，@ 文件列表会指向还没绑定的目录。
 */
const workingDirectory = computed(() => superAgentStore.boundRepoRoot ?? undefined)

// ── 健康上报（T13 #83）：拉取 + 订阅 health.changed，渲染端只读 ──
let stopWatchingHealth: (() => void) | null = null
let stopWatchingQueue: (() => void) | null = null
// ── 工单卡片（T06 #76）：全量拉取 + ticket-updated/progress 订阅 ──
let stopWatchingTickets: (() => void) | null = null
// ── Attention 气泡（T08 #78）：全量拉取 + asked/answered/withdrawn 订阅 ──
let stopWatchingAttentions: (() => void) | null = null
// ── Router 轮次状态（T21）：会话归主进程，typing/停止按钮跟着 router-status 走 ──
let stopWatchingRouterStatus: (() => void) | null = null
let unmounted = false
let subscriptionsStarted = false

/**
 * 跟随全局项目指针换作用域。
 *
 * 本组件是"粘住的 v-if + v-show"挂载的（ChatPanel 里 superAgentMounted 一旦为真
 * 就不再回 false），切项目不会重挂，所以项目变化只能靠 watch 显式重绑。
 *
 * 次序有讲究：switchProject 先确立 store 的项目过滤域，订阅随即建好，再拉五面镜像 ——
 * 订阅若等慢快照全部返回，期间到达的工单/队列事件就丢了。订阅只建一次：
 * 各 watch* 都按 snapshot.repoRoot 丢弃不属于当前项目的事件，换根后自动只认新项目。
 */
async function followProjectRoot(repoRoot: string): Promise<void> {
  await superAgentStore.switchProject(repoRoot)
  if (!repoRoot) return
  if (unmounted) return
  if (!subscriptionsStarted) {
    subscriptionsStarted = true
    stopWatchingHealth = superAgentStore.watchHealth()
    stopWatchingQueue = superAgentStore.watchQueue()
    stopWatchingTickets = superAgentStore.watchTickets()
    stopWatchingAttentions = superAgentStore.watchAttentions()
    stopWatchingRouterStatus = superAgentStore.watchRouterStatus()
  }
  await Promise.all([
    superAgentStore.loadState(repoRoot),
    superAgentStore.loadHealth(repoRoot),
    superAgentStore.loadQueue(repoRoot),
    superAgentStore.loadTickets(repoRoot),
    superAgentStore.loadAttentions(repoRoot),
  ])
  // 设置组已展开时跟随换项目重读授权策略；收起时不浪费一次 IPC。
  if (authorizationPanelOpen.value) void loadAuthorizationPolicy()
}

onMounted(() => {
  // Bot 工作台的齿轮在 tab 行，经事件驱动同一个授权策略面板；
  // 只在 tab 行承载入口的实例上监听，避免两个 SuperAgentView 同时响应
  if (props.settingsEntryInTabBar) {
    window.addEventListener('bot:toggle-router-settings', toggleAuthorizationPanel)
  }
  void followProjectRoot(appStore.projectRoot)
})

watch(() => appStore.projectRoot, root => { void followProjectRoot(root) })

onUnmounted(() => {
  if (props.settingsEntryInTabBar) {
    window.removeEventListener('bot:toggle-router-settings', toggleAuthorizationPanel)
  }
  unmounted = true
  stopWatchingHealth?.()
  stopWatchingHealth = null
  stopWatchingQueue?.()
  stopWatchingQueue = null
  stopWatchingTickets?.()
  stopWatchingTickets = null
  stopWatchingAttentions?.()
  stopWatchingAttentions = null
  stopWatchingRouterStatus?.()
  stopWatchingRouterStatus = null
})

/** 看板卡片（T06）：排序沿用主进程投影（createdAt 升序）。 */
const ticketCards = computed<SuperAgentTicketCard[]>(() =>
  superAgentStore.ticketBoard?.tickets ?? [],
)

// 按创建时间锚定回复，后续报告和闲聊不能把旧工单拖到末尾。
const ticketAnchors = computed(() => {
  const assistants = messages.value.filter(message => message.role === 'assistant' && Number.isFinite(message.timestamp))
  // 使用消息引用而非 id：历史恢复可能带有重复 id，不能让一张卡出现在两组。
  const anchors = new Map<string, Message>()
  for (const card of ticketCards.value) {
    const createdAt = Date.parse(card.createdAt)
    // 取时间距离最近的回复，而不是「之前最近」：派工总发生在 Router 播报那条回复
    // 落盘的前一两秒（建单 → 回一轮 → 转录才落地），只往回找会把卡片钉在上一轮
    // 回复下面，看起来就像新任务挂错了位置。距离相同取更早的一条，保持旧口径。
    let anchor: Message | undefined
    if (Number.isFinite(createdAt)) {
      for (const message of assistants) {
        if (!anchor) {
          anchor = message
          continue
        }
        const delta = Math.abs(message.timestamp - createdAt)
        const best = Math.abs(anchor.timestamp - createdAt)
        if (delta < best || (delta === best && message.timestamp < anchor.timestamp)) anchor = message
      }
    }
    // 早于整段对话的工单（由主聊天/IM 派发，Router 转录里没有它那一轮）钳到最早的
    // 助手回复：卡片顺序跟着 createdAt 走才读得通。挂到末尾等于宣称最新这条回复
    // 刚产出了一张旧单 —— 上一轮那张「已停止」的卡片就是这样把人骗到的。
    const target = anchor ?? assistants[0]
    if (target) anchors.set(card.ticketId, toRaw(target))
  }
  return anchors
})

function cardsForMessage(message: Message): SuperAgentTicketCard[] {
  return ticketCards.value.filter(card => ticketAnchors.value.get(card.ticketId) === toRaw(message))
}

/**
 * 产物清单锚定到「报告之后的第一条助手回复」，而不是派工卡片。
 *
 * 产物随 Report 到达人：桌面上是那条「已完成 · 待验收」回执，重开应用后转录里
 * 只剩 Router 的收尾汇报 —— 两者都是同一条 Report 之后的第一条助手回复，一条
 * 规则就覆盖了两种形态（按气泡 id 匹配只能命中前者，重启后清单又回到派工那轮，
 * 人滚到最底下反而看不到）。
 *
 * 之后没有回复（Router 没接上、或报告早于整段对话）就落到最后一条助手回复：
 * 产物宁可贴在最底，也不埋在上面某一轮里。
 */
const artifactAnchors = computed(() => {
  const assistants = messages.value.filter(message => message.role === 'assistant' && Number.isFinite(message.timestamp))
  const anchors = new Map<string, Message>()
  for (const card of ticketCards.value) {
    if (!card.artifacts?.length) continue
    const reportedAt = Date.parse(card.latestReportAt ?? '')
    let anchor: Message | undefined
    if (Number.isFinite(reportedAt)) {
      for (const message of assistants) {
        // 列表不保证严格时序（历史合并可能追加），按时间戳取最早的一条
        if (message.timestamp >= reportedAt && (!anchor || message.timestamp < anchor.timestamp)) {
          anchor = message
        }
      }
    }
    const target = anchor ?? assistants[assistants.length - 1]
    if (target) anchors.set(card.ticketId, toRaw(target))
  }
  return anchors
})

function artifactTicketsForMessage(message: Message): SuperAgentTicketCard[] {
  return ticketCards.value.filter(card =>
    card.artifacts?.length && artifactAnchors.value.get(card.ticketId) === toRaw(message))
}

function hasArtifactAnchor(card: SuperAgentTicketCard): boolean {
  return artifactAnchors.value.has(card.ticketId)
}

const unanchoredCards = computed(() =>
  ticketCards.value.filter(card => !ticketAnchors.value.has(card.ticketId)),
)

// ── 工单提醒随卡片进时间线（T08 #78 / T10 #80）：都按 ticketId 归到所属工单位，
//    顶部不再挂一份「提问 + 超时提醒」列表；计数仍由侧边栏入口徽章承担。 ──
const attentionsByTicket = computed(() => {
  const grouped = new Map<string, SuperAgentAttentionView[]>()
  for (const view of superAgentStore.attentionBubbles) {
    const list = grouped.get(view.ticketId)
    if (list) list.push(view)
    else grouped.set(view.ticketId, [view])
  }
  return grouped
})

const reviewReminderByTicket = computed(() => {
  const grouped = new Map<string, SuperAgentReviewReminderItem>()
  for (const item of superAgentStore.reviewReminders) grouped.set(item.ticketId, item)
  return grouped
})

/** 看板里已经没有这张卡（清理/断档）时，提问兜底落在末尾，不能静默消失。 */
const orphanAttentions = computed(() => {
  const known = new Set(ticketCards.value.map(card => card.ticketId))
  return superAgentStore.attentionBubbles.filter(view => !known.has(view.ticketId))
})

// ── T10 #80：review 出口（验收/停止/继续追问/重试）—— 委托 store 落库，
//    失败给出非模态提示；错误经 IPC 序列化，展示原始信息便于定位。 ──
const ticketActionHint = ref('')

async function runTicketAction(action: () => Promise<unknown>): Promise<void> {
  ticketActionHint.value = ''
  try {
    await action()
  } catch (error) {
    console.error('[SuperAgentView] ticket action failed:', error)
    ticketActionHint.value = t('superAgent.ticket.actionFailedHint', {
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

function handleTicketAccept(ticketId: string): void {
  const repoRoot = superAgentStore.boundRepoRoot
  if (!repoRoot) return
  void runTicketAction(() => superAgentStore.acceptTicket(repoRoot, ticketId))
}

/**
 * 点击卡片 → 打开 worker:<ticketId> 右侧标签（§10.3）。
 * 执行队列只覆盖 running/queued，失败与已完成的工单同样要能查执行历史 ——
 * 卡片是唯一始终在场的入口，不能只在排队时可点。
 */
function handleTicketOpen(ticketId: string): void {
  const card = ticketCards.value.find((item) => item.ticketId === ticketId)
  if (!card) return
  appStore.openWorkerTab(card.ticketId, card.title)
}

function handleTicketStop(ticketId: string): void {
  const repoRoot = superAgentStore.boundRepoRoot
  if (!repoRoot) return
  void runTicketAction(() => superAgentStore.stopTicket(repoRoot, ticketId))
}

function handleTicketRetry(ticketId: string): void {
  const repoRoot = superAgentStore.boundRepoRoot
  if (!repoRoot) return
  void runTicketAction(() => superAgentStore.retryTicket(repoRoot, ticketId))
}

function handleTicketMessage(payload: { ticketId: string; text: string }): void {
  const repoRoot = superAgentStore.boundRepoRoot
  if (!repoRoot) return
  void runTicketAction(() =>
    superAgentStore.messageTicket(repoRoot, {
      requestId: createUuid(),
      ticketId: payload.ticketId,
      text: payload.text,
    }),
  )
}

// ── T20 #90：健康处置出口（重试/忽略/重新评估）—— 委托 store 落库与
//    领域处置，成功/失败都以非模态提示回显（状态回显）。 ──
const healthActionHint = ref('')
const healthActionFailed = ref(false)

async function runHealthAction(action: () => Promise<unknown>, successKey: string): Promise<void> {
  healthActionHint.value = ''
  healthActionFailed.value = false
  try {
    await action()
    healthActionHint.value = t(successKey)
  } catch (error) {
    console.error('[SuperAgentView] health action failed:', error)
    healthActionFailed.value = true
    healthActionHint.value = t('superAgent.health.actionFailedHint', {
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

function handleHealthRetry(category: string, subjectId: string | null): void {
  const repoRoot = superAgentStore.boundRepoRoot
  if (!repoRoot) return
  void runHealthAction(
    () => superAgentStore.retryHealthProblem(repoRoot, category, subjectId),
    'superAgent.health.retryDone',
  )
}

function handleHealthDismiss(category: string, subjectId: string | null): void {
  const repoRoot = superAgentStore.boundRepoRoot
  if (!repoRoot) return
  void runHealthAction(
    () => superAgentStore.dismissProblem(repoRoot, category, subjectId),
    'superAgent.health.dismissDone',
  )
}

function handleHealthReevaluate(evalId: string): void {
  const repoRoot = superAgentStore.boundRepoRoot
  if (!repoRoot) return
  void runHealthAction(
    () => superAgentStore.reevaluateEval(repoRoot, evalId),
    'superAgent.health.reevaluateDone',
  )
}

// ── 授权策略（T25 #96）：设置组按需展开并懒加载；保存回显版本与丢弃评估。
//    acceptMode 默认 off —— 外部候选默认不建单，必须由人显式打开。 ──
const authorizationPanelOpen = ref(false)
const authorizationLoading = ref(false)
const authorizationSaving = ref(false)
const authorizationHint = ref('')
const authorizationHintFailed = ref(false)

function toggleAuthorizationPanel(): void {
  authorizationPanelOpen.value = !authorizationPanelOpen.value
  authorizationHint.value = ''
  authorizationHintFailed.value = false
  if (authorizationPanelOpen.value) void loadAuthorizationPolicy()
}

function closeAuthorizationPanel(): void {
  authorizationPanelOpen.value = false
  authorizationHint.value = ''
  authorizationHintFailed.value = false
}

async function loadAuthorizationPolicy(): Promise<void> {
  const repoRoot = superAgentStore.boundRepoRoot
  if (!repoRoot) return
  authorizationLoading.value = true
  try {
    await superAgentStore.loadAuthorizationPolicy(repoRoot)
  } catch (error) {
    console.error('[SuperAgentView] load authorization policy failed:', error)
    authorizationHintFailed.value = true
    authorizationHint.value = t('superAgent.authorization.loadFailed', {
      message: error instanceof Error ? error.message : String(error),
    })
  } finally {
    authorizationLoading.value = false
  }
}

async function handleAuthorizationSave(
  command: SuperAgentAuthorizationPolicySetCommand,
): Promise<void> {
  const repoRoot = superAgentStore.boundRepoRoot
  if (!repoRoot) return
  authorizationSaving.value = true
  authorizationHint.value = ''
  authorizationHintFailed.value = false
  try {
    const result = await superAgentStore.setAuthorizationPolicy(repoRoot, command)
    // 只有真正推进 version 才提示丢弃；幂等保存不吓唬人。
    authorizationHint.value = result.changed
      ? t('superAgent.authorization.savedChanged', {
          version: result.policy.version,
          count: result.discardedEvalIds.length,
        })
      : t('superAgent.authorization.saved', { version: result.policy.version })
  } catch (error) {
    console.error('[SuperAgentView] save authorization policy failed:', error)
    authorizationHintFailed.value = true
    authorizationHint.value = t('superAgent.authorization.saveFailed', {
      message: error instanceof Error ? error.message : String(error),
    })
  } finally {
    authorizationSaving.value = false
  }
}

// ── 执行队列（T05）：running + 排队位，广播驱动；派工本身只由对话驱动 ──
const queueEntries = computed<SuperAgentQueueEntry[]>(() => [
  ...(superAgentStore.queue?.running ?? []),
  ...(superAgentStore.queue?.queued ?? []),
])
const queueVisible = computed(() => queueEntries.value.length > 0)

// ── 模型展示与切换（与主聊天同一口径）───────────────────────────
// Router 会话归主进程，渲染端够不到 sessionStore.switchModel —— 选择只能随
// 每条消息下发，由 RouterRunner 落到引擎上；不下发就等于下拉框是装饰品。
const currentModel = ref('')

onMounted(() => {
  currentModel.value = settingsStore.lastSelectedModel || settingsStore.config.model || ''
})

watch(() => settingsStore.config.model, (newModel) => {
  if (newModel && newModel !== currentModel.value) {
    currentModel.value = newModel
  }
})

function handleModelChange(model: string) {
  currentModel.value = model
  settingsStore.lastSelectedModel = model
  settingsStore.saveSettings()
}

async function handleEffortChange(level: EffortLevel) {
  settingsStore.effortLevel = level
  settingsStore.saveSettings()
}

async function handleAgentChange(agent: string) {
  if (routerSessionId.value) {
    await sessionStore.switchAgent(agent, routerSessionId.value)
  }
}

function handleOpenSkills() {
  window.dispatchEvent(new CustomEvent('open-skills-manager'))
}

// ── 发送 / 中止：交给主进程 RouterRunner（T21）──────────────────
// 正文组装仍与主聊天共用同一份（marker 与附件格式逐字一致），但投递通路不同：
// Router 会话归主进程且工具面为空，走 turnStore 就等于把它降格成一条
// 带全套写工具的普通聊天 —— 那正是"让它派活它自己干了"的根因。
async function handleSend(content: string, attachments: AllAttachments, options?: SendOptions) {
  const repoRoot = superAgentStore.boundRepoRoot
  if (!repoRoot) return
  const hasContent = content.trim().length > 0 || attachments.files.length > 0 || attachments.images.length > 0
  if (!hasContent) return

  const { messageContent, userContent } = buildOutgoingMessage(content, attachments, options)
  try {
    await superAgentStore.sendRouterMessage(repoRoot, {
      requestId: createUuid(),
      text: messageContent,
      displayText: userContent,
      ...(currentModel.value ? { model: currentModel.value } : {}),
      ...(attachments.images.length > 0 ? { images: attachments.images } : {}),
    })
  } catch (error) {
    console.error('[SuperAgentView] routerMessage failed:', error)
  }
}

async function handleStop() {
  const repoRoot = superAgentStore.boundRepoRoot
  if (!repoRoot) return
  try {
    // 只中止 Router 这一轮；Worker 会话由各自的 Assignment 管理，不受影响
    await superAgentStore.abortRouter(repoRoot)
  } catch (error) {
    console.error('[SuperAgentView] stop failed:', error)
  }
}

// ── 斜杠命令：全局命令与主聊天同源执行，UI 绑定命令给出宿主提示 ──
async function handleSlashCommand(
  command: string,
  args: string,
  _attachments: AllAttachments,
  displayLabel?: string,
) {
  const sid = routerSessionId.value
  if (!sid) return

  const commandText = displayLabel || `/${command}${args ? ' ' + args : ''}`
  await sessionStore.addMessage({
    role: 'user',
    content: commandText,
  }, sid)

  const result = await executeRouterCommand(command, args, sid)
  if (result) {
    await sessionStore.addMessage({
      role: 'assistant',
      content: result,
    }, sid)
  }
}

async function executeRouterCommand(command: string, args: string, sid: string): Promise<string> {
  switch (command.toLowerCase()) {
    case 'help':
      return generateHelpMessage(t)

    case 'clear':
    case 'reset':
    case 'new': {
      const repoRoot = superAgentStore.boundRepoRoot
      if (!repoRoot) return ''
      // 中止也走 Router 通路：turnStore.abort 按普通聊天会话寻址，会漏掉主进程那一轮
      await superAgentStore.abortRouter(repoRoot)
      const session = sessionStore.getSession(sid)
      if (session) session.messages = []
      return t('chatPanel.commandCleared')
    }

    case 'cost':
      return generateCostMessage(sessionStore.getSessionMessages(sid), t)

    case 'terminal':
      appStore.openTerminalTab(args || undefined)
      return t('chatPanel.commandTerminalOpened')

    case 'settings':
      window.dispatchEvent(new CustomEvent('open-settings'))
      return t('chatPanel.commandSettingsOpened')

    case 'skills':
      window.dispatchEvent(new CustomEvent('open-skills-manager'))
      return t('chatPanel.commandSkillsOpened')

    case 'mcp':
      window.dispatchEvent(new CustomEvent('open-mcp-manager'))
      return t('chatPanel.commandMcpOpened')

    case 'browser-use':
      window.dispatchEvent(new CustomEvent('open-settings', { detail: { tab: 'browser-use' } }))
      return t('chatPanel.commandBrowserUseOpened')

    case 'rewind':
    case 'checkpoint':
    case 'context':
    case 'diff':
      return t('superAgent.commandNotAvailableHere')

    case 'theme': {
      const currentTheme = settingsStore.appearance.theme
      const isDark = currentTheme === 'dark' || currentTheme === 'anthropic-dark'
      settingsStore.updateAppearance({ theme: isDark ? 'light' : 'dark' })
      return isDark ? t('chatPanel.commandThemeLight') : t('chatPanel.commandThemeDark')
    }

    case 'vim':
      return t('chatPanel.commandVimWip')

    case 'keybindings':
      return generateKeybindingsMessage(t)

    default: {
      const cmdDef = findCommand(command)
      if (cmdDef && (cmdDef.kind === 'sdk_command' || cmdDef.kind === 'codepilot_command')) {
        const repoRoot = superAgentStore.boundRepoRoot
        if (!repoRoot) return ''
        const fullCommand = args ? `/${command} ${args}` : `/${command}`
        // 仍走 Router 通路：turnStore.sendMessage 会按普通聊天的配置去 init 引擎，
        // 把这条常驻会话（空工具面 + 角色说明）就地换掉。
        await superAgentStore.sendRouterMessage(repoRoot, {
          requestId: createUuid(),
          text: fullCommand,
          displayText: fullCommand,
        })
        return ''
      }
      return t('chatPanel.commandUnknown', { command })
    }
  }
}

// ── 工具问答 / 授权：与主聊天同源，按 routerSessionId 寻址 ──
async function handleToolSubmit(messageId: string, toolId: string, updatedInput: Record<string, unknown>) {
  await turnStore.answerToolPrompt(routerSessionId.value, messageId, toolId, { kind: 'submit', updatedInput })
}

async function handleToolSkip(messageId: string, toolId: string) {
  await turnStore.answerToolPrompt(routerSessionId.value, messageId, toolId, { kind: 'skip' })
}
</script>

<style scoped lang="scss">
.super-agent-view {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  // 透出宿主面板色，Bot 工作台里聊天区与侧栏同底色
  background: transparent;
}

// ── 顶部操作区（T13 健康入口 + T05 新建工单入口 + T08 待处理计数）──
.health-entry {
  display: flex;
  justify-content: space-between;
  padding: 6px 12px 0;
}

.entry-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.health-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border: 1px solid var(--border-light);
  border-radius: 999px;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  cursor: pointer;

  &:hover {
    background: var(--surface-hover);
    color: var(--text-primary);
  }

  &.open {
    border-color: var(--accent-primary);
    color: var(--accent-primary);
  }
}

.health-chip .count {
  min-width: 18px;
  padding: 0 5px;
  border-radius: 999px;
  background: var(--accent-primary);
  color: var(--bg-elevated);
  font-weight: 600;
  line-height: 18px;
  text-align: center;
}

// ── 齿轮入口（T25 #96 授权策略）：只有图标, 语义靠 title/aria-label ──
.settings-chip {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 4px 8px;
  border: 1px solid var(--border-light);
  border-radius: 999px;
  background: var(--bg-elevated);
  color: var(--text-secondary);
  cursor: pointer;

  &:hover {
    background: var(--surface-hover);
    color: var(--text-primary);
  }

  &.open {
    border-color: var(--accent-primary);
    color: var(--accent-primary);
  }
}

// ── 执行队列（T05）：串行调度现状（执行中/排队位置/脏区提示）──
.dispatch-queue {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 6px 12px 0;
  padding: 8px 10px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md, 8px);
  background: var(--bg-elevated);
  font-size: var(--text-sm);
}

.queue-heading {
  color: var(--text-secondary);
  font-weight: 600;
}

.queue-entry {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--text-primary);
  /* 点击打开 Worker 只读标签（T07 #77）：可点击态 */
  cursor: pointer;
  border-radius: 6px;

  &:hover,
  &:focus-visible {
    background: var(--surface-hover);
  }
}

.queue-state {
  color: var(--text-secondary);
}

.queue-entry[data-state='running'] .queue-state {
  color: var(--accent-primary);
}

.queue-dirty {
  color: var(--text-secondary);
}

// ── 工单单位（卡片 + 提问 + 超时提醒）：挂在所属助手回复下方，缺历史的在末尾兜底，随时间线滚动 ──
.ticket-cards {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 8px 0 0;
}

// 产物清单挂在完成回复下方：与工单卡片同一列，贴着那条气泡
.ticket-artifacts {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin: 8px 0 0;
}

// T10 #80：出口动作失败的非模态提示（同在时间线末尾）
.ticket-action-hint {
  margin: 4px 0 0;
  font-size: var(--text-sm);
  color: var(--error);
}

.super-agent-empty {
  margin: auto;
  max-width: 420px;
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 12px;
  padding: 32px 24px;
}

.empty-icon {
  width: 64px;
  height: 64px;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-lg);
  color: var(--accent-primary);
  background: var(--surface-glass);
  border: 1px solid var(--border-subtle);
}

h2 {
  margin: 0;
  font-size: var(--text-lg-plus);
  font-weight: 600;
  color: var(--text-primary);
}

p {
  margin: 0;
  font-size: var(--text-md);
  line-height: 1.6;
  color: var(--text-secondary);
}

.super-agent-messages {
  // MessageList 内部靠 flex:1 + min-height:0 建立滚动高度链，父级必须是 flex 容器
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

/* 与队友 DM 的 IM 列宽对齐：气泡贴近左右边沿，而不是被默认 720px 单列挤到中间 */
.super-agent-view :deep(.messages-container.im) {
  max-width: 1120px;
  width: 100%;
}

/* Router 是唯一对话者，用户消息不需要身份头像：连占位列一起去掉，气泡直接贴右边沿 */
.super-agent-view :deep(.message-item.im.user .message-avatar) {
  display: none;
}

.super-agent-composer {
  flex-shrink: 0;
}
</style>
