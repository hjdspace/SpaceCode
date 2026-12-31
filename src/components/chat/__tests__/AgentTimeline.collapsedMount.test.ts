/**
 * 折叠的工具组不挂载组内卡片。
 *
 * 折叠此前只是 CSS 把高度压成 0：一个 262 条消息的会话有 40 个折叠组，组内 354 张
 * 工具卡仍然全部挂载（滚动区 12,154 个 DOM 节点），切会话的单个长任务 1.5s。
 * 现在折叠即卸载；收起动画期间保留，动画结束后再卸载，动画不变。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount, config } from '@vue/test-utils'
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
/** 与组件样式里收起动画的时长一致 */
const COLLAPSE_ANIMATION_MS = 300

function mountTimeline(messages: Message[], loading = false) {
  return mount(AgentTimeline, {
    props: { messages, loading },
    global: { stubs: STUBS },
  })
}

const loopMessage: Message = {
  id: 'm1',
  role: 'assistant',
  content: '',
  timestamp: Date.now(),
  toolCalls: [{ id: 'tool-1', name: 'UnknownTool', input: {}, status: 'completed', startTime: 1, endTime: 2 }],
  timelineEvents: [
    { id: 'r1', type: 'reasoning', timestamp: 1, status: 'completed', content: '先看看文件' },
    { id: 'tool-tool-1', type: 'tool_call', timestamp: 2, status: 'completed', toolCallId: 'tool-1' },
  ],
}

describe('AgentTimeline 折叠组的卡片挂载', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers()
  })
  afterEach(() => vi.useRealTimers())

  it('历史轮次以折叠态渲染时不挂载组内卡片，展开后才挂载', async () => {
    const wrapper = mountTimeline([loopMessage])
    expect(wrapper.find('.tool-group__summary').exists()).toBe(true)
    expect(wrapper.findAllComponents({ name: 'ReasoningCard' })).toHaveLength(0)

    await wrapper.find('.tool-group__summary .tool-group__toggle').trigger('click')

    expect(wrapper.findAllComponents({ name: 'ReasoningCard' })).toHaveLength(1)
  })

  it('回合结束时自动折叠：收起动画期间保留卡片，动画结束后卸载', async () => {
    const wrapper = mountTimeline([loopMessage], true)
    expect(wrapper.findAllComponents({ name: 'ReasoningCard' })).toHaveLength(1)

    await wrapper.setProps({ loading: false })
    expect(wrapper.find('.tool-group__summary').exists()).toBe(true)
    expect(wrapper.findAllComponents({ name: 'ReasoningCard' })).toHaveLength(1)

    vi.advanceTimersByTime(COLLAPSE_ANIMATION_MS)
    await flushPromises()

    expect(wrapper.findAllComponents({ name: 'ReasoningCard' })).toHaveLength(0)
  })

  it('收起动画结束前重新展开的组不卸载卡片', async () => {
    const wrapper = mountTimeline([loopMessage], true)
    await wrapper.setProps({ loading: false })
    await wrapper.find('.tool-group__summary .tool-group__toggle').trigger('click')
    expect(wrapper.findAllComponents({ name: 'ReasoningCard' })).toHaveLength(1)

    vi.advanceTimersByTime(COLLAPSE_ANIMATION_MS)
    await nextTick()

    expect(wrapper.findAllComponents({ name: 'ReasoningCard' })).toHaveLength(1)
  })
})
