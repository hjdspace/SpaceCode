// src/composables/usePendingMessages.ts
// 排队消息的召回/删除/立即发送。全部按 editorSessionId（本输入框绑定的会话）寻址，
// 而非全局 currentSessionId：分屏与侧边任务会同时存在多个 ChatInput 实例，
// 用全局 id 会串到别的会话。
//
// #162：队列的真相在主进程 SQLite（deliveries），这里只读投影、发命令。
// 命令失败（桥接缺失 / 数据库不可用）时降级为内存队列的旧行为 —— 聊天主链路
// 不因队列层不可用而中断。

import { computed, nextTick, type Ref } from 'vue'
import { useTurnStore } from '@/stores/turn'
import { useQueueStore } from '@/stores/queue'
import type { PendingMessage } from '@/stores/turn/types'
import type { QueueDelivery } from '@/shared/channels/queue'
import type { AllAttachments, Attachment, ImageAttachment } from './types'

/** 主进程投影 → 渲染层 PendingMessage 形状（出队重放 / 摊回编辑器共用）。 */
export function deliveryToPending(delivery: QueueDelivery): PendingMessage {
  return {
    id: delivery.id,
    content: delivery.payload.content,
    attachments: delivery.payload.attachments.map(f => ({ ...f })) as Attachment[],
    images: delivery.payload.images.map(img => ({ ...img })) as PendingMessage['images'],
    displayLabel: delivery.payload.displayLabel,
    todoReferences: (delivery.payload.todoReferences ?? undefined) as PendingMessage['todoReferences'],
    priority: delivery.payload.priority,
    createdAt: Date.parse(delivery.queuedAt) || Date.now(),
    /** 投影条目：召回 / 删除走主进程命令，不再改内存队列。 */
    persisted: true,
    position: delivery.position,
  }
}

interface UsePendingMessagesOptions {
  sessionId: Ref<string | null>
  inputText: Ref<string>
  editorRef: Ref<HTMLElement | null>
  attachedFiles: Ref<Attachment[]>
  attachedImages: Ref<ImageAttachment[]>
  collectAllAttachments: (files: Attachment[], images: ImageAttachment[]) => AllAttachments
  focusEditor: () => void
  onSend: (content: string, attachments: AllAttachments) => void
}

export function usePendingMessages(options: UsePendingMessagesOptions) {
  const turnStore = useTurnStore()
  const queueStore = useQueueStore()
  const {
    sessionId,
    inputText,
    editorRef,
    attachedFiles,
    attachedImages,
    collectAllAttachments,
    focusEditor,
    onSend,
  } = options

  /**
   * 排队消息 = 主进程投影（持久化，重启可恢复）∪ 内存队列（旧宿主 /
   * 命令降级时仍走内存通路）。同 id 以投影为准（真相在主进程）。
   */
  const currentPendingMessages = computed<PendingMessage[]>(() => {
    const sid = sessionId.value
    if (!sid) return []
    const persisted = queueStore.deliveriesOf(sid)
      .filter(d => d.status === 'queued')
      .map(deliveryToPending)
    const persistedIds = new Set(persisted.map(m => m.id))
    const local = turnStore.getPendingMessages(sid).filter(m => !persistedIds.has(m.id))
    return [...persisted, ...local]
  })

  /** 排队消息摊回编辑器：召回按钮与空输入框按 ↑ 共用这一份恢复逻辑 */
  function applyPendingSnapshot(msg: PendingMessage) {
    inputText.value = msg.content
    if (editorRef.value) {
      editorRef.value.innerText = msg.content
    }
    attachedFiles.value = msg.attachments.map(f => ({ ...f }))
    attachedImages.value = msg.images.map(img => ({ ...img }))
    nextTick(() => focusEditor())
  }

  async function recallPendingMsg(msgId: string) {
    const sid = sessionId.value
    if (!sid) return
    // 投影条目（主进程队列）：召回 = 删除该行 + 载荷摊回编辑器
    const delivery = queueStore.deliveriesOf(sid).find(d => d.id === msgId)
    if (delivery && delivery.status === 'queued') {
      const result = await queueStore.runCommand<{ recalled: boolean }>({
        type: 'queue.recall',
        deliveryId: msgId,
      })
      if (result?.recalled) applyPendingSnapshot(deliveryToPending(delivery))
      return
    }
    // 内存队列（降级路径）：旧行为
    const recalled = turnStore.recallPendingMessage(sid, msgId)
    if (recalled) applyPendingSnapshot(recalled)
  }

  async function removePendingMsg(msgId: string) {
    const sid = sessionId.value
    if (!sid) return
    const persisted = queueStore.deliveriesOf(sid).some(d => d.id === msgId)
    if (persisted) {
      await queueStore.runCommand({ type: 'queue.cancel', deliveryId: msgId })
      return
    }
    turnStore.removePendingMessage(sid, msgId)
  }

  async function sendPendingNow(msgId: string) {
    const sid = sessionId.value
    if (!sid) return
    const persisted = queueStore.deliveriesOf(sid).find(d => d.id === msgId)
    if (persisted && persisted.status === 'queued') {
      // 有在飞回合：插话通道（安全点打断，收口后接棒）。没有在飞回合时
      // steerPendingMessage 返回 false —— 直接召回后按普通发送走。
      if (turnStore.steerPendingMessage(sid, msgId)) return
      const result = await queueStore.runCommand<{ recalled: boolean }>({
        type: 'queue.recall',
        deliveryId: msgId,
      })
      if (!result?.recalled) return
      const pending = deliveryToPending(persisted)
      const allAttachments = collectAllAttachments(
        pending.attachments.map(f => ({ ...f })),
        pending.images.map(img => ({ ...img })),
      )
      onSend(pending.content, allAttachments)
      return
    }
    // 内存队列（降级路径）：旧行为
    if (turnStore.steerPendingMessage(sid, msgId)) return
    const recalled = turnStore.recallPendingMessage(sid, msgId)
    if (!recalled) return
    const allAttachments = collectAllAttachments(
      recalled.attachments.map(f => ({ ...f })),
      recalled.images.map(img => ({ ...img })),
    )
    onSend(recalled.content, allAttachments)
  }

  return {
    currentPendingMessages,
    applyPendingSnapshot,
    recallPendingMsg,
    removePendingMsg,
    sendPendingNow,
  }
}
