/**
 * SessionList 的项目分组契约：
 *  - 已登记但没有可见会话的项目也要出组头 —— 「添加项目」唯一的可见反馈就是侧栏，
 *    只按会话分组会让用户以为目录没加上；
 *  - 分组 memo 的键必须覆盖「每条会话的目录」，否则中间会话原地换目录
 *    （switchWorkAssistant、远端消息写入）会命中旧分组，新项目永远不出现。
 */
import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { Session } from '@/types'
import SessionList from '../SessionList.vue'

vi.mock('vue-i18n', () => ({
  createI18n: () => ({ global: { locale: { value: 'zh-CN' }, t: (key: string) => key } }),
  useI18n: () => ({ t: (key: string) => key, locale: { value: 'zh-CN' } }),
}))

// SessionListItem 会拉进缩略图 tooltip 与 svg raw，这里只关心分组，换成空实现。
vi.mock('../SessionListItem.vue', () => ({
  default: {
    name: 'SessionListItem',
    props: ['session'],
    template: '<div class="session-item">{{ session.title }}</div>',
  },
}))

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: overrides.id ?? Math.random().toString(36).slice(2),
    title: '会话',
    messages: [],
    createdAt: 1,
    updatedAt: 1,
    processStatus: 'none',
    isTabOpen: true,
    lastActivityAt: 1,
    ...overrides,
  }
}

function mountList(sessions: Session[], projects: string[] = []) {
  return mount(SessionList, {
    props: {
      sessions,
      projects,
      currentProject: '',
      showRemoveButton: true,
    },
  })
}

function groupNames(wrapper: ReturnType<typeof mountList>): string[] {
  return wrapper.findAll('.folder-name').map(node => node.text())
}

describe('SessionList project groups', () => {
  it('renders a header for a registered project that has no visible session yet', () => {
    const wrapper = mountList([session({ id: 'a', workingDirectory: 'D:\\old-proj' })], [
      'D:\\old-proj',
      'D:\\new-proj',
    ])

    expect(groupNames(wrapper)).toEqual(expect.arrayContaining(['old-proj', 'new-proj']))
    // 空项目组不该凭空多出会话条目
    const newGroup = wrapper
      .findAll('.project-group')
      .find(node => node.find('.folder-name').text() === 'new-proj')
    expect(newGroup?.findAll('.session-item')).toHaveLength(0)
  })

  it('does not duplicate a project that already has sessions', () => {
    const wrapper = mountList([session({ id: 'a', workingDirectory: 'D:\\same' })], ['D:\\same'])

    expect(groupNames(wrapper)).toEqual(['same'])
  })

  it('rebuilds groups when a session directory changes in place', async () => {
    const first = session({ id: 'a', workingDirectory: 'D:\\old-proj' })
    const second = session({ id: 'b', workingDirectory: 'D:\\old-proj' })
    const wrapper = mountList([first, second])

    expect(groupNames(wrapper)).toEqual(['old-proj'])

    // 原地改目录：数组长度与首尾 id 都不变，只有目录变了
    first.workingDirectory = 'D:\\new-proj'
    await wrapper.setProps({ sessions: [{ ...first }, { ...second }] })
    await flushPromises()

    expect(groupNames(wrapper).sort()).toEqual(['new-proj', 'old-proj'])
  })
})
