/**
 * CreateAgentModal 内置模板本地化：
 *
 * 中文环境点选内置助手后，名称/角色/指令都应取中文字段。角色栏曾直接写入
 * 英文 category 码（如 architect），创建出的队友在侧边栏与 DM 空态卡上都显示英文。
 */
import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const H = vi.hoisted(() => ({
  locale: 'zh-CN',
}))

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
    locale: { value: H.locale },
  }),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    agents: {
      scanLibrary: vi.fn(async () => ({
        agents: [
          {
            name: 'architect',
            nameZh: '系统架构师',
            description: 'Software architecture specialist.',
            descriptionZh: '负责系统设计、可扩展性与技术决策的软件架构专家。',
            content: 'full prompt',
            sourceDir: 'lib',
            agentPath: 'lib/architect.md',
            isInstalled: false,
            category: 'architect',
          },
        ],
      })),
      getInstalled: vi.fn(async () => ({ agents: [] })),
    },
  },
}))

vi.mock('@/stores/settings', () => ({
  useSettingsStore: () => ({
    provider: 'anthropic',
    getSonnetModel: () => 'claude-sonnet-4',
  }),
}))

import CreateAgentModal from '../CreateAgentModal.vue'

async function mountAndUseFirstTemplate() {
  const wrapper = mount(CreateAgentModal, {
    global: { stubs: { TeammateAvatar: true } },
  })
  await flushPromises()
  const card = wrapper.find('.suggestion-card')
  await card.trigger('click')
  await flushPromises()
  return wrapper
}

describe('CreateAgentModal 内置模板中英文', () => {
  it('中文环境点选模板后名称、角色、指令均使用中文字段', async () => {
    H.locale = 'zh-CN'
    const wrapper = await mountAndUseFirstTemplate()

    const inputs = wrapper.findAll('input')
    expect((inputs[0].element as HTMLInputElement).value).toBe('系统架构师')
    expect((inputs[1].element as HTMLInputElement).value).toBe(
      '负责系统设计、可扩展性与技术决策的软件架构专家',
    )
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe(
      '负责系统设计、可扩展性与技术决策的软件架构专家。',
    )
  })

  it('英文环境仍使用英文字段', async () => {
    H.locale = 'en-US'
    const wrapper = await mountAndUseFirstTemplate()

    const inputs = wrapper.findAll('input')
    expect((inputs[0].element as HTMLInputElement).value).toBe('architect')
    expect((inputs[1].element as HTMLInputElement).value).toBe('Software architecture specialist')
  })
})