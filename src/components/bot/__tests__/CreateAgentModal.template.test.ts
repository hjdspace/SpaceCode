/**
 * CreateAgentModal 内置模板本地化：
 *
 * 中文环境点选内置助手后名称取中文字段；指令栏填模板的完整 prompt 正文
 *（不再用一句话描述代替）。角色栏曾直接写入英文 category 码（如 architect），
 * 创建出的队友在侧边栏与 DM 空态卡上都显示英文。
 */
import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const H = vi.hoisted(() => ({
  locale: 'zh-CN',
  commands: [] as Array<Record<string, unknown>>,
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
            model: 'claude-opus-4',
            skills: ['officecli'],
            mcps: ['github'],
            permission: 'acceptEdits',
          },
        ],
      })),
      getInstalled: vi.fn(async () => ({ agents: [] })),
    },
    team: {
      command: vi.fn(async (command: Record<string, unknown>) => {
        H.commands.push(command)
        return { ok: true, value: { id: 'tm-1', name: 'x' } }
      }),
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
  it('中文环境点选模板后名称使用中文字段，指令取完整 prompt 正文', async () => {
    H.locale = 'zh-CN'
    const wrapper = await mountAndUseFirstTemplate()

    expect((wrapper.get('[data-testid="create-agent-name"]').element as HTMLInputElement).value).toBe('系统架构师')
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe('full prompt')
  })

  it('英文环境仍使用英文字段', async () => {
    H.locale = 'en-US'
    const wrapper = await mountAndUseFirstTemplate()

    expect((wrapper.get('[data-testid="create-agent-name"]').element as HTMLInputElement).value).toBe('architect')
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe('full prompt')
  })

  /**
   * 「设置 → 个人助手团队」页删除后，模板导入只剩这里；原页面会带过来的
   * 模型 / 技能 / MCP / 权限 / 角色标签都必须在创建命令里出现。
   */
  it('点选模板后创建命令带上模板的模型、技能、MCP、权限与角色标签', async () => {
    H.locale = 'zh-CN'
    H.commands = []
    const wrapper = await mountAndUseFirstTemplate()
    await wrapper.find('form').trigger('submit')
    await flushPromises()

    expect(H.commands).toHaveLength(1)
    const command = H.commands[0] as {
      teammate: Record<string, unknown>
    }
    expect(command.teammate).toMatchObject({
      name: '系统架构师',
      title: '负责系统设计、可扩展性与技术决策的软件架构专家',
      model: 'claude-opus-4',
      skills: ['officecli'],
      mcpServers: ['github'],
      permissionProfile: 'acceptEdits',
    })
  })
})
