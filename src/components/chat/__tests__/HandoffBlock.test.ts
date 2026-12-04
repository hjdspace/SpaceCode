import { describe, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'
import { createI18n } from 'vue-i18n'
import { createPinia } from 'pinia'
import HandoffBlock from '../HandoffBlock.vue'
import type { HandoffEntry } from '@/types'
import zhCN from '@/i18n/locales/zh-CN'
import enUS from '@/i18n/locales/en-US'

const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  fallbackLocale: 'en-US',
  messages: { 'zh-CN': zhCN, 'en-US': enUS },
})
const pinia = createPinia()

const entries: HandoffEntry[] = [
  {
    sourceName: 'Atlas',
    sourceColor: '#f59e0b',
    timestamp: 1700000000000,
    body: '定价页的对比交给 Scout 跟进。',
    quote: '发布节奏那部分先别动。',
    attachments: [{ name: 'pricing-watch.md', size: 6144, mimeType: 'text/markdown', path: '/tmp/pricing.md' }],
  },
  {
    sourceName: 'Pulse',
    sourceColor: '#8b5cf6',
    timestamp: 1700000001000,
    body: 'Signals 里看到两条定价变动。',
  },
]

function mountBlock(props: { entries: HandoffEntry[] }) {
  return mount(HandoffBlock, {
    props,
    global: {
      plugins: [i18n, pinia],
      stubs: { Transition: false },
    },
  })
}

describe('HandoffBlock', () => {
  it('renders collapsed by default', () => {
    const wrapper = mountBlock({ entries })
    const head = wrapper.find('.handoff-head')
    expect(head.attributes('aria-expanded')).toBe('false')
    expect(wrapper.find('.handoff-body').isVisible()).toBe(false)
  })

  it('shows source name and count in collapsed header', () => {
    const wrapper = mountBlock({ entries })
    const headerText = wrapper.find('.handoff-head').text()
    expect(headerText).toContain('Atlas')
    // Two entries → shows count
    expect(headerText).toContain('2')
  })

  it('expands on click and shows body content', async () => {
    const wrapper = mountBlock({ entries })
    await wrapper.find('.handoff-head').trigger('click')
    expect(wrapper.find('.handoff-head').attributes('aria-expanded')).toBe('true')
    const body = wrapper.find('.handoff-body')
    expect(body.isVisible()).toBe(true)
    expect(body.text()).toContain('定价页的对比交给 Scout 跟进')
    expect(body.text()).toContain('Signals 里看到两条定价变动')
  })

  it('shows quote block when entry has quote', async () => {
    const wrapper = mountBlock({ entries })
    await wrapper.find('.handoff-head').trigger('click')
    expect(wrapper.find('.handoff-quote').exists()).toBe(true)
    expect(wrapper.find('.handoff-quote').text()).toContain('发布节奏那部分先别动')
  })

  it('renders attachment with name and size', async () => {
    const wrapper = mountBlock({ entries })
    await wrapper.find('.handoff-head').trigger('click')
    const attach = wrapper.find('.handoff-attach')
    expect(attach.exists()).toBe(true)
    expect(attach.text()).toContain('pricing-watch.md')
    expect(attach.text()).toContain('6.0 KB')
  })

  it('collapses back on second click', async () => {
    const wrapper = mountBlock({ entries })
    const head = wrapper.find('.handoff-head')
    await head.trigger('click')
    expect(head.attributes('aria-expanded')).toBe('true')
    await head.trigger('click')
    expect(head.attributes('aria-expanded')).toBe('false')
  })

  it('handles empty entries gracefully', () => {
    const wrapper = mountBlock({ entries: [] })
    expect(wrapper.find('.handoff-head').exists()).toBe(true)
    expect(wrapper.find('.handoff-head').attributes('aria-expanded')).toBe('false')
  })

  it('keyboard Enter toggles expansion', async () => {
    const wrapper = mountBlock({ entries })
    const head = wrapper.find('.handoff-head')
    await head.trigger('keydown.enter')
    expect(head.attributes('aria-expanded')).toBe('true')
  })
})
