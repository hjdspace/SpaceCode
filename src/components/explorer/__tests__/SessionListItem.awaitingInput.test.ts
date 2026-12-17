/**
 * 会话条目左侧状态灯：引擎停在等用户处理时必须是黄色叹号，而不是继续转圈。
 * 之前提问期间 processStatus 仍是 active，条目一直显示 spinner，用户看不出
 * 「卡在等我」和「正在跑」的区别。
 */
import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import type { Session } from '@/types'
import SessionListItem from '../SessionListItem.vue'

vi.mock('vue-i18n', () => ({
  createI18n: () => ({ global: { locale: { value: 'zh-CN' }, t: (key: string) => key } }),
  useI18n: () => ({ t: (key: string) => key }),
}))

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 's1',
    title: 'Session',
    messages: [],
    createdAt: 1,
    updatedAt: 2,
    processStatus: 'none',
    isTabOpen: true,
    lastActivityAt: 2,
    ...overrides,
  }
}

function mountItem(props: { processStatus?: Session['processStatus']; awaitingInput: boolean }) {
  return mount(SessionListItem, {
    props: {
      session: session(),
      isActive: false,
      isHovered: false,
      isDeleting: false,
      isStreaming: false,
      awaitingInput: props.awaitingInput,
      processStatus: props.processStatus ?? 'none',
      formatRelativeTime: () => 'now',
    },
    global: { stubs: { SessionThumbnailTooltip: true } },
  })
}

describe('SessionListItem awaiting-input indicator', () => {
  it('replaces the spinner with a warning mark while the engine waits on the user', () => {
    const wrapper = mountItem({ processStatus: 'active', awaitingInput: true })

    expect(wrapper.find('.awaiting-indicator').exists()).toBe(true)
    expect(wrapper.find('.awaiting-indicator').text()).toBe('!')
    expect(wrapper.find('.awaiting-indicator').attributes('title')).toBe('explorer.awaitingInput')
    expect(wrapper.find('.spinning-indicator').exists()).toBe(false)
  })

  it('keeps the spinner when the engine is merely running', () => {
    const wrapper = mountItem({ processStatus: 'active', awaitingInput: false })

    expect(wrapper.find('.spinning-indicator').exists()).toBe(true)
    expect(wrapper.find('.awaiting-indicator').exists()).toBe(false)
  })
})
