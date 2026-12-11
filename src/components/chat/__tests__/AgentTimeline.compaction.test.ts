import { describe, it, expect, beforeEach } from 'vitest'
import { mount, config } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { createPinia, setActivePinia } from 'pinia'
import AgentTimeline from '../AgentTimeline.vue'
import type { Message, MessageTimelineEvent } from '@/types'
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

function mountTimeline(msg: Message, loading = false) {
  return mount(AgentTimeline, {
    props: { messages: [msg], loading },
    global: { stubs: STUBS },
  })
}

function msgWithCompaction(
  status: 'running' | 'completed',
  compaction?: MessageTimelineEvent['compaction'],
): Message {
  return {
    id: 'm1',
    role: 'assistant',
    content: '',
    timestamp: Date.now(),
    timelineEvents: [
      { id: 'c1', type: 'compaction', timestamp: 1, status, ...(compaction ? { compaction } : {}) },
    ],
  }
}

describe('AgentTimeline 压缩提示条', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('运行中显示「正在压缩上下文」并带转圈动效', () => {
    const wrapper = mountTimeline(msgWithCompaction('running'), true)
    const divider = wrapper.find('.compaction-divider')
    expect(divider.exists()).toBe(true)
    expect(divider.classes()).toContain('is-running')
    expect(divider.text()).toContain('正在压缩上下文')
  })

  it('结束后置灰并展示压缩前后 token', () => {
    const wrapper = mountTimeline(
      msgWithCompaction('completed', { trigger: 'auto', preTokens: 150_000, postTokens: 32_000 }),
    )
    const divider = wrapper.find('.compaction-divider')
    expect(divider.classes()).toContain('is-completed')
    expect(divider.text()).toContain('上下文已压缩')
    expect(divider.text()).toContain('150k')
    expect(divider.text()).toContain('32k')
  })

  it('中止的压缩显示中止文案而不是失败', () => {
    const wrapper = mountTimeline(
      msgWithCompaction('completed', { trigger: 'manual', aborted: true }),
    )
    const divider = wrapper.find('.compaction-divider')
    expect(divider.classes()).toContain('is-aborted')
    expect(divider.text()).toContain('上下文压缩已中止')
  })

  it('压缩运行时不叠加通用「回复中」活动指示', () => {
    const wrapper = mountTimeline(msgWithCompaction('running'), true)
    expect(wrapper.find('.timeline-waiting').exists()).toBe(false)
  })
})