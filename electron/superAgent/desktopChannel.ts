/**
 * #101：desktop 的 Outbox 通道适配器。
 *
 * 人可见的受控 reply 落到 Router 会话（IM 气泡）：主进程用稳定的 messageId 推
 * 一次气泡，渲染端按 id 去重，因此崩溃在「已推送、回执未写回」窗口重投时不会
 * 出现第二个气泡。内部 Effect（launch/delivery/relay/reviewReminder）不走这条
 * 人可见通道，直接 gone，避免误发到对话里。
 *
 * acknowledgement 也不推气泡：桌面上它必然与 Router 自己的回复撞车（建单发生在
 * Router 那一轮里，人当场就能看到「已建单」），计划展开出的 N 张工单还会各推
 * 一条同样的话；正文引用的又是人消息原文（含宿主注入段），对人是纯噪音。
 * 受控回执照常入队落库并回 sent —— 授权链与审计要的是那条领域事实，不是气泡。
 */
import type { SuperAgentOutboxMessage } from './model'
import type { SuperAgentOutboxChannel, SuperAgentOutboxSendOutcome } from './outbox'

export const DESKTOP_OUTBOX_CHANNEL = 'desktop'

export interface SuperAgentDesktopOutboxChannelOptions {
  /** 把一条 reply 作为气泡推到 Router 会话；同步抛错视为瞬时失败。 */
  push: (message: SuperAgentOutboxMessage) => void
}

export function createSuperAgentDesktopOutboxChannel(
  options: SuperAgentDesktopOutboxChannelOptions,
): SuperAgentOutboxChannel {
  /** messageId → 平台回执。同进程内的幂等；跨进程由稳定派生回执兜底。 */
  const receipts = new Map<string, string>()

  return async (message: SuperAgentOutboxMessage): Promise<SuperAgentOutboxSendOutcome> => {
    if (message.payload.kind !== 'reply') {
      return { outcome: 'gone', error: 'desktopChannelReplyOnly' }
    }
    const delivered = receipts.get(message.messageId)
    if (delivered !== undefined) return { outcome: 'sent', receipt: delivered }
    const receipt = `desktop:${message.messageId}`
    if (message.payload.replyType === 'acknowledgement') {
      receipts.set(message.messageId, receipt)
      return { outcome: 'sent', receipt }
    }
    try {
      options.push(message)
    } catch (err) {
      return {
        outcome: 'waiting',
        error: err instanceof Error ? err.message : 'desktopPushFailed',
      }
    }
    receipts.set(message.messageId, receipt)
    return { outcome: 'sent', receipt }
  }
}
