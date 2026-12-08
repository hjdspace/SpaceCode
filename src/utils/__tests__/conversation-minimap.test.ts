import { describe, expect, it } from 'vitest'
import type { Message } from '@/types'
import {
  buildConversationMinimapMarkers,
  CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS,
} from '../conversation-minimap'

const message = (patch: Partial<Message>): Message => ({
  id: 'm1',
  role: 'assistant',
  content: '',
  timestamp: 0,
  ...patch,
} as Message)

describe('buildConversationMinimapMarkers preview cache', () => {
  it('正文未变时复用缓存，正文变化后预览同步更新', () => {
    const msg = message({ content: '  第一段内容  ' })

    const first = buildConversationMinimapMarkers([msg])
    expect(first[0].preview).toBe('第一段内容')

    // 缓存命中：不重新 trim/slice，但结果必须与前一次一致
    const second = buildConversationMinimapMarkers([msg])
    expect(second[0].preview).toBe('第一段内容')

    // 正文替换后必须失效（流式追加的常见路径）
    msg.content = '第二段内容'
    const third = buildConversationMinimapMarkers([msg])
    expect(third[0].preview).toBe('第二段内容')
  })

  it('预览仍受长度上限约束，相邻 assistant 消息合并', () => {
    const long = 'x'.repeat(CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS + 50)
    const a = message({ id: 'a', content: long })
    const b = message({ id: 'b', content: '后续片段' })

    const markers = buildConversationMinimapMarkers([a, b])

    expect(markers).toHaveLength(1)
    expect(markers[0].id).toBe('a')
    expect(markers[0].preview).toHaveLength(CONVERSATION_MINIMAP_PREVIEW_MAX_CHARS)
  })
})
