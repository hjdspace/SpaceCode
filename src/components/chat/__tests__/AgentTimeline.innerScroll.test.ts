import { describe, it, expect, beforeEach } from 'vitest'
import { mount, config } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createI18n } from 'vue-i18n'
import { createPinia, setActivePinia } from 'pinia'
import AgentTimeline from '../AgentTimeline.vue'
import type { Message } from '@/types'
import zhCN from '@/i18n/locales/zh-CN'
import enUS from '@/i18n/locales/en-US'

const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  fallbackLocale: 'en-US',
  messages: { 'zh-CN': zhCN, 'en-US': enUS },
})
config.global.plugins = [i18n, createPinia()]

const STUBS = ['MarkdownRenderer', 'ReasoningCard', 'TurnSummaryBar', 'LoadingState', 'ErrorCard']

/**
 * 展开的工具组限高后内部滚动：流式期间新事件追加到底部，滚动条必须跟着走，
 * 除非用户自己往上翻过。jsdom 不做布局，这里手动给 clip 定义 scrollHeight /
 * clientHeight 来模拟「内容早已溢出」的状态。
 */
function buildMessage(toolIds: string[]): Message {
  return {
    id: 'm1',
    role: 'assistant',
    content: '',
    timestamp: 1,
    toolCalls: toolIds.map(id => ({
      id,
      name: 'UnknownTool',
      input: { file_path: `src/${id}.ts` },
      status: 'completed' as const,
      startTime: 1,
      endTime: 2,
    })),
    timelineEvents: toolIds.flatMap(id => [
      { id: `r-${id}`, type: 'reasoning', timestamp: 1, status: 'completed' as const, content: `想 ${id}` },
      { id: `tool-${id}`, type: 'tool_call', timestamp: 2, status: 'completed' as const, toolCallId: id },
    ]),
  }
}

function mountExpandedGroup(messages: Message[]) {
  const wrapper = mount(AgentTimeline, {
    props: { messages, loading: true },
    global: { stubs: STUBS },
  })
  const clip = wrapper.find('.tool-group__expand-clip').element as HTMLElement
  Object.defineProperty(clip, 'scrollHeight', { configurable: true, value: 1000 })
  Object.defineProperty(clip, 'clientHeight', { configurable: true, value: 200 })
  return { wrapper, clip }
}

describe('AgentTimeline 展开组内部滚动跟随', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('新事件追加时滚到最新内容', async () => {
    const { wrapper, clip } = mountExpandedGroup([buildMessage(['a', 'b'])])

    await wrapper.setProps({ messages: [buildMessage(['a', 'b', 'c'])] })
    await nextTick()

    expect(clip.scrollTop).toBe(1000)
  })

  it('用户往上翻之后不再强制跟随，回到底部才恢复', async () => {
    const { wrapper, clip } = mountExpandedGroup([buildMessage(['a', 'b'])])

    clip.scrollTop = 300 // 离底 500px，超出阈值
    await wrapper.find('.tool-group__expand-clip').trigger('scroll')

    await wrapper.setProps({ messages: [buildMessage(['a', 'b', 'c'])] })
    await nextTick()
    expect(clip.scrollTop).toBe(300)

    clip.scrollTop = 900 // 回到底部附近
    await wrapper.find('.tool-group__expand-clip').trigger('scroll')

    await wrapper.setProps({ messages: [buildMessage(['a', 'b', 'c', 'd'])] })
    await nextTick()
    expect(clip.scrollTop).toBe(1000)
  })
})
