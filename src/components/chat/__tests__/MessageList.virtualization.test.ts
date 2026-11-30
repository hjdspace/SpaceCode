import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

const AgentTimelineStub = defineComponent({
  name: 'AgentTimeline',
  props: { messages: { type: Array, required: true }, loading: Boolean },
  template: '<div class="agent-timeline-stub" />',
})

const STUBS = {
  AgentTimeline: AgentTimelineStub,
  MessageItem: true,
  DesignBlocks: true,
  CurrentTurnChangeCard: true,
  ArtifactSummaryCard: true,
  ConversationMinimap: true,
  LoadingState: true,
  ExtensionDialogCard: true,
  GenuiCardGroup: true,
}

type ResizeCallback = (entries: ResizeObserverEntry[]) => void
const observers: ResizeObserverStub[] = []

class ResizeObserverStub {
  targets = new Set<Element>()
  constructor(readonly callback: ResizeCallback) {
    observers.push(this)
  }
  observe(el: Element) {
    this.targets.add(el)
  }
  unobserve(el: Element) {
    this.targets.delete(el)
  }
  disconnect() {
    this.targets.clear()
  }
  fire(entries: ResizeObserverEntry[] = []) {
    this.callback(entries)
  }
}

function assistant(id: string, timestamp: number): Message {
  return {
    id,
    role: 'assistant',
    content: `回答 ${id}`,
    timestamp,
    timelineEvents: [
      { id: `${id}-text`, type: 'text', timestamp, status: 'completed', content: `回答 ${id}` },
    ],
  }
}

function buildMessages(turns: number): Message[] {
  const messages: Message[] = []
  for (let i = 0; i < turns; i += 1) {
    messages.push({ id: `u${i}`, role: 'user', content: `问题 ${i}`, timestamp: i * 2 })
    messages.push(assistant(`a${i}`, i * 2 + 1))
  }
  return messages
}

async function flushRaf() {
  await new Promise(resolve => requestAnimationFrame(resolve))
  await new Promise(resolve => requestAnimationFrame(resolve))
}

function mountList(messages: Message[]) {
  return mount(MessageList, {
    props: { messages, loading: false, sessionId: 'sid-long' },
    global: { stubs: STUBS },
  })
}

describe('MessageList 长会话窗口化', () => {
  const originalScrollTo = HTMLElement.prototype.scrollTo

  beforeEach(() => {
    setActivePinia(rootPinia)
    observers.length = 0
    vi.stubGlobal('ResizeObserver', ResizeObserverStub)
    ;(HTMLElement.prototype as unknown as { scrollTo: () => void }).scrollTo = vi.fn()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    ;(HTMLElement.prototype as unknown as { scrollTo: () => void }).scrollTo = originalScrollTo
  })

  it('短会话不做窗口化，全部消息保持挂载且没有占位块', async () => {
    const wrapper = mountList(buildMessages(10))
    await flushRaf()

    expect(wrapper.findAll('.window-item')).toHaveLength(20)
    expect(wrapper.findAll('.window-spacer')).toHaveLength(0)

    wrapper.unmount()
  })

  it('长会话只挂载视口窗口与尾部，用占位块撑起剩余高度', async () => {
    const wrapper = mountList(buildMessages(70))
    await flushRaf()

    const items = wrapper.findAll('.window-item')
    expect(items.length).toBeGreaterThan(0)
    expect(items.length).toBeLessThan(140)
    expect(wrapper.findAll('.window-spacer').length).toBeGreaterThan(0)

    wrapper.unmount()
  })

  it('用户在读历史时流式追加只更新尾部，不会把视口拉回底部', async () => {
    const messages = buildMessages(70)
    const wrapper = mountList(messages)
    await flushRaf()

    const el = wrapper.find('.message-list').element as HTMLElement
    // 模拟离底 400px 的历史阅读位置
    Object.defineProperty(el, 'scrollHeight', { configurable: true, get: () => 1000 })
    Object.defineProperty(el, 'clientHeight', { configurable: true, get: () => 100 })
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => 500, set: () => {} })
    el.dispatchEvent(new Event('scroll'))
    await flushRaf()

    const scrollTo = HTMLElement.prototype.scrollTo as unknown as ReturnType<typeof vi.fn>
    scrollTo.mockClear()

    // 追加一条流式助手消息（与最后一条助手消息合并成同一分组）
    await wrapper.setProps({
      messages: [...messages, { id: 'streaming', role: 'assistant', content: '流式输出', timestamp: 999 }],
      loading: true,
    })
    await flushRaf()

    expect(scrollTo).not.toHaveBeenCalled()
    // 尾部起点（最后一条用户消息）始终在 DOM 中，历史区仍保持窗口化
    expect(wrapper.find('[data-minimap-id="u69"]').exists()).toBe(true)
    expect(wrapper.findAll('.window-item').length).toBeLessThan(140)

    wrapper.unmount()
  })

  it('滚到底部附近时，窗口与常驻尾部拼接完整，最后一条不会丢失', async () => {
    const wrapper = mountList(buildMessages(70))
    await flushRaf()

    const el = wrapper.find('.message-list').element as HTMLElement
    // jsdom 没有布局，直接固定 scrollTop 模拟用户滚到底部
    Object.defineProperty(el, 'scrollTop', { configurable: true, get: () => 999999, set: () => {} })
    el.dispatchEvent(new Event('scroll'))
    await flushRaf()

    expect(wrapper.find('[data-minimap-id="u69"]').exists()).toBe(true)
    expect(wrapper.find('[data-minimap-id="a69"]').exists()).toBe(true)
    expect(wrapper.findAll('.window-item').length).toBeLessThan(140)

    wrapper.unmount()
  })

  it('为已渲染的窗口项建立 ResizeObserver 观察，用于实测高度校正', async () => {
    const wrapper = mountList(buildMessages(70))
    await flushRaf()

    const itemObserver = observers.find(observer =>
      [...observer.targets].some(el => (el as HTMLElement).dataset?.windowKey),
    )
    expect(itemObserver).toBeDefined()
    expect([...itemObserver!.targets].every(el => (el as HTMLElement).dataset.windowKey)).toBe(true)

    wrapper.unmount()
  })

  it('实测高度变化后，自动跟随状态下补贴到新的底部', async () => {
    const wrapper = mountList(buildMessages(70))
    await flushRaf()

    const itemObserver = observers.find(observer =>
      [...observer.targets].some(target => (target as HTMLElement).dataset?.windowKey),
    )!
    const targets = [...itemObserver.targets]

    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const height = this.dataset?.windowKey ? 320 : 0
      return {
        height,
        width: 0,
        top: 0,
        left: 0,
        right: 0,
        bottom: height,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      } as unknown as DOMRect
    })

    const scrollTo = HTMLElement.prototype.scrollTo as unknown as ReturnType<typeof vi.fn>
    scrollTo.mockClear()

    // jsdom 里 scrollHeight/clientHeight 均为 0，isNearScrollBottom 判为真 → 自动跟随
    itemObserver.fire(targets.map(target => ({ target }) as unknown as ResizeObserverEntry))
    await flushRaf()
    await new Promise(resolve => setTimeout(resolve, 0))
    await flushRaf()

    expect(scrollTo).toHaveBeenCalled()

    wrapper.unmount()
  })
})
