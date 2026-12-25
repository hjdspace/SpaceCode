<template>
  <div
    class="message-item"
    :class="[message.role, { notification: isTaskNotification, im: isIm, 'model-switch': !!modelSwitch }]"
    @mouseenter="handleMouseEnter"
    @mouseleave="handleMouseLeave"
  >
    <!-- im-rich（单助手 DM）的身份由 tab 承担，气泡不再重复头像 -->
    <div v-if="presentation !== 'im-rich'" class="message-avatar">
      <slot name="avatar" :message="message">
        <User v-if="message.role === 'user'" :size="16" />
        <Bot v-else :size="16" />
      </slot>
    </div>

    <div class="message-body">
      <div v-if="isTaskNotification" class="task-notification-card" :class="message.metadata?.status">
        <CheckCircle v-if="message.metadata?.status === 'completed'" :size="14" />
        <XCircle v-else :size="14" />
        <span>{{ message.content }}</span>
      </div>

      <!-- 模型失败切换（#170）：一行系统提示，点击展开切换前后的模型与原因 -->
      <div v-else-if="modelSwitch" class="model-switch-notice">
        <button type="button" class="model-switch-line" @click="modelSwitchExpanded = !modelSwitchExpanded">
          <RotateCcw :size="12" />
          <span>{{ message.content }}</span>
        </button>
        <div v-if="modelSwitchExpanded" class="model-switch-detail">
          <span>{{ modelSwitch.from.provider }}/{{ modelSwitch.from.model }}</span>
          <span class="model-switch-arrow">→</span>
          <span>{{ modelSwitch.to.provider }}/{{ modelSwitch.to.model }}</span>
          <span class="model-switch-dot">·</span>
          <span>{{ t(`chat.modelFailover.reasons.${modelSwitch.reason}`) }}</span>
        </div>
      </div>

      <template v-else>
        <div v-if="!isIm" class="message-header">
          <span class="role-label">{{ message.metadata?.authorName || (message.role === 'user' ? t('chat.you') : message.role === 'system' ? 'System' : t('chat.claude')) }}</span>
          <span class="timestamp">{{ formatTime(message.timestamp) }}</span>
        </div>
        
        <!-- 上传/粘贴的文件附件（卡片显示在气泡上方） -->
        <div v-if="fileCardAttachments.length" class="file-attachments">
          <FileAttachmentCard
            v-for="file in fileCardAttachments"
            :key="file.path"
            :file="file"
            :openable="file.source === 'paste'"
            @open="openAttachmentInPanel(file)"
          />
        </div>

        <!-- 图片附件 -->
        <div v-if="message.imageAttachments?.length" class="image-attachments">
          <div 
            v-for="img in message.imageAttachments" 
            :key="img.id"
            class="image-attachment"
          >
            <img
              v-if="img.previewUrl"
              :src="img.previewUrl"
              :alt="img.name"
              loading="lazy"
              decoding="async"
              @click="showImagePreview(img)"
            />
            <div v-else class="image-placeholder" :title="img.name">{{ img.mimeType || 'image' }}</div>
            <span class="image-name">{{ img.name }}</span>
          </div>
        </div>
        
        <!-- 思考过程（IM 展示模式剥掉：Router 气泡流不给人看推理） -->
        <ReasoningCard
          v-if="message.reasoning && !isIm"
          :reasoning="message.reasoning"
          :is-thinking="reasoningIsThinking(message)"
        />
        
        <!-- 工具调用（IM 展示模式剥掉） -->
        <ToolCallList
          v-if="message.toolCalls?.length && !isIm"
          :tool-calls="message.toolCalls"
          :session-id="props.sessionId"
          :readonly="props.readonly"
          @tool-submit="handleToolSubmit"
          @tool-skip="handleToolSkip"
        />
        
        <!-- 用户消息 + 助手消息：bubble 渲染 -->
        <div class="message-content" v-if="message.content && !isEditing">
          <MarkdownRenderer
            v-if="message.role === 'assistant'"
            :content="message.content"
          />
          <p v-else class="user-text" v-html="renderedUserContent" @copy="handleUserCopy" @click="handleUserContentClick"></p>
        </div>

        <!-- 用户消息编辑模式 -->
        <div v-if="isEditing" class="message-edit-area">
          <textarea
            ref="editTextareaRef"
            v-model="editContent"
            class="edit-textarea"
            rows="3"
            @keydown="handleEditKeydown"
          ></textarea>
          <div class="edit-actions">
            <button
              class="edit-cancel-btn"
              :title="t('common.cancel')"
              @click="handleEditCancel"
            >
              {{ t('common.cancel') }}
            </button>
            <button
              class="edit-send-btn"
              :disabled="!editContent.trim()"
              :title="t('chat.resend')"
              @click="handleEditSend"
            >
              <SendHorizontal :size="14" />
              <span>{{ t('chat.resend') }}</span>
            </button>
          </div>
        </div>

        <!-- 跨队友交接折叠块（PA-11）：来自 Mailbox 投递的消息以折叠块呈现 -->
        <HandoffBlock
          v-if="message.metadata?.handoffMessages?.length"
          :entries="message.metadata.handoffMessages"
        />

        <!-- 用户消息操作栏：回滚 + 编辑 + 复制（始终占据空间，hover 时淡入显示） -->
        <div
          v-if="message.role === 'user' && message.content && !isEditing"
          class="message-action-bar"
          :class="{ 'is-visible': isHovered }"
        >
          <!-- 回滚/编辑依赖主聊天的 turnStore 通路，IM 视图没有接线：
               在这里出现就是死按钮，只留复制。 -->
          <button
            v-if="canRewind !== false && !isIm"
            class="action-button"
            :title="t('chat.rewind')"
            :aria-label="t('chat.rewind')"
            @click="handleRewindClick"
          >
            <RotateCcw :size="13" />
          </button>
          <button
            v-if="!readonly && !isIm"
            class="action-button"
            :title="t('chat.editMessage')"
            :aria-label="t('chat.editMessage')"
            @click="handleEditClick"
          >
            <Pencil :size="13" />
          </button>
          <button
            class="action-button"
            :title="copied ? t('chat.copied') : t('chat.copyMessage')"
            :aria-label="t('chat.copyMessage')"
            @click="handleCopyClick"
          >
            <Check v-if="copied" :size="13" />
            <Copy v-else :size="13" />
          </button>
        </div>
        
        <!-- 元数据（token/模型/用时）：IM 展示模式剥掉 -->
        <MessageMetadata v-if="message.role === 'assistant' && message.metadata && !isIm" :metadata="message.metadata" />

        <!-- 工作台快捷入口: 识别输出中的 localhost/URL/本地 HTML/Markdown -->
        <div v-if="workbenchTargets.length" class="workbench-hint-bar">
          <button
            v-for="target in workbenchTargets"
            :key="target.kind + '::' + target.value"
            class="workbench-hint-btn"
            :title="target.value"
            @click="openInWorkbench(target)"
          >
            <Globe v-if="target.kind === 'url'" :size="13" />
            <FileText v-else :size="13" />
            <span class="hint-label">{{ target.label }}</span>
            <span class="hint-action">{{ t('workbench.openInWorkbench') }}</span>
          </button>
        </div>
      </template>
    </div>

    <!-- 图片预览灯箱 -->
    <Teleport to="body">
      <Transition name="fade">
        <div v-if="previewImage" class="image-preview-overlay" @click="closeImagePreview">
          <button class="image-preview-close" :aria-label="t('common.close')" @click="closeImagePreview">
            <X :size="20" />
          </button>
          <img
            class="image-preview-full"
            :src="previewImage.previewUrl"
            :alt="previewImage.name"
            @click.stop
          />
        </div>
      </Transition>
    </Teleport>
  </div>
</template>

<script setup lang="ts">
import type { Message, ImageAttachment, Attachment } from '@/types'
import { User, Bot, RotateCcw, CheckCircle, XCircle, X, Globe, FileText, Copy, Check, Pencil, SendHorizontal } from 'lucide-vue-next'
import { computed, nextTick, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import MarkdownRenderer from '../common/MarkdownRenderer.vue'
import ReasoningCard from './ReasoningCard.vue'
import ToolCallList from './ToolCallList.vue'
import MessageMetadata from './MessageMetadata.vue'
import FileAttachmentCard from './FileAttachmentCard.vue'
import HandoffBlock from './HandoffBlock.vue'
import { renderContentWithAttachments } from '@/utils/mention-chips'
import { buildTodoMarker } from '@/shared/todoReference'
import { useTodoStore } from '@/stores/todo'
import { useTodoActions } from '@/composables/useTodoActions'
import { resolveUserMessageDisplay } from '@/lib/genui/cardSubmission'
import { detectWorkbenchTargets, type WorkbenchTarget } from '@/utils/workbench-targets'
import { useAppStore } from '@/stores/app'

const { t } = useI18n()
const appStore = useAppStore()
const todoStore = useTodoStore()
const { notify: notifyTodo } = useTodoActions()

const props = defineProps<{
  message: Message
  canRewind?: boolean
  /** 消息所属会话；嵌入式面板里它不是 currentSessionId。 */
  sessionId?: string
  /** 只读镜像（观察面板）：不提供编辑/回退/工具应答入口。 */
  readonly?: boolean
  /**
   * 展示模式（由 MessageList 下传；只减展示面，不换渲染器）。
   * - `im` = Super Agent Router 气泡流：剥掉推理、工具卡与 token/模型统计。
   * - `im-rich` = 队友 DM 气泡流：同为气泡外观，工具与权限卡由 AgentTimeline 保留。
   */
  presentation?: 'im' | 'im-rich'
}>()

const isIm = computed(() => props.presentation === 'im' || props.presentation === 'im-rich')

const emit = defineEmits<{
  toolSubmit: [messageId: string, toolId: string, updatedInput: Record<string, unknown>]
  toolSkip: [messageId: string, toolId: string]
  rewind: [message: Message]
  editResend: [message: Message, newContent: string]
}>()

function reasoningIsThinking(message: Message): boolean {
  const event = message.timelineEvents?.find(item => item.type === 'reasoning')
  return event ? event.status === 'running' : message.reasoning?.endTime == null
}

const isHovered = ref(false)
const previewImage = ref<ImageAttachment | null>(null)
const copied = ref(false)
const isEditing = ref(false)
const editContent = ref('')
const editTextareaRef = ref<HTMLTextAreaElement | null>(null)

let copyTimer: ReturnType<typeof setTimeout> | undefined

const isTaskNotification = computed(() => props.message.metadata?.kind === 'task-notification')

const modelSwitch = computed(() => props.message.metadata?.modelSwitch)
const modelSwitchExpanded = ref(false)

const workbenchTargets = computed<WorkbenchTarget[]>(() => {
  if (props.message.role !== 'assistant') return []
  return detectWorkbenchTargets(props.message.content || '')
})

function openInWorkbench(target: WorkbenchTarget) {
  if (target.kind === 'url') {
    appStore.openWebview(target.value)
  } else {
    appStore.openFile(target.value)
  }
}

function handleMouseEnter() {
  isHovered.value = true
}

function handleMouseLeave() {
  isHovered.value = false
}

function handleRewindClick() {
  emit('rewind', props.message)
}

function handleEditClick() {
  editContent.value = props.message.content || ''
  isEditing.value = true
  nextTick(() => {
    editTextareaRef.value?.focus()
    editTextareaRef.value?.setSelectionRange(editContent.value.length, editContent.value.length)
  })
}

function handleEditCancel() {
  isEditing.value = false
  editContent.value = ''
}

function handleEditSend() {
  const trimmed = editContent.value.trim()
  if (!trimmed) return
  isEditing.value = false
  emit('editResend', props.message, trimmed)
}

function handleEditKeydown(e: KeyboardEvent) {
  // Enter 发送，Shift+Enter 换行
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    handleEditSend()
  } else if (e.key === 'Escape') {
    e.preventDefault()
    handleEditCancel()
  }
}

function handleCopyClick() {
  const text = props.message.content || ''
  if (!text) return
  navigator.clipboard.writeText(text).then(() => {
    copied.value = true
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      copied.value = false
    }, 2000)
  })
}

/**
 * 提交卡片的那条用户消息正文里带着完整围栏 JSON（引擎据此拿到 payload），
 * 气泡只显示 metadata 里的摘要；metadata 缺失时退回原文，内容不会被折叠吞掉（票 04）。
 */
const renderedUserContent = computed(() =>
  renderContentWithAttachments(resolveUserMessageDisplay(props.message), props.message.imageAttachments)
)

/** 上传/粘贴的附件以卡片展示；工作区 chip 已经在正文里，不重复成卡片 */
const fileCardAttachments = computed<Attachment[]>(() =>
  (props.message.attachments ?? []).filter(
    (att): att is Attachment =>
      'isFolder' in att && (att.source === 'upload' || att.source === 'paste')
  )
)

/** 粘贴件在右侧面板打开全文（临时目录里的 .txt） */
function openAttachmentInPanel(file: Attachment) {
  if (file.source !== 'paste') return
  appStore.openFile(file.path)
}

function formatTime(timestamp: number): string {
  const date = new Date(timestamp)
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })    
}

function showImagePreview(img: ImageAttachment) {
  previewImage.value = img
}

function closeImagePreview() {
  previewImage.value = null
}

function handleToolSubmit(toolId: string, updatedInput: Record<string, unknown>) {
  emit('toolSubmit', props.message.id, toolId, updatedInput)
}

function handleToolSkip(toolId: string) {
  emit('toolSkip', props.message.id, toolId)
}

/**
 * Serialize a DOM node tree into plain text, replacing mention chip elements
 * with their original `@file:"<path>"` / `@folder:"<path>"` / `@image:"<id>"`
 * markers and command chip elements with their original
 * `/cmd:"<name>":<kind>:<source>` markers. Browsers (especially Chromium)
 * treat `display: inline-flex` chips as block boxes during clipboard plain-text
 * serialization, which inserts spurious newlines around each chip. By overriding
 * the copy event we keep the output format identical to the original input — so
 * pasting back into the chat editor preserves both content and chip rendering.
 */
function serializeNodeForCopy(node: Node): string {
  let out = ''
  for (const child of Array.from(node.childNodes)) {
    if (child instanceof HTMLElement && child.classList.contains('mention-chip')) {
      const imageId = child.getAttribute('data-image-id')
      const path = child.getAttribute('data-path')
      const isFolder = child.getAttribute('data-is-folder') === 'true'
      if (imageId) {
        out += `@image:"${imageId}"`
      } else if (path) {
        out += isFolder ? `@folder:"${path}"` : `@file:"${path}"`
      } else {
        // Fallback: use visible chip name if attributes are missing.
        out += child.textContent || ''
      }
    } else if (child instanceof HTMLElement && child.classList.contains('todo-chip')) {
      const todoId = child.getAttribute('data-todo-id')
      if (todoId) {
        out += buildTodoMarker(todoId, child.getAttribute('data-todo-title') || '')
      } else {
        out += child.textContent || ''
      }
    } else if (child instanceof HTMLElement && child.classList.contains('command-chip')) {
      const cmd = child.getAttribute('data-command')
      const kind = child.getAttribute('data-kind')
      const source = child.getAttribute('data-source')
      if (cmd && kind && source) {
        out += `/cmd:"${cmd.slice(1)}":${kind}:${source}`
      } else {
        out += child.textContent || ''
      }
    } else if (child.nodeType === Node.TEXT_NODE) {
      out += child.textContent || ''
    } else if (child instanceof HTMLElement) {
      out += serializeNodeForCopy(child)
      if (child.tagName === 'BR') out += '\n'
    }
  }
  return out
}

/** 点历史消息里的待办引用 → 打开待办面板并定位到那条，等于回到当时的任务现场。 */
function handleUserContentClick(e: MouseEvent) {
  const chip = (e.target as HTMLElement | null)?.closest?.('.todo-chip')
  const id = chip?.getAttribute('data-todo-id')
  if (!id) return
  appStore.showTodoManager = true
  todoStore.openDetail(id)
  if (!todoStore.findTodo(id)) notifyTodo(t('todo.error.not-found'))
}

function handleUserCopy(e: ClipboardEvent) {
  const selection = window.getSelection()
  if (!selection || selection.rangeCount === 0) return
  const range = selection.getRangeAt(0)
  if (range.collapsed) return

  const container = e.currentTarget as HTMLElement
  // Only intercept when the entire selection is contained within this user
  // message; otherwise fall back to the browser's default copy behaviour.
  if (!container.contains(range.commonAncestorContainer)) return

  const fragment = range.cloneContents()
  const text = serializeNodeForCopy(fragment)
  if (!text) return

  e.preventDefault()
  e.clipboardData?.setData('text/plain', text)
}
</script>

<style lang="scss" scoped>
@use "@/styles/composer-chips" as *;

.message-item.notification {
  padding: 8px 0;

  .message-avatar {
    display: none;
  }

  .message-body {
    width: 100%;
  }
}

.message-item.model-switch {
  padding: 4px 0;

  .message-avatar {
    display: none;
  }

  .message-body {
    width: 100%;
  }
}

.task-notification-card {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  align-self: center;
  max-width: 100%;
  margin: 0 auto;
  padding: 8px 12px;
  border-radius: var(--radius-full);
  border: 1px solid var(--surface-border);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--text-sm);

  &.completed {
    color: var(--success);
    border-color: rgba(34, 197, 94, 0.35);
  }

  &.failed {
    color: var(--error);
    border-color: rgba(239, 68, 68, 0.35);
  }
}

.model-switch-notice {
  display: flex;
  flex-direction: column;
  align-self: center;
  max-width: 100%;
  margin: 0 auto;
  color: var(--text-muted);
  font-size: var(--text-xs);
  .model-switch-line {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    align-self: center;
    padding: 2px 8px;
    border: none;
    border-radius: var(--radius-full);
    background: transparent;
    color: inherit;
    font: inherit;
    cursor: pointer;

    &:hover {
      color: var(--text-secondary);
      background: var(--bg-secondary);
    }
  }

  .model-switch-detail {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding: 2px 8px 0;
    color: var(--text-muted);
  }

  .model-switch-arrow,
  .model-switch-dot {
    opacity: 0.6;
  }
}

.message-item {
  display: flex;
  gap: 12px;
  padding: 16px 0;
  position: relative;

  & + .message-item.notification {
  padding: 8px 0;

  .message-avatar {
    display: none;
  }

  .message-body {
    width: 100%;
  }
}

.task-notification-card {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  align-self: center;
  max-width: 100%;
  margin: 0 auto;
  padding: 8px 12px;
  border-radius: var(--radius-full);
  border: 1px solid var(--surface-border);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--text-sm);

  &.completed {
    color: var(--success);
    border-color: rgba(34, 197, 94, 0.35);
  }

  &.failed {
    color: var(--error);
    border-color: rgba(239, 68, 68, 0.35);
  }
}

.message-item {
    border-top: 1px solid var(--surface-border);
  }

  &.user {
    flex-direction: row-reverse;

    .message-avatar {
      background: var(--accent-primary);
      color: white;
    }

    .message-body {
      align-items: flex-end;
    }

    .message-header {
      flex-direction: row-reverse;
    }

    .message-content {
      // 用户气泡比助手正文窄，长 prompt 不再铺满整列（IM 模式另有更窄的阈值）
      max-width: 80%;
      background: var(--bg-tertiary);
      color: var(--text-primary);
      border-radius: var(--radius-lg);
      padding: 12px 16px;
      border: 1px solid var(--surface-border);

      p {
        color: var(--text-primary);
      }
    }
  }

  &.assistant {
    .message-avatar {
      background: var(--surface-glass);
      color: var(--accent-primary);
      border: 1px solid var(--surface-border);
    }
  }

  /*
   * IM 气泡流（设计 §10.2）：单列气泡，没有分隔线也没有角色头。
   * 用户 = accent 底强调、靠右；Router 侧的正文由 AgentTimeline 出中性底气泡。
   * 正文仍走同一套 Markdown 渲染 —— 只换外壳，不另起渲染器。
   */
  &.im {
    gap: 8px;
    max-width: 100%;
    padding: 2px 0;
    border-top: 0;

    .message-avatar {
      width: 26px;
      height: 26px;
      border-radius: var(--radius-sm);
    }

    .message-body {
      flex: 0 1 auto;
      min-width: 0;
      max-width: 100%;
    }

    .message-content {
      width: fit-content;
      max-width: var(--message-wide-bubble-width, min(100%, max(720px, 70%), 1200px));
      padding: 8px 12px;
      border: 1px solid transparent;
      border-radius: 18px;
      background: var(--bubble-neutral-bg);
      font-size: var(--text-md);
      line-height: 1.625;
      letter-spacing: -0.15px;
    }

    .message-action-bar {
      padding-left: 34px;
    }
  }

  &.im.user {
    // openbot：用户气泡比助手窄，且靠右
    max-width: var(--message-narrow-bubble-width, min(92%, max(420px, 50%), 800px));
    margin-left: auto;

    .message-avatar {
      background: var(--accent-primary);
      color: #fff;
    }

    .message-body {
      align-items: flex-end;
    }

    .message-content {
      max-width: 100%;
      background: var(--accent-primary);
      border-color: transparent;
      border-radius: 18px;

      // 用户气泡本身就是 accent 底色，全局 accent 选区色在里面等于不可见
      ::selection {
        background: rgba(255, 255, 255, 0.35);
        color: #fff;
      }

      p,
      .user-text {
        color: #fff;
      }
    }
  }
}

.message-avatar {
  width: 28px;
  height: 28px;
  border-radius: var(--radius-md);
  @include flex-center;
  flex-shrink: 0;
}

.message-body {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}

.message-header {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;

  .role-label {
    font-size: var(--text-md);
    font-weight: var(--font-weight-semibold);
    color: var(--text-primary);
  }

  .timestamp {
    font-size: var(--text-2xs);
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
  }
}

.file-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}

.image-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}

.image-attachment {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  background: var(--bg-secondary);
  border: 1px solid var(--surface-border);
  border-radius: 8px;
  padding: 4px;
  cursor: pointer;
  transition: border-color 0.2s ease;

  &:hover {
    border-color: var(--accent-primary);
  }

  img {
    max-width: 120px;
    max-height: 120px;
    border-radius: 4px;
    object-fit: cover;
  }

  .image-name {
    font-size: var(--text-2xs);
    color: var(--text-muted);
    max-width: 120px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
}

// 图片预览灯箱
.image-preview-overlay {
  position: fixed;
  inset: 0;
  z-index: 2000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 48px;
  background: rgba(0, 0, 0, 0.8);
  cursor: zoom-out;
}

.image-preview-full {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: 8px;
  box-shadow: 0 8px 40px rgba(0, 0, 0, 0.5);
  cursor: default;
}

.image-preview-close {
  position: fixed;
  top: 20px;
  right: 20px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: 50%;
  color: #fff;
  background: rgba(255, 255, 255, 0.12);
  transition: background 0.15s ease;

  &:hover {
    background: rgba(255, 255, 255, 0.25);
  }
}

.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.2s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}

.message-content {
  font-size: var(--text-base);
  line-height: var(--leading-chat);
  color: var(--text-primary);
  user-select: text;

  p {
    white-space: pre-wrap;
    word-break: break-word;
    margin: 0;
    user-select: text;
  }

  // Inline mention chips inside user-authored messages.
  :deep(.mention-chip) {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    margin: 0 2px;
    background: var(--bg-secondary);
    border: 1px solid var(--surface-border);
    border-radius: 4px;
    font-size: var(--text-sm);
    line-height: var(--leading-normal);
    vertical-align: baseline;
    white-space: nowrap;

    .chip-icon {
      font-size: var(--text-sm);
      line-height: 1;
      flex-shrink: 0;
    }

    .chip-name {
      max-width: 260px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    &.is-folder {
      background: rgba(var(--accent-primary-rgb, 59, 130, 246), 0.08);
      border-color: rgba(var(--accent-primary-rgb, 59, 130, 246), 0.3);
      color: var(--accent-primary);
    }
  }

  // 点待办引用直接跳到那条待办，历史消息因此成为回到任务的入口。
  :deep(.todo-chip) {
    @include todo-reference-chip;
    cursor: pointer;
    transition: background var(--transition-fast), border-color var(--transition-fast);

    &:hover {
      background: color-mix(in srgb, var(--todo-hue-violet) 20%, transparent);
      border-color: color-mix(in srgb, var(--todo-hue-violet) 48%, transparent);
    }
  }
}

.message-content {
  font-size: var(--text-base);
  line-height: var(--leading-chat);
  color: var(--text-primary);
  user-select: text;

  p {
    white-space: pre-wrap;
    word-break: break-word;
    margin: 0;
    user-select: text;
  }

  // Inline mention chips inside user-authored messages.
  :deep(.mention-chip) {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    margin: 0 2px;
    background: var(--bg-secondary);
    border: 1px solid var(--surface-border);
    border-radius: 4px;
    font-size: var(--text-sm);
    line-height: var(--leading-normal);
    vertical-align: baseline;
    white-space: nowrap;

    .chip-icon {
      font-size: var(--text-sm);
      line-height: 1;
      flex-shrink: 0;
    }

    .chip-name {
      max-width: 260px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    &.is-folder {
      background: rgba(var(--accent-primary-rgb, 59, 130, 246), 0.08);
      border-color: rgba(var(--accent-primary-rgb, 59, 130, 246), 0.3);
      color: var(--accent-primary);
    }
  }

  :deep(.todo-chip) {
    @include todo-reference-chip;
    cursor: pointer;
    transition: background var(--transition-fast), border-color var(--transition-fast);

    &:hover {
      background: color-mix(in srgb, var(--todo-hue-violet) 20%, transparent);
      border-color: color-mix(in srgb, var(--todo-hue-violet) 48%, transparent);
    }
  }

  :deep(.command-chip) {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 2px 8px;
    border: 1px solid var(--surface-border);
    border-radius: 4px;
    font-size: var(--text-sm);
    line-height: var(--leading-normal);
    vertical-align: baseline;
    font-family: var(--font-mono, ui-monospace, SFMono-Regular, 'SF Mono', Menlo, Consolas, monospace);

    .chip-source-icon {
      font-size: 1em;
      line-height: 1;
      display: inline-flex;
      align-items: center;
    }

    .chip-label {
      font-weight: var(--font-weight-semibold);
    }

    .chip-source-tag {
      font-size: var(--text-2xs);
      opacity: 0.7;
    }

    background: rgba(var(--accent-primary-rgb, 59, 130, 246), 0.1);
    border-color: rgba(var(--accent-primary-rgb, 59, 130, 246), 0.35);
    color: var(--accent-primary);

    &.kind-agent_skill {
      @include skill-command-chip;
    }
  }
}

// 用户消息操作栏（回滚 + 复制）
// 始终占据空间，默认隐藏，hover 时淡入显示
.message-action-bar {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 4px;
  height: 24px;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transition: opacity 0.2s ease, visibility 0.2s ease;

  // 用户消息右对齐
  .message-item.user & {
    justify-content: flex-end;
  }

  &.is-visible {
    opacity: 1;
    visibility: visible;
    pointer-events: auto;
  }
}

.action-button {
  width: 24px;
  height: 24px;
  border-radius: 50%;
  border: 1px solid var(--surface-border);
  background: var(--bg-secondary);
  color: var(--text-muted);
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  transition: background-color 0.2s ease, color 0.2s ease, border-color 0.2s ease;
  padding: 0;
  flex-shrink: 0;

  &:hover {
    background: var(--accent-primary);
    color: white;
    border-color: var(--accent-primary);
  }
}

.workbench-hint-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 8px;
}

.workbench-hint-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: 100%;
  padding: 4px 10px;
  border-radius: var(--radius-md);
  border: 1px solid rgba(var(--accent-primary-rgb, 59, 130, 246), 0.3);
  background: rgba(var(--accent-primary-rgb, 59, 130, 246), 0.06);
  color: var(--accent-primary);
  font-size: var(--text-sm);
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease;

  &:hover {
    background: rgba(var(--accent-primary-rgb, 59, 130, 246), 0.14);
    border-color: var(--accent-primary);
  }

  .hint-label {
    max-width: 320px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-mono);
  }

  .hint-action {
    color: var(--text-muted);
    flex-shrink: 0;
  }
}

// 响应式布局
@media (max-width: 768px) {
  .message-item.notification {
  padding: 8px 0;

  .message-avatar {
    display: none;
  }

  .message-body {
    width: 100%;
  }
}

.task-notification-card {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  align-self: center;
  max-width: 100%;
  margin: 0 auto;
  padding: 8px 12px;
  border-radius: var(--radius-full);
  border: 1px solid var(--surface-border);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--text-sm);

  &.completed {
    color: var(--success);
    border-color: rgba(34, 197, 94, 0.35);
  }

  &.failed {
    color: var(--error);
    border-color: rgba(239, 68, 68, 0.35);
  }
}

.message-item {
    gap: 8px;
    padding: 12px 0;
  }

  .message-avatar {
    width: 24px;
    height: 24px;
  }

  .message-content {
    font-size: var(--text-base);
  }

  .message-header {
    margin-bottom: 4px;

    .role-label {
      font-size: var(--text-sm);
    }

    .timestamp {
      font-size: var(--text-2xs);
    }
  }

  .action-button {
    width: 20px;
    height: 20px;
  }
}

// 用户消息编辑模式
.message-edit-area {
  width: 100%;
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 16px;
  background: var(--bg-tertiary);
  border: 1px solid var(--accent-primary);
  border-radius: var(--radius-lg);
}

.edit-textarea {
  width: 100%;
  min-height: 60px;
  max-height: 300px;
  resize: vertical;
  border: none;
  background: transparent;
  color: var(--text-primary);
  font-size: var(--text-base);
  font-family: inherit;
  line-height: var(--leading-chat);
  outline: none;
  padding: 0;
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
}

.edit-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
}

.edit-cancel-btn {
  padding: 4px 12px;
  border-radius: var(--radius-md);
  border: 1px solid var(--surface-border);
  background: var(--bg-secondary);
  color: var(--text-secondary);
  font-size: var(--text-sm);
  cursor: pointer;
  transition: background-color 0.2s ease, color 0.2s ease;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }
}

.edit-send-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 14px;
  border-radius: var(--radius-md);
  border: none;
  background: var(--accent-primary);
  color: white;
  font-size: var(--text-sm);
  font-weight: var(--font-weight-semibold);
  cursor: pointer;
  transition: opacity 0.2s ease;

  &:hover:not(:disabled) {
    opacity: 0.9;
  }

  &:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }
}
</style>
