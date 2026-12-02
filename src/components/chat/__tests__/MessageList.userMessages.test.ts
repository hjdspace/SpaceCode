import { beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent } from 'vue'
import { mount, config } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { createPinia, setActivePinia } from 'pinia'
import MessageList from '../MessageList.vue'
import type { Message } from '@/types'
import zhCN from '@/i18n/locales/zh-CN'
import enUS from '@/i18n/locales/en-US'

const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  fallbackLocale: 'en-US',
  messages: { 'zh-CN': zhCN, 'en-US': enUS },
})
const rootPinia = createPinia()
config.global.plugins = [i18n, rootPinia]

const MessageItemStub = defineComponent({
  name: 'MessageItem',
  props: {
    message: { type: Object, required: true },
    canRewind: { type: Boolean, default: undefined },
  },
  template: '<div class="message-item-stub">{{ message.content }}</div>',
})

const STUBS = {
  MessageItem: MessageItemStub,
  AgentTimeline: true,
  ArtifactSummaryCard: true,
  ExtensionDialogCard: true,
  DesignBlocks: true,
  CurrentTurnChangeCard: true,
  GenuiCardGroup: true,
  ConversationMinimap: true,
  LoadingState: true,
}

function mountList(messages: Message[]) {
  return mount(MessageList, {
    props: { messages, loading: false, sessionId: 'sid-a' },
    global: { stubs: STUBS },
  })
}

describe('MessageList 用户消息渲染', () => {
  beforeEach(() => {
    setActivePinia(rootPinia)
    ;(HTMLElement.prototype as unknown as { scrollTo: () => void }).scrollTo = vi.fn()
  })

  it('连续用户消息全部渲染，不只渲染分组首条', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: '/model sonnet', timestamp: 1 },
      { id: 'u2', role: 'user', content: '提交', timestamp: 2 },
      { id: 'a1', role: 'assistant', content: '已提交', timestamp: 3 },
    ]

    const wrapper = mountList(messages)
    const rendered = wrapper.findAll('.message-item-stub').map(node => node.text())

    expect(rendered).toEqual(['/model sonnet', '提交'])
  })

  it('只有最后一条消息不可回滚，组内更早的消息保持可回滚', () => {
    const messages: Message[] = [
      { id: 'u1', role: 'user', content: '第一条', timestamp: 1 },
      { id: 'u2', role: 'user', content: '第二条', timestamp: 2 },
    ]

    const wrapper = mountList(messages)
    const items = wrapper.findAllComponents(MessageItemStub)

    expect(items[0].props('canRewind')).toBe(true)
    expect(items[1].props('canRewind')).toBe(false)
  })
})
