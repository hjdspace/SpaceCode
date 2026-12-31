<template>
  <div class="agent-timeline" :class="{ im: isIm }">
    <!-- Timeline header with avatar（IM 气泡流不挂角色头，见设计 §10.2） -->
    <AgentTimelineHeader
      v-if="!isIm"
      :overall-status="overallStatus"
      :status-label="statusLabel"
      :timer-text="timerText"
    />

    <!-- Timeline event list -->
    <div class="timeline-events">
      <template v-for="(item, index) in displayItems" :key="item.groupId || item.event?.id || `item-${index}`">
        <!-- ── 工具调用折叠组 (Tool Chips) ── -->
        <div v-if="item.type === 'tool-group'" class="tool-group">
          <!-- 折叠时：紧凑 chips 摘要行 -->
          <div v-if="isToolGroupCollapsed(item.groupId!)" class="tool-group__summary">
            <button
              type="button"
              class="tool-group__toggle"
              :aria-expanded="false"
              @click="toggleToolGroup(item.groupId!)"
            >
              <svg
                class="tool-group__chevron"
                width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"
              >
                <path d="M6 9l6 6 6-6" />
              </svg>
              <Loader2
                v-if="getGroupRunStatus(item.events!) === 'running'"
                :size="12"
                class="spin-icon tool-group__status tool-group__status--running"
              />
              <AlertCircle
                v-else-if="getGroupRunStatus(item.events!) === 'error'"
                :size="12"
                class="tool-group__status tool-group__status--error"
              />
              <span class="tool-group__count">
                {{ groupSummaryLabel(item.events!) }}
              </span>
            </button>
            <!-- 紧凑 chips（带工具图标） -->
            <div class="tool-group__chips">
              <span
                v-for="(chip, ci) in getGroupChips(item.events!).slice(0, CHIP_CAP)"
                :key="ci"
                class="tool-group__chip"
                :class="{ 'tool-group__chip--mono': chip.mono }"
                :title="chip.title"
              >
                <component :is="chip.icon" :size="11" class="tool-group__chip-icon" />
                <span class="tool-group__chip-text">{{ chip.text }}</span>
              </span>
              <span
                v-if="getGroupChips(item.events!).length > CHIP_CAP"
                class="tool-group__chip tool-group__chip--more"
              >
                {{ t('chat.toolChips.more', { count: getGroupChips(item.events!).length - CHIP_CAP }) }}
              </span>
            </div>
            <!-- diff 统计 chips -->
            <div v-if="getGroupDiffStats(item.events!).length > 0" class="tool-group__diffs">
              <span
                v-for="(diff, di) in getGroupDiffStats(item.events!).slice(0, DIFF_CAP)"
                :key="diff.file"
                class="tool-group__diff-chip"
                :style="{ '--chip-delay': `${di * 80}ms` }"
              >
                <span class="tool-group__diff-file">{{ diff.file }}</span>
                <span class="tool-group__diff-add">+{{ diff.add }}</span>
                <span v-if="diff.del > 0" class="tool-group__diff-del">−{{ diff.del }}</span>
              </span>
            </div>
          </div>

          <!-- 展开时：显示折叠按钮 + 逐行工具事件 -->
          <button
            v-else
            type="button"
            class="tool-group__toggle tool-group__toggle--expanded"
            :aria-expanded="true"
            @click="toggleToolGroup(item.groupId!)"
          >
            <svg
              class="tool-group__chevron tool-group__chevron--expanded"
              width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
              stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"
            >
              <path d="M6 9l6 6 6-6" />
            </svg>
            <Loader2
              v-if="getGroupRunStatus(item.events!) === 'running'"
              :size="12"
              class="spin-icon tool-group__status tool-group__status--running"
            />
            <AlertCircle
              v-else-if="getGroupRunStatus(item.events!) === 'error'"
              :size="12"
              class="tool-group__status tool-group__status--error"
            />
            <span class="tool-group__count">
              {{ groupSummaryLabel(item.events!) }}
            </span>
          </button>

          <!-- 展开面板（grid 动画）：专用卡片 + generic 工具行 + diff chips -->
          <div class="tool-group__expand-panel" :class="{ 'tool-group__expand-panel--open': !isToolGroupCollapsed(item.groupId!) }">
            <div
              class="tool-group__expand-clip"
              :ref="(el) => setGroupClipRef(item.groupId!, el)"
              @scroll.passive="handleGroupScroll(item.groupId!, $event)"
            >
              <!-- 折叠即卸载组内卡片：折叠只是 CSS 压高度时，大会话的几百张卡片仍全部挂载 -->
              <div v-if="isGroupContentMounted(item.groupId!)" class="tool-group__events">
                <template v-for="event in item.events!" :key="event.id">
                  <!-- 推理：沿用原思考块 UI，放入组内 -->
                  <ReasoningCard
                    v-if="event.type === 'reasoning'"
                    :reasoning="reasoningForEvent(event)"
                    :is-thinking="event.status === 'running'"
                  />

                  <!-- 带专用组件的工具：卡片 UI 原样渲染 -->
                  <div
                    v-else-if="event.specialComponent"
                    :key="`card-${getSpecialComponentKey(event)}`"
                    class="tool-group__card"
                    :inert="props.readonly ? true : undefined"
                  >
                    <component
                      :is="event.specialComponent"
                      :tool-call="toolOf(event)!"
                      :session-id="props.sessionId"
                      :now="toolNeedsNow(event) ? now : undefined"
                      @submit="handleToolSubmit(toolOf(event)!.id, $event)"
                      @skip="handleToolSkip(toolOf(event)!.id)"
                    />
                  </div>

                  <!-- generic 工具行 -->
                  <div v-else class="tool-row" :class="[`status-${event.status}`]">
                    <button
                      type="button"
                      class="tool-row__button"
                      :aria-expanded="expandedEvents[event.id]"
                      @click="toggleEvent(event.id)"
                    >
                      <span class="tool-row__icon-wrap">
                        <span class="tool-row__icon" :class="{ 'tool-row__icon--hidden': expandedEvents[event.id] }">
                          <Loader2 v-if="event.status === 'running'" :size="13" class="spin-icon" />
                          <X v-else-if="event.status === 'error'" :size="13" />
                          <component v-else :is="event.icon" :size="13" />
                        </span>
                        <svg
                          class="tool-row__chevron"
                          :class="{ 'tool-row__chevron--open': expandedEvents[event.id] }"
                          width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                          stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"
                        >
                          <path d="M6 9l6 6 6-6" />
                        </svg>
                      </span>
                      <span class="tool-row__label">{{ event.label }}</span>
                      <span v-if="toolTarget(event)" class="tool-row__chip" :class="{ 'tool-row__chip--mono': isMonoTool(toolOf(event)?.name) }">
                        {{ toolTarget(event) }}
                      </span>
                      <span v-if="toolDuration(event)" class="tool-row__duration">{{ toolDuration(event) }}</span>
                    </button>

                    <!-- detail panel with grid animation -->
                    <div
                      class="detail-panel"
                      :class="{ 'detail-panel--open': expandedEvents[event.id] }"
                    >
                      <div class="detail-panel__clip">
                        <template v-if="expandedEvents[event.id]">
                          <div class="detail-lines">
                            <div v-if="toolOf(event)?.input && Object.keys(toolOf(event)!.input).length" class="detail-line detail-line--code">
                              <pre class="detail-code"><code>{{ formatInput(toolOf(event)!) }}</code></pre>
                            </div>
                            <div v-if="toolOf(event)?.output" class="detail-line detail-line--code">
                              <pre class="detail-code output"><code>{{ formatOutput(toolOf(event)?.output || '') }}</code></pre>
                            </div>
                          </div>
                        </template>
                      </div>
                    </div>
                  </div>
                </template>
              </div>

              <!-- diff chips（展开时底部显示，超出上限可展开剩余） -->
              <div v-if="getGroupDiffStats(item.events!).length > 0" class="tool-group__diff-list">
                <span
                  v-for="(diff, di) in visibleGroupDiffs(item.groupId!, item.events!)"
                  :key="diff.file"
                  class="tool-group__diff-chip"
                  :style="{ '--chip-delay': `${Math.min(di, 5) * 80}ms` }"
                >
                  <span class="tool-group__diff-file">{{ diff.file }}</span>
                  <span class="tool-group__diff-add">+{{ diff.add }}</span>
                  <span v-if="diff.del > 0" class="tool-group__diff-del">−{{ diff.del }}</span>
                </span>
                <button
                  v-if="hasMoreGroupDiffs(item.groupId!, item.events!)"
                  type="button"
                  class="tool-group__more-btn"
                  @click="revealGroupDiffs(item.groupId!)"
                >
                  {{ t('chat.toolChips.more', { count: getGroupDiffStats(item.events!).length - visibleGroupDiffs(item.groupId!, item.events!).length }) }}
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- ── 单独事件（reasoning / text / special tool_call / metadata / error）── -->
        <div
          v-else
          class="timeline-event"
          :class="[`event-${item.event!.type}`, `status-${item.event!.status}`, { 'is-last': index === displayItems.length - 1 }]"
        >
          <!-- Timeline connector -->
          <div v-if="item.event!.type === 'metadata'" class="event-node">
            <div class="event-dot" :class="`status-${item.event!.status}`">
              <Loader2 v-if="item.event!.status === 'running'" :size="11" class="spin-icon" />
              <X v-else-if="item.event!.status === 'error'" :size="11" />
              <component v-else :is="item.event!.icon" :size="11" />
            </div>
            <div v-if="index < displayItems.length - 1" class="event-line"></div>
          </div>
          <div v-else class="event-spacer"></div>

          <!-- Event content -->
          <div class="event-body">
            <!-- 上下文压缩：横线 + 居中提示，运行中动效、结束后置灰 -->
            <template v-if="item.event!.type === 'compaction'">
              <CompactionDivider
                :status="item.event!.status"
                :compaction="item.event!.compaction"
              />
            </template>

            <!-- Reasoning event: 使用 ReasoningCard 复刻 soc-verify 的思考块 UI -->
            <template v-else-if="item.event!.type === 'reasoning'">
              <ReasoningCard
                :reasoning="reasoningForEvent(item.event!)"
                :is-thinking="item.event!.status === 'running'"
              />
            </template>

            <!-- Text event -->
            <template v-else-if="item.event!.type === 'text'">
              <div v-if="presentation === 'im' && imAuthorName" class="im-author-row">
                <span class="im-author-avatar">
                  <slot name="message-avatar" :message="messages[0]">
                    <Bot :size="16" />
                  </slot>
                </span>
                <span class="im-author-name">{{ imAuthorName }}</span>
                <span class="im-author-time">{{ formatMessageTime(messages[0].timestamp) }}</span>
              </div>
              <div
                v-if="isRouterAssignment(item.event!)"
                class="event-user-author"
                data-testid="timeline-user-author"
              >
                {{ t('superAgent.worker.routerAuthor') }}
              </div>
              <div
                class="event-text-content"
                :class="{ 'event-text-content--user': bubbleUserMessages && item.event!.role === 'user' }"
              >
                <MarkdownRenderer :content="item.event!.content" />
              </div>
            </template>

            <!-- Tool call event with special component -->
            <template v-else-if="item.event!.type === 'tool_call' && shouldRenderSpecialComponent(item.event!)">
              <div :inert="props.readonly ? true : undefined">
                <component
                  :is="item.event!.specialComponent"
                  :key="getSpecialComponentKey(item.event!)"
                  :tool-call="toolOf(item.event!)!"
                  :session-id="props.sessionId"
                  :now="toolNeedsNow(item.event!) ? now : undefined"
                  @submit="handleToolSubmit(toolOf(item.event!)!.id, $event)"
                  @skip="handleToolSkip(toolOf(item.event!)!.id)"
                />
              </div>
              <PermissionRequestCard
                v-if="!SELF_PERMISSION_TOOL_NAMES.has(toolOf(item.event!)!.name) && getPendingPermission(toolOf(item.event!)!.id)"
                :message-id="item.event!.messageId!"
                :tool-use-id="toolOf(item.event!)!.id"
                :tool-name="getPendingPermission(toolOf(item.event!)!.id)!.toolName"
                :input="getPendingPermission(toolOf(item.event!)!.id)!.input"
                :session-id="props.sessionId"
                :readonly="props.readonly"
              />
            </template>

            <!-- Generic tool call event (single, not in a group) -->
            <template v-else-if="item.event!.type === 'tool_call'">
              <div class="tool-row" :class="[`status-${item.event!.status}`]">
                <button
                  type="button"
                  class="tool-row__button"
                  :aria-expanded="expandedEvents[item.event!.id]"
                  @click="toggleEvent(item.event!.id)"
                >
                  <span class="tool-row__icon-wrap">
                    <span class="tool-row__icon" :class="{ 'tool-row__icon--hidden': expandedEvents[item.event!.id] }">
                      <Loader2 v-if="item.event!.status === 'running'" :size="13" class="spin-icon" />
                      <X v-else-if="item.event!.status === 'error'" :size="13" />
                      <component v-else :is="item.event!.icon" :size="13" />
                    </span>
                    <svg
                      class="tool-row__chevron"
                      :class="{ 'tool-row__chevron--open': expandedEvents[item.event!.id] }"
                      width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                      stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"
                    >
                      <path d="M6 9l6 6 6-6" />
                    </svg>
                  </span>
                  <span class="tool-row__label">{{ item.event!.label }}</span>
                  <span v-if="toolTarget(item.event!)" class="tool-row__chip" :class="{ 'tool-row__chip--mono': isMonoTool(toolOf(item.event!)?.name) }">
                    {{ toolTarget(item.event!) }}
                  </span>
                  <span v-if="toolDuration(item.event!)" class="tool-row__duration">{{ toolDuration(item.event!) }}</span>
                </button>

                <div class="detail-panel" :class="{ 'detail-panel--open': expandedEvents[item.event!.id] }">
                  <div class="detail-panel__clip">
                    <template v-if="expandedEvents[item.event!.id]">
                      <div class="detail-lines">
                        <div v-if="toolOf(item.event!)?.input && Object.keys(toolOf(item.event!)!.input).length" class="detail-line detail-line--code">
                          <pre class="detail-code"><code>{{ formatInput(toolOf(item.event!)!) }}</code></pre>
                        </div>
                        <div v-if="toolOf(item.event!)?.output" class="detail-line detail-line--code">
                          <pre class="detail-code output"><code>{{ formatOutput(toolOf(item.event!)?.output || '') }}</code></pre>
                        </div>
                      </div>
                    </template>
                  </div>
                </div>

                <PermissionRequestCard
                  v-if="toolOf(item.event!) && getPendingPermission(toolOf(item.event!)!.id)"
                  :message-id="item.event!.messageId!"
                  :tool-use-id="toolOf(item.event!)!.id"
                  :tool-name="getPendingPermission(toolOf(item.event!)!.id)!.toolName"
                  :input="getPendingPermission(toolOf(item.event!)!.id)!.input"
                  :session-id="props.sessionId"
                  :readonly="props.readonly"
                />
              </div>
            </template>

            <!-- Metadata event -->
            <template v-else-if="item.event!.type === 'metadata'">
              <div class="event-meta">
                <span v-if="item.event!.metadata?.model" class="meta-tag">{{ item.event!.metadata.model }}</span>
                <span v-if="item.event!.metadata?.inputTokens" class="meta-tag">↑{{ item.event!.metadata.inputTokens }}</span>
                <span v-if="item.event!.metadata?.outputTokens" class="meta-tag">↓{{ item.event!.metadata.outputTokens }}</span>
                <span v-if="item.event!.metadata?.duration" class="meta-tag">{{ formatDurationMs(item.event!.metadata.duration) }}</span>
              </div>
            </template>

            <!-- Error event -->
            <template v-else-if="item.event!.type === 'error' && item.event!.classifiedError">
              <ErrorCard
                :error="item.event!.classifiedError"
                :readonly="props.readonly"
                @retry="handleRetry"
                @dismiss="handleDismissError"
              />
            </template>

            <!-- pi 扩展对话框：会话级的一次提问，没有 toolCall 可挂，只能自己成一条 (#54) -->
            <template v-else-if="item.event!.type === 'extension_dialog' && item.event!.dialog">
              <ExtensionDialogCard :dialog="item.event!.dialog" :inert="props.readonly ? true : undefined" />
            </template>
          </div>
        </div>
      </template>

      <!-- Engine 内部重试中提示：429/529/上游超时等错误时 engine 自动重试。
           retryState 会一直保留到真实 assistant 输出到达，因此这里不再只在退避
           倒计时内显示 —— 长请求重试一次要等数分钟，倒计时归零后如果退回通用
           「回复中」，用户仍然无法得知引擎正在重试第几次。 -->
      <EngineRetryNotice
        v-if="engineRetryState"
        :state="engineRetryState"
        :seconds="engineRetrySeconds"
        :title="engineRetryTitle"
      />

      <div v-else-if="showActivityIndicator" class="timeline-waiting">
        <LoadingState :labels="activityLabels" :start-time="turnStartMs" />
      </div>

    </div>

    <!-- 用时汇总条：复用 TurnSummaryBar 组件（IM 展示模式不显示 token/模型统计） -->
    <TurnSummaryBar
      v-if="!isIm"
      :metadata="finalMetadata"
      :reasoning-duration-ms="reasoningDurationMs"
      :loading="overallStatus === 'running'"
      :total-duration-ms="totalElapsedMs"
      class="timeline-turn-summary"
    />
  </div>
</template>

<script setup lang="ts">
import type { Message, ToolCall, ReasoningBlock } from '@/types'
import { ErrorCategory } from '@/types'
import type { Component } from 'vue'
import { computed, markRaw, nextTick, onMounted, onUnmounted, reactive, watch, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { hasToolComponent, resolveToolComponent, PROMOTED_TOOL_NAMES } from '@/components/chat/tools/index'
import { unwrapExtraToolCall } from '@/components/chat/tools/unwrapExtraTool'
import PermissionRequestCard from './tools/PermissionRequestCard.vue'
import ExtensionDialogCard from './tools/ExtensionDialogCard.vue'
import { type ExtensionDialog } from '@/services/extensionDialogService'
import MarkdownRenderer from '../common/MarkdownRenderer.vue'
import ErrorCard from '../common/ErrorCard.vue'
import TurnSummaryBar from './TurnSummaryBar.vue'
import AgentTimelineHeader from './AgentTimelineHeader.vue'
import EngineRetryNotice from './EngineRetryNotice.vue'
import CompactionDivider from './CompactionDivider.vue'
import LoadingState from './LoadingState.vue'
import { useActivityLabels } from '@/composables/useTurnActivity'
import ReasoningCard from './ReasoningCard.vue'
import { formatDurationMs } from '@/utils/formatDuration'
import { extractEditParts } from '@/lib/editInput'
import { errorHandler } from '@/services/errorHandler'
import { useChatSessionStore } from '@/stores/chatSession'
import { useTurnStore } from '@/stores/turn'
import { Bot, Loader2, X, AlertCircle } from 'lucide-vue-next'
import {
  createTimelineEventsBuilder,
  getFinalMetadataMessageId,
  type TimelineEvent,
} from './timelineEvents'

const TASK_LIST_ONLY_TOOL_NAMES = new Set(['TaskList', 'TaskCreate', 'TaskUpdate'])
// 这些工具的特殊组件本身就是权限交互 UI（emit submit/skip，并把合并后的
// updatedInput 交给 store.allowPermission）。若再叠加 PermissionRequestCard，
// 既会重复显示操作按钮，又会把原始 input（如 AskUserQuestion 的 questions
// 数组）以 JSON 形式泄露到卡片下方，且 Allow 按钮会以不带 answers 的原始
// input 提交，破坏问答流程。
const SELF_PERMISSION_TOOL_NAMES = new Set(['AskUserQuestion'])

const emit = defineEmits<{
  toolSubmit: [toolId: string, updatedInput: Record<string, unknown>]
  toolSkip: [toolId: string]
}>()

function handleToolSubmit(toolId: string, updatedInput: Record<string, unknown>) {
  emit('toolSubmit', toolId, updatedInput)
}

function handleToolSkip(toolId: string) {
  emit('toolSkip', toolId)
}

const props = defineProps<{
  messages: Message[]
  loading?: boolean
  /**
   * 渲染模式：
   * - `design`：文本内容中的设计专用 XML 标签（od-card / next-steps / question-form）
   *   会被剥离，不在此组件渲染；由外层 DesignBlocks 组件负责展示。
   * - 不传：原样渲染所有文本内容。
   */
  mode?: 'design'
  /**
   * 本组消息名下要渲染的扩展对话框，由 MessageList 按会话与消息分组分配。
   *
   * 组件不能自己读全局 service：会话里每条 assistant 消息都挂一个 AgentTimeline，
   * 各实例都读全量、都把自己没放下的卡片追加到末尾，别的分组的卡片就会在本组
   * 重复出现 (#54)。
   */
  dialogs?: ExtensionDialog[]
  /** 本条时间线所属会话；嵌入式面板里它不是 currentSessionId。 */
  sessionId?: string
  /**
   * 回合发起时刻（epoch ms，即触发本轮的用户消息 timestamp）。
   * 常驻活动指示器以此为计时起点，跨阶段连续累加、切页重建不归零；
   * 不传则回退到本组最近活动时刻。
   */
  turnStartTime?: number
  /** 只读镜像（观察面板）：授权、错误重试与特殊工具卡的应答入口都不生效。 */
  readonly?: boolean
  /**
   * 展示模式（只减展示面，不换渲染器）：
   * - `im` = Super Agent Router 的气泡流 —— 只留正文与错误，剥掉推理、工具事件、
   *   模型/token 统计与汇总条，并摘掉 Router 与宿主之间的建单协议块。
   * - `im-rich` = 队友 DM 的气泡流 —— 保留工具与权限卡，只把正文换成气泡外观
   *   （DM 是执行面，工具问答不能消失）；推理过程与作者信息不进气泡流。
   */
  presentation?: 'im' | 'im-rich'
  /**
   * IM 模式下助手作者名。单助手宿主（Router / 队友 DM）直接传入；
   * 频道这类多作者消息仍按消息 metadata.authorName 逐条取。
   */
  assistantAuthorName?: string
  /**
   * 观察面板（Worker 只读镜像）把 Router 发来的任务消息按用户气泡展示。
   * 主聊天只把助手消息交给 AgentTimeline，这个开关不会影响普通会话。
   */
  bubbleUserMessages?: boolean
}>()

const isIm = computed(() => props.presentation === 'im' || props.presentation === 'im-rich')
const imAuthorName = computed(
  () => props.messages[0]?.metadata?.authorName || props.assistantAuthorName || '',
)

/**
 * 观察面板里只有会话的第一条用户消息是 Router 派工；后续接管消息是真人输入，
 * 不能再标成 Router。
 */
function isRouterAssignment(event: TimelineEvent): boolean {
  return (
    props.bubbleUserMessages === true &&
    event.role === 'user' &&
    event.messageId !== undefined &&
    event.messageId === props.messages[0]?.id
  )
}

const expandedEvents = reactive<Record<string, boolean>>({})

const sessionStore = useChatSessionStore()
const turnStore = useTurnStore()
const { t } = useI18n()

function formatMessageTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function getPendingPermission(toolUseId: string) {
  return turnStore.getPendingPermissionForToolUse(toolUseId, props.sessionId)
}

/**
 * 生图工具被 Claude Code 引擎包在 ExecuteExtraTool 里（ToolSearch 延迟加载）：
 * 渲染前统一还原成生图工具本身，折叠分组、卡片解析与卡片入参才能命中。
 * 只克隆带 toolCalls 的消息，其余消息保持原引用。详见 unwrapExtraTool。
 */
const normalizedMessages = computed(() =>
  props.messages.map(msg =>
    msg.toolCalls?.length
      ? { ...msg, toolCalls: msg.toolCalls.map(unwrapExtraToolCall) }
      : msg,
  ),
)

/**
 * toolCall 本体从当前 messages 解析，而不是塞进缓存的 TimelineEvent。
 *
 * turn store 补 input/output 一律是「换对象」，缓存若持有旧引用，键不变的期间卡片
 * 就永远看不到新值（Bash 的 command 曾因此直到工具结束才出现）。缓存只保留身份，
 * 渲染时读这份响应式索引，任何一次替换都会把新对象送进卡片。
 */
const toolCallsById = computed(() => {
  const map = new Map<string, ToolCall>()
  for (const msg of normalizedMessages.value) {
    for (const tool of msg.toolCalls || []) map.set(`${msg.id}:${tool.id}`, tool)
  }
  return map
})

function toolOf(event: TimelineEvent): ToolCall | undefined {
  if (!event.toolCallId) return undefined
  return toolCallsById.value.get(`${event.messageId ?? ''}:${event.toolCallId}`)
}

function toolTarget(event: TimelineEvent): string {
  const tool = toolOf(event)
  return tool ? getToolTarget(tool) : ''
}

function toolDuration(event: TimelineEvent): string | null {
  const tool = toolOf(event)
  return tool ? getToolDuration(tool) : null
}

/** 只有会在标题里显示耗时的卡片需要 now；传给未声明该 prop 的组件会落到根 DOM 上 */
function toolNeedsNow(event: TimelineEvent): boolean {
  const name = toolOf(event)?.name
  return name === 'Bash' || name === 'TaskOutput'
}

function handleRetry() {
  turnStore.retryLastMessage()
}

function handleDismissError() {
  const sid = sessionStore.currentSessionId
  if (sid) errorHandler.clearInlineError(sid)
}

function getToolLabel(tool: string): string {
  const map: Record<string, string> = {
    Bash: t('timeline.tools.bash'),
    Read: t('timeline.tools.read'),
    FileRead: t('timeline.tools.read'),
    Write: t('timeline.tools.write'),
    FileWrite: t('timeline.tools.write'),
    Edit: t('timeline.tools.edit'),
    FileEdit: t('timeline.tools.edit'),
    MultiEdit: t('timeline.tools.multiEdit'),
    Glob: t('timeline.tools.glob'),
    Grep: t('timeline.tools.grep'),
    Agent: t('timeline.tools.agent'),
    Skill: t('timeline.tools.skill'),
    WebFetch: t('timeline.tools.webFetch'),
    WebSearch: t('timeline.tools.webSearch'),
    CodebaseSearch: t('timeline.tools.codebaseSearch'),
    TodoWrite: t('timeline.tools.updateTasks'),
    TaskCreate: t('timeline.tools.createTask'),
    TaskUpdate: t('timeline.tools.updateTask'),
    TaskList: t('timeline.tools.listTasks'),
  }
  return map[tool] || tool
}

// Keyed by tool NAME (not id): the same Vue component is reused across
// every tool_use of the same name, so resolving once is sufficient and
// guarantees real-time card rendering for subsequent calls during streaming.
const specialComponents = reactive<Record<string, Component>>({})
const loadingSpecialComponents = new Set<string>()
const specialToolNames = computed(() => {
  const names = new Set<string>()
  for (const msg of normalizedMessages.value) {
    for (const tool of msg.toolCalls || []) {
      if (hasToolComponent(tool.name)) names.add(tool.name)
    }
  }
  return Array.from(names).sort().join(',')
})

async function loadSpecialComponentByName(toolName: string) {
  if (!hasToolComponent(toolName) || specialComponents[toolName] || loadingSpecialComponents.has(toolName)) return
  loadingSpecialComponents.add(toolName)
  try {
    const comp = await resolveToolComponent(toolName)
    if (comp) specialComponents[toolName] = markRaw(comp)
  } catch (err) {
    // dev server 重启、HMR 断连时动态 import 会失败。不能在这里抛出去：
    // 否则是未捕获 rejection，而且 loading 标记清不掉，这张卡会永久停在 generic 形态。
    // 清掉标记后，下一次 tool 事件（或重挂载）会重新尝试加载。
    console.warn(`[AgentTimeline] Failed to load tool card for "${toolName}"`, err)
  } finally {
    loadingSpecialComponents.delete(toolName)
  }
}

function loadVisibleSpecialComponents() {
  for (const msg of normalizedMessages.value) {
    for (const tool of msg.toolCalls || []) {
      loadSpecialComponentByName(tool.name)
    }
  }
}

onMounted(loadVisibleSpecialComponents)

// Trigger only when the set of tool names changes (cheap string compare).
// Per-name resolution covers every tool.id automatically.
watch(specialToolNames, loadVisibleSpecialComponents)

// ========== 优化2: timelineEvents计算缓存 ==========
const timelineEventsBuilder = createTimelineEventsBuilder(() => ({
  messages: normalizedMessages.value,
  dialogs: props.dialogs,
  mode: props.mode,
  presentation: props.presentation,
  loading: props.loading,
  specialComponents,
  getToolLabel,
  translate: (key: string) => t(key) as string,
}))


const timelineEvents = computed<TimelineEvent[]>(() => {
  // 显式访问 specialComponents，建立响应式依赖
  // 这样当特殊组件异步加载完成后，computed 会自动重新计算
  const _componentDeps = Object.keys(specialComponents).join(',')
  void _componentDeps
  return timelineEventsBuilder.build()
})

const visibleTimelineEvents = computed<TimelineEvent[]>(() => {
  // IM 展示模式只留正文与错误：推理、工具、元数据事件都不进气泡流。
  // 收敛在这一个过滤点，模板里的工具分组/单行卡/特殊卡自然都不再产出。
  if (props.presentation === 'im') {
    return timelineEvents.value.filter(
      (event) => event.type === 'text' || event.type === 'error',
    )
  }
  // im-rich（队友 DM）：保留工具与权限卡，但推理过程与模型 / token / 用时汇总不进气泡流。
  // 压缩提示条同理 —— 它是过程提示，不属于问答正文。
  if (props.presentation === 'im-rich') {
    return timelineEvents.value.filter(
      (event) => event.type !== 'metadata' && event.type !== 'reasoning' && event.type !== 'compaction',
    )
  }
  return timelineEvents.value.filter((event) => {
    if (event.type !== 'tool_call') return true
    const tool = toolOf(event)
    if (!tool) return true
    return !TASK_LIST_ONLY_TOOL_NAMES.has(tool.name)
  })
})

// ── 将连续的「推理 + 工具调用」合成可折叠的步骤组 ──
// 一段文本答复之间的所有推理与工具调用构成一次 agent 循环，折叠后只占一行摘要；
// 展开才按时序看过程。推理不再当成分组边界 —— 否则「思考→调工具→思考」必然
// 断成 N 个工具组 + N 个推理卡交替，把主聊天界面撑成两倍长。
// 专用卡片工具（Bash/Read/Edit 等）同样参与折叠：卡片 UI 原样渲染在组内。
// 排除两类必须始终可见的工具：交互式问答（自身即权限 UI）与挂起中的权限请求。
interface DisplayItem {
  type: 'single' | 'tool-group'
  event?: TimelineEvent
  events?: TimelineEvent[]
  groupId?: string
}

// 折叠摘要行中聚合 chips / diff chips 的展示上限
const CHIP_CAP = 5
const DIFF_CAP = 4

function isGroupableEvent(event: TimelineEvent): boolean {
  if (event.type === 'reasoning') return true
  if (event.type !== 'tool_call') return false
  const tool = toolOf(event)
  if (!tool) return false
  if (SELF_PERMISSION_TOOL_NAMES.has(tool.name)) return false
  if (PROMOTED_TOOL_NAMES.has(tool.name)) return false
  return !getPendingPermission(tool.id)
}

const displayItems = computed<DisplayItem[]>(() => {
  const items: DisplayItem[] = []
  let run: TimelineEvent[] = []

  const flushRun = () => {
    if (run.length === 0) return
    // 只含推理的 run（思考后直接出文、或接着是交互卡片）不成组：
    // ReasoningCard 本身就是一行，再包一层折叠是倒退。
    const hasTool = run.some(e => e.type === 'tool_call')
    // ≥2 个连续事件、或带专用卡片的单个工具 → 折叠组；
    // 单个 generic 工具保持独立行（行本身就是紧凑形态）
    if (hasTool && (run.length >= 2 || run.some(e => !!e.specialComponent))) {
      items.push({ type: 'tool-group', events: run, groupId: `tool-group-${run[0].id}` })
    } else {
      for (const event of run) items.push({ type: 'single', event })
    }
    run = []
  }

  for (const event of visibleTimelineEvents.value) {
    if (isGroupableEvent(event)) {
      run.push(event)
    } else {
      flushRun()
      items.push({ type: 'single', event })
    }
  }
  flushRun()

  return items
})

// ── 工具组折叠状态 ──
// 手动操作优先。自动规则：
// - 回合进行中只强制展开「末尾那个组」—— 它是唯一还会继续追加事件的循环；
//   后面已经出现文本/卡片的组已经收口，不可能再长大，按正常规则折叠。
//   若回合进行中一律展开，一段「推理→调工具→文本→推理→调工具」的长回合会把
//   每一段循环都全程铺开，正文被一路往下推。
// - 组内仍有 running/pending 事件时保持展开（即使不是末尾组），避免工具返回与
//   下一次调用之间的间隙把它压成一行。
// - 回合结束后全部收起并保持（sticky）：历史轮次只留一行摘要，想看过程再点开。
const manualToolGroupCollapse = reactive<Record<string, boolean>>({})
const autoCollapsedGroups = reactive<Record<string, boolean>>({})
// diff chips 超出 DIFF_CAP 后点击 "+N more" 展开剩余
const revealedDiffGroups = reactive<Record<string, boolean>>({})

watch([displayItems, () => props.loading], () => {
  if (props.loading) return
  for (const item of displayItems.value) {
    if (item.type !== 'tool-group') continue
    const hasActive = item.events!.some(e => e.status === 'running' || e.status === 'pending')
    if (!hasActive) autoCollapsedGroups[item.groupId!] = true
  }
}, { immediate: true })

// 末尾组 = 唯一还可能被追加事件的组；它之后一旦出现文本/卡片/下一个组，本组就收口了
const trailingGroupId = computed(() => {
  const items = displayItems.value
  const last = items[items.length - 1]
  return last?.type === 'tool-group' ? last.groupId : undefined
})

function isToolGroupCollapsed(groupId: string): boolean {
  if (manualToolGroupCollapse[groupId] !== undefined) return manualToolGroupCollapse[groupId]
  if (autoCollapsedGroups[groupId]) return true
  if (props.loading && groupId === trailingGroupId.value) return false
  const events = displayItems.value.find(item => item.groupId === groupId)?.events
  return !events?.some(e => e.status === 'running' || e.status === 'pending')
}

function toggleToolGroup(groupId: string) {
  const collapsed = !isToolGroupCollapsed(groupId)
  manualToolGroupCollapse[groupId] = collapsed
  if (collapsed) return
  // 手动展开时直接看到最新的事件（展开动画后限高生效，需要等一帧再滚）
  groupPinnedToBottom.set(groupId, true)
  nextTick(() => pinGroupToBottom(groupId))
}

// ── 折叠组的卡片挂载 ──
// 折叠的组不渲染组内卡片（一个大会话可有几十个折叠组、几百张卡片）。收起有高度
// 过渡动画，动画期间保留卡片，结束后再卸载。
const GROUP_COLLAPSE_ANIMATION_MS = 300
const collapsingGroups = reactive(new Set<string>())

function isGroupContentMounted(groupId: string): boolean {
  return !isToolGroupCollapsed(groupId) || collapsingGroups.has(groupId)
}

watch(
  () => Object.fromEntries(
    displayItems.value
      .filter(item => item.type === 'tool-group')
      .map(item => [item.groupId!, isToolGroupCollapsed(item.groupId!)]),
  ),
  (collapsedNow, collapsedBefore) => {
    for (const [groupId, collapsed] of Object.entries(collapsedNow)) {
      if (!collapsed || collapsedBefore?.[groupId] !== false || collapsingGroups.has(groupId)) continue
      collapsingGroups.add(groupId)
      setTimeout(() => collapsingGroups.delete(groupId), GROUP_COLLAPSE_ANIMATION_MS)
    }
  },
)

// ── 展开组内部滚动跟随 ──
// 展开组限高后自身滚动；流式期间新事件追加到底部，用户没主动往上翻时滚动条
// 必须跟着最新内容走（与 MessageList 贴底判定同口径），否则要手动滚轮才能看到。
const GROUP_SCROLL_BOTTOM_THRESHOLD = 24
const groupClipEls = new Map<string, HTMLElement>()
const groupPinnedToBottom = new Map<string, boolean>()

function setGroupClipRef(groupId: string, el: unknown) {
  if (el instanceof HTMLElement) {
    groupClipEls.set(groupId, el)
  } else {
    groupClipEls.delete(groupId)
    groupPinnedToBottom.delete(groupId)
  }
}

function isGroupNearBottom(el: HTMLElement): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight < GROUP_SCROLL_BOTTOM_THRESHOLD
}

function handleGroupScroll(groupId: string, event: Event) {
  const el = event.target as HTMLElement
  groupPinnedToBottom.set(groupId, isGroupNearBottom(el))
}

function pinGroupToBottom(groupId: string) {
  const el = groupClipEls.get(groupId)
  if (!el) return
  el.scrollTop = el.scrollHeight
  groupPinnedToBottom.set(groupId, true)
}

// displayItems 覆盖新事件与推理文本增长；toolCallsById 覆盖组内卡片（如 Bash）
// 流式追加 output 时的高度增长 —— 这两类都不改变组本身的结构键。
watch([displayItems, toolCallsById], () => {
  for (const item of displayItems.value) {
    if (item.type !== 'tool-group') continue
    const groupId = item.groupId!
    if (isToolGroupCollapsed(groupId)) continue
    if (groupPinnedToBottom.get(groupId) === false) continue
    pinGroupToBottom(groupId)
  }
}, { flush: 'post' })

function getGroupRunStatus(events: TimelineEvent[]): 'running' | 'error' | 'completed' {
  if (events.some(e => e.status === 'running' || e.status === 'pending')) return 'running'
  if (events.some(e => e.status === 'error')) return 'error'
  return 'completed'
}

function visibleGroupDiffs(groupId: string, events: TimelineEvent[]): DiffStat[] {
  const stats = getGroupDiffStats(events)
  return revealedDiffGroups[groupId] ? stats : stats.slice(0, DIFF_CAP)
}

function hasMoreGroupDiffs(groupId: string, events: TimelineEvent[]): boolean {
  return !revealedDiffGroups[groupId] && getGroupDiffStats(events).length > DIFF_CAP
}

function revealGroupDiffs(groupId: string) {
  revealedDiffGroups[groupId] = true
}

// ── 工具组摘要信息 ──
function isMonoTool(toolName?: string): boolean {
  return ['Bash', 'Write', 'FileWrite', 'Edit', 'FileEdit', 'MultiEdit', 'Read', 'FileRead'].includes(toolName || '')
}

/**
 * 折叠摘要行的计数文案：整段循环里既有推理又有工具，只报工具数会把思考藏掉，
 * 只报推理数又看不出干了多少活，两个都给。
 */
function groupSummaryLabel(events: TimelineEvent[]): string {
  const tools = events.filter(e => e.type === 'tool_call').length
  const reasonings = events.filter(e => e.type === 'reasoning').length
  if (reasonings === 0) return t('chat.toolChips.toolCalls', { count: tools })
  return t('chat.toolChips.stepSummary', { reasoning: reasonings, tools })
}

/**
 * 摘要行 chips：同一工具重复调用聚合成 `工具名 ×N`。
 * 整段循环动辄十几步，逐个列目标会换行成两三行，反而比折叠前更吵；
 * 只调一次的工具仍显示目标（文件名 / 命令），信息量不变。
 */
function getGroupChips(events: TimelineEvent[]): { text: string; mono: boolean; icon: Component; title: string }[] {
  const chips: { text: string; mono: boolean; icon: Component; title: string; count: number; label: string }[] = []
  for (const e of events) {
    if (e.type !== 'tool_call') continue
    const target = toolTarget(e)
    const existing = chips.find(c => c.label === e.label)
    if (existing) {
      existing.count += 1
      existing.text = t('chat.toolChips.toolNameCount', { name: e.label, count: existing.count })
      existing.mono = false
      continue
    }
    chips.push({
      text: target || e.label,
      mono: isMonoTool(toolOf(e)?.name),
      icon: e.icon,
      title: target || e.label,
      count: 1,
      label: e.label,
    })
  }
  return chips
}

interface DiffStat {
  file: string
  add: number
  del: number
}

function getGroupDiffStats(events: TimelineEvent[]): DiffStat[] {
  const stats: DiffStat[] = []
  for (const e of events) {
    const tool = toolOf(e)
    if (!tool) continue
    const input = tool.input || {}
    if (!['Edit', 'FileEdit', 'MultiEdit', 'Write', 'FileWrite'].includes(tool.name)) continue
    // pi 流式写入时 path 参数排在 content 之后，闭合引号要到生成末尾才出现；
    // 未到达前用「写入中」占位，路径闭合后节流刷新会自动换成真实文件名
    const file = (input.file_path || input.path || '').toString().replace(/\\/g, '/').split('/').pop() || t('chat.toolChips.writingFile')
    let add = 0
    let del = 0
    if (input.old_string && input.new_string) {
      del = String(input.old_string).split('\n').filter(l => l.trim()).length
      add = String(input.new_string).split('\n').filter(l => l.trim()).length
    } else if (input.content) {
      add = String(input.content).split('\n').filter(l => l.trim()).length
    } else if (input.edits && Array.isArray(input.edits)) {
      // 批量编辑：Claude MultiEdit 元素用 old_string/new_string，pi 用 oldText/newText —— 同一份归一化
      for (const part of extractEditParts(input)) {
        if (part.old && part.new) {
          del += String(part.old).split('\n').filter(l => l.trim()).length
          add += String(part.new).split('\n').filter(l => l.trim()).length
        }
      }
    }
    const existing = stats.find(s => s.file === file)
    if (existing) {
      existing.add += add
      existing.del += del
    } else {
      stats.push({ file, add, del })
    }
  }
  // 展示上限由调用方（DIFF_CAP + "+N more" 按钮）控制，这里返回全量
  return stats
}

const overallStatus = computed(() => {
  const lastMsg = props.messages[props.messages.length - 1]
  // loading 是权威的运行中信号。子代理转录经 JSONL 解析后每条 assistant 消息都带
  // metadata（model/tokens），不能再用 !lastMsg.metadata 判断是否流式结束，
  // 否则子代理运行期间会被误判为已完成（面板 hero 显示运行中、时间线却显示完成）。
  const isStreaming = props.loading && !!lastMsg
  if (isStreaming) return 'running'
  if (timelineEvents.value.some(e => e.status === 'running' || e.status === 'pending')) return 'running'
  // 回合级失败只认 type==='error'（由 msg.metadata.error 投影而来）。
  // 工具事件的 status==='error' 抄的是 tool_result.is_error，是单次调用的历史痕迹：
  // LLM 报错后重试成功是常态，收口时不会回改它 —— 拿它判整轮，成功交付的任务会永久挂红。
  if (timelineEvents.value.some(e => e.type === 'error')) return 'error'
  return 'completed'
})

// ── 常驻活动指示器 ──
// 回合在跑就一直挂在时间线末尾，覆盖推理 / 出文 / 工具执行 / 等下一轮全部阶段。
//
// 这里此前只认「工具跑完后的空闲间隙」，把 running 工具排除在外，理由是
// 「工具已有自身视觉指示」。但那个 12px spinner 混在「N 个工具调用」摘要行里
// 几乎看不出在动，一条跑两分钟的命令会让整条时间线静止，被读成任务已经结束。
const showActivityIndicator = computed(() => {
  if (!props.loading) return false
  // 重试卡本身就是当前状态（倒计时归零后仍在重试），不要退回通用轮询行
  if (engineRetryState.value) return false
  // 压缩中：压缩提示条自己带转圈动效，再叠一条「回复中」是同一状态说两遍
  if (timelineEvents.value.some(e => e.type === 'compaction' && e.status === 'running')) return false
  // 无任何可见内容时属于「等待首个 token」，由 MessageList 的占位行负责
  if (!hasVisibleContent.value) return false
  // 卡在用户裁决上时不能说「进行中」—— 权限卡 / 扩展对话框才是此刻的承重 UI
  if (isAwaitingUser.value) return false
  return true
})

const hasVisibleContent = computed(() =>
  props.messages.some(m =>
    (m.content?.trim() ?? '') !== '' ||
    (m.reasoning?.content?.trim() ?? '') !== '' ||
    (m.toolCalls?.length ?? 0) > 0 ||
    // 压缩提示条也算内容：压缩期间时间线只显示它，活动指示行不必再补一条
    (m.timelineEvents?.some(e => e.type === 'compaction') ?? false),
  ),
)

const isAwaitingUser = computed(() => {
  for (const m of props.messages) {
    for (const tc of m.toolCalls || []) {
      if (getPendingPermission(tc.id)) return true
    }
  }
  return (props.dialogs || []).some(d => d.state === 'pending')
})

const activityLabels = useActivityLabels()

// ── Engine 内部重试状态检测 ──
// 当 engine 在 API 调用期间遇到 429/529 等错误并自动重试时，
// 通过 SystemAPIErrorMessage 将 retryState 写入助手消息的 metadata。
// 这里读取该状态，展示"正在重连 (attempt/maxRetries)"提示。
const engineRetryState = computed(() => {
  // retryState 是 turn 级瞬态，只在 turn 进行中（loading）才有意义。
  // 前端 auto-retry 会保留带内容的失败助手消息，其 metadata.retryState 可能
  // 残留；若不加 loading 守卫，已完成的会话会因历史消息上的残留状态
  // 永久显示"正在回复"等待指示。
  if (!props.loading) return null
  const msgs = props.messages
  // 只认当前 turn 的助手消息（组内最后一条 assistant）。更早消息上的
  // retryState 属于已结算的旧 turn，一律忽略，避免旧重试状态在
  // 续跑的新 turn 里伪装成"正在重连/正在回复"。
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]
    if (m.role === 'assistant') return m.metadata?.retryState ?? null
  }
  return null
})

const engineRetrySeconds = computed(() => {
  if (!engineRetryState.value) return 0
  return Math.max(0, Math.ceil((engineRetryState.value.startedAt + engineRetryState.value.delayMs - now.value) / 1000))
})

// 标题走 i18n；store 侧的 errorTitle 是中文兜底，不能直接渲染（会漏翻英文）。
// 无 HTTP 状态的连接类失败（如 `Request timed out`）在引擎里报成 unknown，
// 由 store 归一为 TIMEOUT，这里显示「上游超时」。
const ENGINE_RETRY_TITLE_KEY: Partial<Record<ErrorCategory, string>> = {
  [ErrorCategory.RATE_LIMIT]: 'errors.rateLimit',
  [ErrorCategory.TIMEOUT]: 'errors.upstreamTimeout',
  [ErrorCategory.NETWORK_ERROR]: 'errors.networkError',
  [ErrorCategory.AUTH_ERROR]: 'errors.authError',
}

const engineRetryTitle = computed(() => {
  const state = engineRetryState.value
  if (!state) return ''
  return t(ENGINE_RETRY_TITLE_KEY[state.errorCategory] ?? 'errors.serverError')
})

// ========== 优化3: 使用更轻量的监听替代deep watch ==========
// 只监听reasoning事件的状态变化，不监听整个timelineEvents数组
const lastEventCount = ref(0)

watch(() => timelineEvents.value.length, (newLength, oldLength) => {
  const events = timelineEvents.value

  // 只处理新添加的事件
  if (newLength > oldLength) {
    for (let i = oldLength; i < newLength; i++) {
      const event = events[i]
      if (event.type === 'reasoning') {
        expandedEvents[event.id] = event.status === 'running'
      }
    }
  }

  // 检查已有事件的状态变化
  const reasoningEvents = events.filter(e => e.type === 'reasoning')
  for (const event of reasoningEvents) {
    const currentExpanded = expandedEvents[event.id]
    // 如果事件正在运行，默认展开；如果已完成且之前是自动展开的，可以折叠
    if (event.status === 'running' && currentExpanded === undefined) {
      expandedEvents[event.id] = true
    }
  }

  lastEventCount.value = newLength
})

const statusLabel = computed(() => {
  if (overallStatus.value === 'running') {
    const running = timelineEvents.value.find(e => e.status === 'running')
    if (running) return running.label
    const lastMsg = props.messages[props.messages.length - 1]
    if (lastMsg?.toolCalls?.some(tc => tc.status === 'running')) return t('timeline.working')
    return t('timeline.responding')
  }
  if (overallStatus.value === 'error') return t('timeline.error')
  return t('timeline.done')
})

// ========== 用时计时器 ==========
const now = ref(Date.now())
let timerInterval: ReturnType<typeof setInterval> | null = null

watch(overallStatus, (status) => {
  if (status === 'running') {
    if (!timerInterval) {
      timerInterval = setInterval(() => {
        now.value = Date.now()
      }, 1000)
    }
  } else {
    if (timerInterval) {
      clearInterval(timerInterval)
      timerInterval = null
    }
  }
}, { immediate: true })

onUnmounted(() => {
  if (timerInterval) {
    clearInterval(timerInterval)
    timerInterval = null
  }
})

/**
 * 回合起点：本组第一条 assistant 消息与触发它的用户消息，取更早的那个。
 *
 * 更早者胜出是因为两者各有盲区：引擎冷启动期间助手消息还没建（用户消息更早），
 * 而历史分组拿到的是全会话最后一条用户消息的时刻（比本组晚，不能用）。
 */
const turnStartMs = computed(() => {
  const groupStart = props.messages[0]?.timestamp || 0
  const promptStart = props.turnStartTime || 0
  if (groupStart && promptStart) return Math.min(groupStart, promptStart)
  return groupStart || promptStart || Date.now()
})

/**
 * 本组最晚的一次活动落点：每段 result 的收口时刻（timestamp + duration）、
 * 推理结束、工具返回、时间线事件时间戳里取最大。全部是持久化在消息上的值，
 * 重新载入历史会话后算出来的数与当场看到的一致。
 */
const settledEndMs = computed(() => {
  let end = 0
  for (const m of props.messages) {
    if (m.timestamp && m.metadata?.duration) end = Math.max(end, m.timestamp + m.metadata.duration)
    if (m.reasoning?.endTime && m.reasoning.endTime > end) end = m.reasoning.endTime
    for (const tc of m.toolCalls || []) {
      if (tc.endTime && tc.endTime > end) end = tc.endTime
    }
    for (const ev of m.timelineEvents || []) {
      if (ev.timestamp > end) end = ev.timestamp
    }
  }
  return end
})

// 总用时：运行中与收口必须用同一把尺子。
//
// 引擎在长任务里会分多段 result —— 后台任务通知、排队消息投递都会切出一段，
// 每段 metadata.duration 只覆盖它自己那十几秒。此前收口直接取最后一段的 duration，
// 于是跑了近 40 分钟的任务在结算瞬间从 39m 跳成 17.9s，还小于同一张卡上的
// 「思考中 24m 08s」，自相矛盾。改为按回合锚点算整段跨度。
const totalElapsedMs = computed(() => {
  const start = turnStartMs.value
  if (overallStatus.value === 'running') return Math.max(0, now.value - start)
  if (settledEndMs.value > start) return settledEndMs.value - start
  const finalMsg = props.messages.find(m => m.id === getFinalMetadataMessageId(props.messages))
  return finalMsg?.metadata?.duration || 0
})

// 运行中与收口用同一档位：秒表样式在收口瞬间会跳成另一种格式，且超一小时会写成 `75:00`。
const timerText = computed(() => formatDurationMs(totalElapsedMs.value))

const finalMetadata = computed(() => {
  const finalMsg = props.messages.find(m => m.id === getFinalMetadataMessageId(props.messages))
  return finalMsg?.metadata
})

const reasoningDurationMs = computed<number | null>(() => {
  for (const msg of props.messages) {
    if (msg.reasoning?.endTime && msg.reasoning?.startTime) {
      return msg.reasoning.endTime - msg.reasoning.startTime
    }
  }
  for (const event of timelineEvents.value) {
    if (event.type === 'reasoning' && event.duration) {
      return parseFloat(event.duration) * 1000
    }
  }
  return null
})

function toggleEvent(eventId: string) {
  expandedEvents[eventId] = !expandedEvents[eventId]
}

function shouldRenderSpecialComponent(event: TimelineEvent): boolean {
  return !!event.specialComponent
}

/**
 * 把 TimelineEvent (reasoning) 转换为 ReasoningCard 需要的 ReasoningBlock。
 * - 运行中: endTime=undefined → ReasoningCard 显示 "思考中..." + 动画 dots，自动展开
 * - 已完成: 用 duration 字段构造 startTime/endTime，自动折叠
 */
function reasoningForEvent(event: TimelineEvent): ReasoningBlock {
  const content = event.content || ''
  if (event.status === 'running') {
    return { content, startTime: now.value, endTime: undefined }
  }
  // 已完成: duration 字段是秒数字符串 (如 "2.3")
  const durSec = event.duration ? parseFloat(event.duration) : 0
  return { content, startTime: 0, endTime: durSec * 1000 }
}

function getSpecialComponentKey(event: TimelineEvent): string {
  // key 只跟工具 id 走：数据更新由响应式 props 驱动，若随 output/input 变化重挂载，
  // 流式输出会把卡片的本地状态（展开、AskUserQuestion 的选择）周期性清掉。
  return toolOf(event)?.id || event.id
}

function getToolTarget(tool: ToolCall): string {
  const input = tool.input || {}
  const value = input.file_path || input.path || input.command || input.pattern || input.query
  if (typeof value !== 'string') return ''
  const normalized = value.replace(/\\/g, '/')
  if (normalized.length > 60) {
    const parts = normalized.split('/')
    const filename = parts[parts.length - 1]
    return filename.length > 60 ? `...${normalized.slice(-57)}` : filename
  }
  return normalized
}

function getToolDuration(tool: ToolCall): string | null {
  if (!tool.startTime) return null
  // now 每秒推进（overallStatus 为 running 时），运行中的耗时才不会停在建卡那一刻
  const end = tool.endTime || now.value
  return formatDurationMs(end - tool.startTime)
}

function formatInput(tool: ToolCall): string {
  const input = tool.input || {}
  if (input.command && Object.keys(input).length <= 2) return String(input.command)
  if ((input.file_path || input.path) && Object.keys(input).length <= 2) return String(input.file_path || input.path)
  if (input.query && Object.keys(input).length <= 2) return String(input.query)
  return JSON.stringify(input, null, 2)
}

function formatOutput(output: string): string {
  const maxLen = 800
  if (output.length > maxLen) return output.slice(0, maxLen) + t('timeline.truncated')
  return output
}


</script>

<style lang="scss" scoped>
.agent-timeline {
  padding: 12px 0;
}

/*
 * Worker 只读镜像不是 IM 模式：默认文本是 `padding: 4px 0` 的纯文本，
 * Router 派工消息要用明确的气泡外壳，避免看起来像一段系统说明。
 */
.agent-timeline .event-text-content--user {
  display: inline-block;
  max-width: min(100%, 720px);
  padding: 8px 12px;
  border: 1px solid var(--border-default);
  border-radius: 14px;
  background: var(--bg-elevated);
}

.agent-timeline .event-user-author {
  margin: 0 0 4px 2px;
  font-size: var(--text-sm);
  font-weight: 600;
  color: var(--text-muted);
}

/*
 * IM 气泡流（设计 §10.2）：Router 的正文是一条中性底气泡，时间线的角色头、
 * 连接轴与缩进都不属于这个视图。正文仍走同一套 Markdown 渲染 —— 只换外壳，
 * 不另起渲染器，否则两种视图的排版会从此漂移。
 */
.agent-timeline.im {
  padding: 0;

  .timeline-events,
  .timeline-waiting {
    margin-left: 0;
  }

  // 相邻气泡之间留出呼吸间距：分组内多条 assistant 消息各自成一条气泡，
  // 默认堆叠间距为 0，会整列挤压在一起。
  .timeline-event + .timeline-event {
    margin-top: 10px;
  }

  .timeline-event {
    display: block;
    min-height: 0;
  }

  .event-spacer {
    display: none;
  }

  .event-body {
    flex: none;
    padding: 0;
  }

  .event-text-content {
    display: inline-block;
    // openbot：助手气泡最多 min(100%, max(720px,70%),1200px)，变量由 MessageList 提供
    max-width: var(--message-wide-bubble-width, min(100%, max(720px, 70%), 1200px));
    padding: 8px 12px;
    border: 1px solid transparent;
    border-radius: 18px;
    background: var(--bubble-neutral-bg);
    font-size: var(--text-md);
    line-height: 1.625;
    letter-spacing: -0.15px;
  }

  .im-author-row {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 0 0 6px 2px;
  }

  .im-author-avatar {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 28px;
    height: 28px;
    overflow: hidden;
    border-radius: var(--radius-sm);
    background: var(--surface-glass);
    color: var(--accent-primary);
  }

  .im-author-avatar :deep(.teammate-avatar) {
    width: 28px !important;
    height: 28px !important;
  }

  .im-author-name {
    color: var(--text-primary);
    font-size: var(--text-sm-plus);
    font-weight: var(--font-weight-semibold);
  }

  .im-author-time {
    color: var(--text-muted);
    font-size: var(--text-2xs);
    font-variant-numeric: tabular-nums;
  }
}


.timeline-events {
  margin-left: 14px;
  padding-left: 0;
}

/* 等待 LLM 下一轮响应指示行：与工具行/文本列对齐（22px 轴 + 10px 内边距） */
.timeline-waiting {
  margin-left: 32px;
  padding: 2px 0 6px;
}

/* Engine 内部重试中提示卡片 */
.timeline-event {
  display: flex;
  align-items: flex-start;
  min-height: 28px;
}

.event-node {
  display: flex;
  flex-direction: column;
  align-items: center;
  width: 22px;
  flex-shrink: 0;
  padding-top: 5px;
}

.event-spacer {
  width: 22px;
  flex-shrink: 0;
}

.event-dot {
  width: 18px;
  height: 18px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  background: var(--bg-tertiary);
  color: var(--text-muted);
  border: 1.5px solid var(--surface-border);
  transition: all 0.15s ease;

  &.status-running {
    background: color-mix(in srgb, var(--accent-primary) 15%, transparent);
    color: var(--accent-primary);
    border-color: var(--accent-primary);
  }

  &.status-completed {
    background: rgba(34, 197, 94, 0.1);
    color: #22c55e;
    border-color: rgba(34, 197, 94, 0.4);
  }

  &.status-error {
    background: rgba(239, 68, 68, 0.1);
    color: #ef4444;
    border-color: rgba(239, 68, 68, 0.4);
  }
}

.event-line {
  width: 1.5px;
  flex: 1;
  min-height: 6px;
  background: var(--surface-border);
  margin: 2px 0;
}

.event-body {
  flex: 1;
  min-width: 0;
  padding: 2px 0 6px 10px;
}

.event-text {
  .event-body {
    padding-top: 5px;
    padding-bottom: 2px;
  }
}

.event-reasoning {
  .event-body {
    padding-top: 4px;
    padding-bottom: 0;
  }
}

.event-tool_call {
  .event-body {
    padding-top: 0;
    padding-bottom: 4px;
  }
}

.event-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 8px;
  border-radius: 6px;
  cursor: pointer;
  transition: background 0.15s ease;

  &:hover {
    background: var(--surface-glass-hover);
  }
}

.event-label {
  font-size: var(--text-md);
  font-weight: var(--font-weight-medium);
  color: var(--text-secondary);
  white-space: nowrap;
  flex-shrink: 0;
}

.inline-tool-status {
  width: 20px;
  height: 20px;
  border-radius: 5px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  background: var(--bg-tertiary);
  color: var(--text-muted);

  &.status-running {
    background: color-mix(in srgb, var(--accent-primary) 12%, transparent);
    color: var(--accent-primary);
  }

  &.status-error {
    background: rgba(239, 68, 68, 0.12);
    color: #ef4444;
  }

  &.status-completed {
    background: rgba(34, 197, 94, 0.1);
    color: #22c55e;
  }
}

.event-target {
  flex: 1;
  min-width: 0;
  font-size: var(--text-sm);
  font-family: var(--font-mono);
  color: var(--text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.event-duration {
  font-size: var(--text-2xs);
  font-family: var(--font-mono);
  color: var(--text-muted);
  opacity: 0.7;
  flex-shrink: 0;
}

.event-chevron {
  color: var(--text-muted);
  opacity: 0.5;
  flex-shrink: 0;
  transition: transform 0.15s ease;

  &.expanded {
    transform: rotate(180deg);
  }
}

.event-detail {
  margin-top: 4px;
  padding: 0 8px;
}

.detail-section {
  margin-top: 6px;

  &:first-child {
    margin-top: 0;
  }
}

.detail-code {
  margin: 0;
  padding: 8px 10px;
  border-radius: 4px;
  font-size: var(--text-sm);
  font-family: var(--font-mono);
  line-height: var(--leading-relaxed);
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-all;
  background: var(--bg-secondary);
  color: var(--text-secondary);
  border: 1px solid var(--surface-border);
  max-height: 200px;
  overflow-y: auto;
  @include scrollbar-overlay;

  &.output {
    color: var(--text-muted);
    max-height: 300px;
  }
}

.event-text-content {
  padding: 4px 0;
}

.event-meta {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 2px 0;
}

.meta-tag {
  font-size: var(--text-2xs);
  font-family: var(--font-mono);
  color: var(--text-muted);
  background: var(--bg-tertiary);
  padding: 1px 6px;
  border-radius: 4px;
}

.spin-icon {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

/* ── 工具调用折叠组样式 ── */
.tool-group {
  margin-bottom: 2px;
}

.tool-group__summary {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  /* 折叠组不经过 .timeline-event 的 22px 轴留白 + 10px 正文内边距（文本列共 32px），
     而 toggle 内部箭头(12px)+间距(6px)使计数文案右移 18px，补 32-18=14px
     让 "N 个工具调用" 与消息文本左对齐，箭头留在时间轴槽内 */
  padding: 2px 0 2px 14px;
}

.tool-group__toggle {
  display: inline-flex;
  width: fit-content;
  align-items: center;
  gap: 6px;
  margin-inline: -6px;
  padding: 4px 6px;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  font-size: var(--text-sm-plus);
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: background-color var(--transition-fast);

  &:hover {
    background: var(--surface-glass-hover);
  }
}

.tool-group__toggle--expanded {
  /* 覆盖基础 -6px 外边距：与折叠摘要行同列（箭头对齐轴槽，文案对齐文本列） */
  margin-left: 8px;
  margin-bottom: 2px;
}

.tool-group__chevron {
  flex-shrink: 0;
  transition: transform 200ms ease;
}

.tool-group__chevron--expanded {
  transform: rotate(0deg);
}

.tool-group__toggle:not(.tool-group__toggle--expanded) .tool-group__chevron {
  transform: rotate(-90deg);
}

.tool-group__count {
  white-space: nowrap;
}

/* 折叠摘要行 chips */
.tool-group__chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
}

.tool-group__chip {
  display: inline-flex;
  height: 22px;
  max-width: 160px;
  align-items: center;
  gap: 4px;
  padding-inline: 6px;
  overflow: hidden;
  border-radius: var(--radius-xs);
  background: var(--bg-tertiary);
  box-shadow: 0 0 0 1px var(--border-subtle);
  color: var(--text-secondary);
  font-size: var(--text-xs-plus);
  text-overflow: ellipsis;
  white-space: nowrap;
  animation: chip-in 250ms cubic-bezier(0.23, 1, 0.32, 1) both;
}

.tool-group__chip-icon {
  flex-shrink: 0;
  opacity: 0.6;
}

.tool-group__chip-text {
  overflow: hidden;
  text-overflow: ellipsis;
}

.tool-group__chip--mono {
  font-family: var(--font-mono);
}

/* 摘要行 "+N 更多" 计数 chip */
.tool-group__chip--more {
  color: var(--text-muted);
  flex-shrink: 0;
}

/* 折叠头状态图标（运行中 spinner / 出错） */
.tool-group__status {
  flex-shrink: 0;
}

.tool-group__status--running {
  color: var(--accent-primary);
}

.tool-group__status--error {
  color: var(--error);
}

.tool-group__diffs {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding-left: 4px;
  margin-left: auto;
}

.tool-group__diff-chip {
  display: inline-flex;
  height: 22px;
  align-items: center;
  gap: 4px;
  padding-inline: 6px;
  border-radius: var(--radius-xs);
  background: var(--bg-tertiary);
  box-shadow: 0 0 0 1px var(--border-subtle);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  animation: chip-in 250ms cubic-bezier(0.23, 1, 0.32, 1) var(--chip-delay, 0ms) both;
}

.tool-group__diff-file {
  max-width: 120px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.tool-group__diff-add {
  color: var(--success);
  font-variant-numeric: tabular-nums;
}

.tool-group__diff-del {
  color: var(--error);
  font-variant-numeric: tabular-nums;
}

/* diff 列表 "+N more" 展开剩余按钮（ToolChips more-button 风格） */
.tool-group__more-btn {
  display: inline-flex;
  height: 22px;
  align-items: center;
  padding-inline: 6px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-muted);
  font-family: var(--font-mono);
  font-size: var(--text-2xs);
  text-decoration: underline;
  text-decoration-color: transparent;
  text-underline-offset: 2px;
  cursor: pointer;
  transition: color 100ms ease, text-decoration-color 100ms ease;

  &:hover {
    color: var(--text-secondary);
    text-decoration-color: currentColor;
  }
}

/* 展开面板（grid 动画） */
.tool-group__expand-panel {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition: grid-template-rows 300ms cubic-bezier(0.23, 1, 0.32, 1),
    opacity 300ms cubic-bezier(0.23, 1, 0.32, 1);
}

.tool-group__expand-panel--open {
  grid-template-rows: 1fr;
  opacity: 1;
}

.tool-group__expand-clip {
  min-height: 0;
  overflow: hidden;
}

/* 展开的是整段循环，几十个块直接铺开会把聊天界面顶飞：限高后内部滚动，
   grid-rows 展开动画不动（高度仍由内容撑开，只是到头就停） */
.tool-group__expand-panel--open > .tool-group__expand-clip {
  max-height: min(60vh, 640px);
  overflow-y: auto;
  @include scrollbar-overlay;
}

.tool-group__events {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 4px;
  /* 对齐单个事件的 event-body 文本列（22px 轴留白 + 10px 内边距），
     使组内工具行/专用卡片与独立的单工具行渲染位置一致 */
  padding-left: 32px;
}

/* 组内专用工具卡片容器：卡片 UI 本身不变，仅负责组内间距 */
.tool-group__card {
  margin-block: 3px;
}

/* diff 列表（展开时底部） */
.tool-group__diff-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin: 8px 0 0 32px;
  padding-top: 8px;
  border-top: 1px solid var(--surface-border);
}

/* ── 工具行（compact chip 风格） ── */
.tool-row {
  animation: tool-row-in 300ms cubic-bezier(0.23, 1, 0.32, 1) both;
}

.tool-row__button {
  display: flex;
  width: 100%;
  min-width: 0;
  height: 28px;
  align-items: center;
  gap: 8px;
  padding-inline: 4px;
  margin-inline: -4px;
  border-radius: var(--radius-sm);
  background: transparent;
  text-align: left;
  cursor: pointer;
  transition: background-color 100ms ease;

  &:hover {
    background: var(--surface-glass-hover);
  }
}

.tool-row__icon-wrap {
  position: relative;
  display: flex;
  width: 16px;
  height: 16px;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
}

/* 运行状态图标颜色 */
.tool-row.status-running .tool-row__icon-wrap {
  color: var(--accent-primary);
}

.tool-row.status-error .tool-row__icon-wrap {
  color: var(--error);
}

.tool-row.status-completed .tool-row__icon-wrap {
  color: var(--text-muted);
}

.tool-row__icon {
  display: flex;
  align-items: center;
  justify-content: center;
  transition: opacity 100ms ease;
}

.tool-row__button:hover .tool-row__icon,
.tool-row__icon--hidden {
  opacity: 0;
}

.tool-row__chevron {
  position: absolute;
  opacity: 0;
  transform: rotate(-90deg);
  transition: opacity 150ms ease, transform 150ms ease;
}

.tool-row__button:hover .tool-row__chevron,
.tool-row__chevron--open {
  opacity: 1;
}

.tool-row__chevron--open {
  transform: rotate(0deg);
}

.tool-row__label {
  flex-shrink: 0;
  font-size: var(--text-sm-plus);
  font-weight: var(--font-weight-medium);
  color: var(--text-secondary);
}

.tool-row__chip {
  display: inline-flex;
  min-width: 0;
  height: 22px;
  flex: 1;
  align-items: center;
  padding-inline: 6px;
  overflow: hidden;
  border-radius: var(--radius-xs);
  background: var(--bg-tertiary);
  box-shadow: 0 0 0 1px var(--border-subtle);
  color: var(--text-muted);
  font-size: var(--text-xs-plus);
  text-overflow: ellipsis;
  white-space: nowrap;
  transition: background-color 100ms ease;

  &:hover {
    background: var(--bg-hover);
  }
}

.tool-row__chip--mono {
  font-family: var(--font-mono);
}

.tool-row__duration {
  flex-shrink: 0;
  font-size: var(--text-2xs);
  font-family: var(--font-mono);
  color: var(--text-muted);
  opacity: 0.7;
}

/* detail panel（grid 展开动画） */
.detail-panel {
  display: grid;
  grid-template-rows: 0fr;
  opacity: 0;
  transition: grid-template-rows 300ms cubic-bezier(0.23, 1, 0.32, 1),
    opacity 300ms cubic-bezier(0.23, 1, 0.32, 1);
}

.detail-panel--open {
  grid-template-rows: 1fr;
  opacity: 1;
}

.detail-panel__clip {
  min-height: 0;
  overflow: hidden;
}

.detail-lines {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin: 2px 0 4px 20px;
  padding: 2px 0 2px 12px;
  border-left: 1px solid var(--surface-border);
}

.detail-line {
  overflow: hidden;
  color: var(--text-muted);
  font-size: var(--text-xs-plus);
  line-height: var(--leading-prose);
}

.detail-line--code {
  min-width: 0;
}

@keyframes chip-in {
  from {
    opacity: 0;
    transform: scale(0.9);
  }
  to {
    opacity: 1;
    transform: scale(1);
  }
}

@keyframes tool-row-in {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

@media (prefers-reduced-motion: reduce) {
  .tool-group__expand-panel,
  .detail-panel,
  .tool-row,
  .tool-group__diff-chip,
  .tool-group__chip {
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
  }
}

/* TurnSummaryBar 在 timeline 中的定位：与事件列表左对齐 */
.timeline-turn-summary {
  margin-left: 36px;
}
</style>
