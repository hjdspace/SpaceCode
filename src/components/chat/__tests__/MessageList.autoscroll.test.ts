import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { defineComponent, nextTick } from 'vue'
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
  props: {
    messages: { type: Array, required: true },
    loading: Boolean,
  },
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
}

function assistant(id: string): Message {
  return {
    id,
    role: 'assistant',
    content: id,
    timestamp: 1,
    timelineEvents: [{ id: `${id}-text`, type: 'text', timestamp: 1, status: 'completed', content: id }],
  }
}

function user(id: string): Message {
  return { id, role: 'user', content: id, timestamp: 2 }
}

async function flushRaf() {
  // scrollToBottom 在 rAF 里执行滚动、再下一帧清除 isProgrammaticScrolling 标志
  await new Promise(resolve => requestAnimationFrame(resolve))
  await new Promise(resolve => requestAnimationFrame(resolve))
}

// jsdom 没有 ResizeObserver：手动实现一份，方便触发「内容高度变化」
class FakeResizeObserver {
  static instances: FakeResizeObserver[] = []
  readonly targets = new Set<Element>()

  constructor(private readonly cb: ResizeObserverCallback) {
    FakeResizeObserver.instances.push(this)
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

  trigger() {
    this.cb([], this as unknown as ResizeObserver)
  }
}

function findContentObserver(container: Element): FakeResizeObserver | undefined {
  return FakeResizeObserver.instances.find(observer => observer.targets.has(container))
}

async function mountList(messages: Message[], sessionId: string) {
  const wrapper = mount(MessageList, {
    props: { messages, loading: false, sessionId },
    global: { stubs: STUBS },
  })
  const el = wrapper.find('.message-list').element as HTMLElement
  const scrollTo = vi.fn()
  el.scrollTo = scrollTo
  // jsdom 没有布局：手动给出距底 400px 的滚动 metrics
  Object.defineProperty(el, 'scrollHeight', { value: 1000, configurable: true })
  Object.defineProperty(el, 'clientHeight', { value: 500, configurable: true })
  Object.defineProperty(el, 'scrollTop', { value: 100, configurable: true })
  // 消耗掉 onMounted 的 scrollToBottom rAF，避免污染后续断言
  await flushRaf()
  scrollTo.mockClear()
  return { wrapper, el, scrollTo }
}

describe('MessageList 自动滚动', () => {
  beforeEach(() => {
    setActivePinia(rootPinia)
    // jsdom 没实现 Element.scrollTo
    ;(HTMLElement.prototype as unknown as { scrollTo: () => void }).scrollTo = vi.fn()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    FakeResizeObserver.instances = []
  })

  it('回合结束后自动滚动被关掉时，发送新消息强制回底；流式期间向上滚动仍可打断', async () => {
    const { wrapper, el, scrollTo } = await mountList([user('u1'), assistant('m1')], 'sid-a')

    // 模拟回合结束时视口被推离底部（工具组折叠/卡片追加）→ 自动滚动被关闭
    el.dispatchEvent(new Event('scroll'))
    await nextTick()

    // 关闭状态下追加 assistant 流式内容不应滚动 —— 用户在回溯历史，打断机制生效
    await wrapper.setProps({ messages: [user('u1'), assistant('m1'), assistant('m2')] })
    await flushRaf()
    expect(scrollTo).not.toHaveBeenCalled()

    // 用户发送新消息 → 强制恢复自动滚动并回底
    await wrapper.setProps({
      messages: [user('u1'), assistant('m1'), assistant('m2'), user('u2')],
    })
    await flushRaf()
    expect(scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: 'auto' })
  })

  it('user 消息与 assistant 占位落在同一次 flush 时也回底', async () => {
    const { wrapper, el, scrollTo } = await mountList([user('u1'), assistant('m1')], 'sid-a')

    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(scrollTo).not.toHaveBeenCalled()

    // beginTurn 紧跟 append：末尾恒为 assistant 占位，按「末尾是 user」判断会漏
    await wrapper.setProps({
      messages: [
        user('u1'),
        assistant('m1'),
        user('u2'),
        { id: 'm2', role: 'assistant', content: '', timestamp: 3 },
      ],
    })
    await flushRaf()
    expect(scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: 'auto' })
    wrapper.unmount()
  })

  it('跟随状态下内容高度变化（回合卡片/工具组）会贴底', async () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const { wrapper, scrollTo } = await mountList([user('u1'), assistant('m1')], 'sid-a')
    const observer = findContentObserver(wrapper.find('.messages-container').element)
    expect(observer).toBeTruthy()

    scrollTo.mockClear()
    observer!.trigger()
    await flushRaf()
    expect(scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: 'auto' })
    wrapper.unmount()
  })

  it('用户滚离底部后，内容高度变化不抢滚动位置', async () => {
    vi.stubGlobal('ResizeObserver', FakeResizeObserver)
    const { wrapper, el, scrollTo } = await mountList([user('u1'), assistant('m1')], 'sid-a')
    const observer = findContentObserver(wrapper.find('.messages-container').element)
    expect(observer).toBeTruthy()

    // 距底 400px → 关闭自动跟随
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    scrollTo.mockClear()

    observer!.trigger()
    await flushRaf()
    expect(scrollTo).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('切换会话时末尾即使出现 user 消息也不强制回底（滚动位置由恢复逻辑负责）', async () => {
    const { wrapper, el, scrollTo } = await mountList([user('u1'), assistant('m1')], 'sid-a')

    // 自动滚动处于关闭状态，切换到末尾恰好是等待回复 user 消息的另一会话
    el.dispatchEvent(new Event('scroll'))
    await nextTick()

    await wrapper.setProps({
      messages: [user('x1'), assistant('x2'), user('x3')],
      sessionId: 'sid-b',
    })
    await flushRaf()

    // 会话切换路径不应触发「新消息强制回底」
    expect(scrollTo).not.toHaveBeenCalled()
  })

  it('暴露「回到最新消息」能力：滚动离底后可平滑回底，并在收尾后恢复自动跟随', async () => {
    const { wrapper, el, scrollTo } = await mountList([user('u1'), assistant('m1')], 'sid-a')
    const vm = wrapper.vm as unknown as { isAtLatest: boolean; scrollToLatest: () => void }

    // 用户向上滚，离底 400px → 自动跟随关闭
    el.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(vm.isAtLatest).toBe(false)

    vm.scrollToLatest()
    expect(scrollTo).toHaveBeenCalledWith({ top: 1000, behavior: 'smooth' })

    // 平滑滚动到到底部后 scrollend 收尾，恢复自动跟随（后续流式输出继续贴底）
    Object.defineProperty(el, 'scrollTop', { value: 500, configurable: true })
    el.dispatchEvent(new Event('scrollend'))
    await nextTick()
    expect(vm.isAtLatest).toBe(true)

    wrapper.unmount()
  })
})
