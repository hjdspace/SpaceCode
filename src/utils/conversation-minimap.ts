import type { Message } from '@/types'

export type ConversationMinimapMarker = {
  id: string
  role: 'user' | 'assistant'
  preview: string
}

export const CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS = 280

/**
 * Determine whether the minimap should render.
 * Only show when there are at least 2 markers and the content overflows,
 * or when there is earlier history to reveal.
 */
export function shouldRenderConversationMinimap({
  markerCount,
  overflows,
  hasEarlier,
}: {
  markerCount: number
  overflows: boolean
  hasEarlier: boolean
}): boolean {
  return hasEarlier || (markerCount >= 2 && overflows)
}

function appendPreview(current: string, next: string): string {
  if (!next || current.length >= CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS) {
    return current
  }
  return `${current}${current ? '\n\n' : ''}${next}`.slice(
    0,
    CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS,
  )
}

/**
 * 消息预览缓存：流式期间 markers 会被反复重建，若每条消息都重新 trim + slice，
 * 长会话每次节流窗口都要把全部历史文本扫一遍。消息对象在会话内保持同一引用，
 * 只在正文变化时重新截取（用正文引用比较，未变的消息直接复用缓存）。
 */
const previewCache = new WeakMap<Message, { content: string; preview: string }>()

function messagePreview(message: Message): string {
  const content = message.content || ''
  const cached = previewCache.get(message)
  if (cached && cached.content === content) return cached.preview
  const preview = content.trim().slice(0, CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS)
  previewCache.set(message, { content, preview })
  return preview
}

/**
 * Build one user marker and one assistant marker per conversational turn.
 * Consecutive assistant messages are merged into a single marker.
 */
export function buildConversationMinimapMarkers(
  messages: Message[],
): ConversationMinimapMarker[] {
  const markers: ConversationMinimapMarker[] = []
  let assistantMarkerIndex: number | null = null

  for (const message of messages) {
    if (message.role === 'user') {
      markers.push({
        id: message.id,
        role: 'user',
        preview: messagePreview(message),
      })
      assistantMarkerIndex = null
      continue
    }
    if (message.role !== 'assistant') continue

    const content = messagePreview(message)
    if (!content) continue
    if (assistantMarkerIndex === null) {
      markers.push({
        id: message.id,
        role: 'assistant',
        preview: content.slice(0, CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS),
      })
      assistantMarkerIndex = markers.length - 1
      continue
    }

    const marker = markers[assistantMarkerIndex]
    marker.preview = appendPreview(marker.preview, content)
  }

  return markers
}
