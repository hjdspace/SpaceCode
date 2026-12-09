/**
 * 队友 DM 视图（PA-08 #137）：中置区随队友切换的 DM 会话接线契约。
 *
 * 只钉关键交互（挂载测试，样式与布局交给原型与人工验收）：
 *  - 打开队友对话不 spawn：空态展示队友身份 + 输入框占位「发消息给 <名字>」，
 *    没有消息就绝不触碰引擎（startSession 零调用）；
 *  - 首条消息才创建 DM 会话并走 turn 管线（按派生出的稳定 sessionId 寻址）；
 *  - 归档队友（PA-07 遗留验收项）：DM 转只读 —— 不渲染输入框、展示归档横幅、
 *    消息仍可查看；
 *  - 切换队友时挂起当前 DM（suspendSession 落到旧会话上，不泄漏并行进程）。
 */
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { TeammateSummary } from '@/shared/channels/team'

const mocks = vi.hoisted(() => ({
  teammates: [] as TeammateSummary[],
  listAllSessions: vi.fn().mockResolvedValue([]),
  getSessionStatus: vi.fn().mockResolvedValue({ isRunning: false }),
  stop: vi.fn().mockResolvedValue(undefined),
  startSession: vi.fn().mockResolvedValue(undefined),
  suspendSession: vi.fn().mockResolvedValue(undefined),
  getFullSession: vi.fn().mockResolvedValue(null),
  getTurnCheckpoints: vi.fn().mockResolvedValue({ ok: false, checkpoints: [] }),
  /** DM 全程不产生 Ticket 的断言落点（工单只能经这两条 IPC 建） */
  superAgentCommand: vi.fn(),
  teamCommand: vi.fn(),
}))

const turnMocks = vi.hoisted(() => ({
  sendMessage: vi.fn().mockResolvedValue(undefined),
  abort: vi.fn().mockResolvedValue(undefined),
  getIsLoading: vi.fn(() => false),
  answerToolPrompt: vi.fn().mockResolvedValue(undefined),
  hasPendingPermissionForToolUse: vi.fn(() => false),
  allowPermission: vi.fn(),
  denyPermission: vi.fn(),
  submitToolAnswer: vi.fn(),
  skipToolAnswer: vi.fn(),
}))

vi.mock('vue-i18n', () => ({
  // createI18n 的桩要能撑起真实 '@/i18n' 的模块加载（settings store 会经它拉进来）：
  // i18n.global.setLocaleMessage 必须是函数，否则模块级 createI18nInstance 就炸了
  createI18n: vi.fn(() => ({
    global: { setLocaleMessage: vi.fn(), t: (key: string) => key },
  })),
  useI18n: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${Object.values(params).join(',')}` : key,
    locale: { value: 'en-US' },
  }),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    claudeCode: mocks,
    image: null,
    trace: { event: vi.fn() },
    session: { getTurnCheckpoints: mocks.getTurnCheckpoints },
    getCwd: vi.fn().mockResolvedValue(''),
    loadGuiSettings: vi.fn().mockResolvedValue({ success: true, data: null }),
    saveGuiSettings: vi.fn().mockResolvedValue({ success: true }),
    getEnv: vi.fn().mockResolvedValue(undefined),
    notifyEngineSourceChanged: vi.fn().mockResolvedValue(undefined),
    team: {
      state: vi.fn(async () => ({
        ok: true as const,
        value: {
          seq: 1,
          asOf: 0,
          teams: [],
          teammates: mocks.teammates,
          layout: { revision: 0, groups: [], memberAssignments: {}, memberOrder: [] },
        },
      })),
      onProjection: vi.fn(() => () => {}),
      command: mocks.teamCommand,
    },
    superAgent: { command: mocks.superAgentCommand },
  },
}))

vi.mock('@/stores/turn', () => ({
  useTurnStore: () => turnMocks,
}))

import ChatInput from '../../chat/ChatInput.vue'
import MessageList from '../../chat/MessageList.vue'
import TeammateAvatar from '../TeammateAvatar.vue'
import TeammateDmView from '../TeammateDmView.vue'
import { teammateDmSessionId } from '@/utils/teammateDmSessionId'

function teammate(id: string, overrides: Partial<TeammateSummary> = {}): TeammateSummary {
  return {
    id,
    teamId: 'team-default',
    name: `Agent ${id}`,
    title: '',
    instructions: `指令-${id}`,
    provider: 'anthropic',
    model: 'sonnet',
    reasoningEffort: 'high',
    avatarSeed: `teammate:${id}`,
    avatarHue: null,
    avatarColor: null,
    avatarUrl: null,
    avatarShape: null,
    avatarFace: null,
    directoryBindings: ['D:/repo'],
    skills: [],
    mcpServers: [],
    permissionProfile: 'default',
    status: 'idle',
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...overrides,
  }
}

function mountView(teammateId: string) {
  return mount(TeammateDmView, {
    props: { teammateId },
    global: {
      stubs: {
        ChatInput: true,
        // MessageList 桩掉自动滚动（jsdom 无 scrollTo）：测试只读 props，不验布局
        MessageList: {
          props: ['messages', 'loading', 'sessionId', 'readonly', 'presentation', 'assistantAuthorName'],
          template: '<div class="message-list-stub" />',
        },
        MessageItem: true,
        AgentTimeline: {
          props: ['messages'],
          template:
            '<div><div v-for="(message, index) in messages" :key="index" class="assistant-reply">{{ message.content }}</div></div>',
        },
        DesignBlocks: true,
        GenuiCardGroup: true,
        CurrentTurnChangeCard: true,
        ArtifactSummaryCard: true,
        ConversationMinimap: true,
        LoadingState: true,
        ExtensionDialogCard: true,
      },
    },
  })
}

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
  vi.clearAllMocks()
  mocks.teammates = []
  turnMocks.getIsLoading.mockImplementation(() => false)
})

describe('TeammateDmView', () => {
  it('shows the ready empty state and composer without spawning an engine', async () => {
    mocks.teammates = [teammate('tm-1', { name: 'Scout', title: 'Signals' })]
    const wrapper = mountView('tm-1')
    await flushPromises()

    // OpenBot 式就绪空态：身份卡 + 「发消息给 Scout」占位
    expect(wrapper.text()).toContain('Scout')
    expect(wrapper.findComponent(TeammateAvatar).exists()).toBe(true)
    const composer = wrapper.findComponent(ChatInput)
    expect(composer.exists()).toBe(true)
    expect(composer.props('placeholder')).toBe('team.dmComposerPlaceholder:Scout')

    // 打开队友对话不 spawn：还没发消息就绝不触碰引擎
    expect(mocks.startSession).not.toHaveBeenCalled()
  })

  it('creates the DM session and sends the first message through the turn pipeline', async () => {
    mocks.teammates = [teammate('tm-1', { name: 'Scout' })]
    const wrapper = mountView('tm-1')
    await flushPromises()

    await wrapper.findComponent(ChatInput).vm.$emit('send', '整理一下本周信号', { files: [], images: [] }, undefined)
    // 会话 id 经 Web Crypto 异步派生（crypto.subtle.digest 走线程池），CI 高负载下
    // 可能晚于 flushPromises 的 0ms 定时器；等发送真正发生再读调用参数。
    await vi.waitFor(() => expect(turnMocks.sendMessage).toHaveBeenCalledTimes(1), { timeout: 5000 })

    const [content, , , options] = turnMocks.sendMessage.mock.calls[0]
    expect(content).toBe('整理一下本周信号')
    expect(options.sessionId).toMatch(/^[0-9a-f-]{36}$/)
    // 会话带上队友指令，下一次 spawn 用它（init 接缝在 store 层另有契约测试）
    const { useChatSessionStore } = await import('@/stores/chatSession')
    const session = useChatSessionStore().getSession(options.sessionId)
    expect(session?.sessionType).toBe('teammateDm')
    expect(session?.systemPrompt).toBe('指令-tm-1')
  })

  it('renders archived teammates as read-only history (PA-07 leftover)', async () => {
    const archived = teammate('tm-gone', {
      name: 'Old friend',
      archivedAt: '2026-12-02T00:00:00.000Z',
    })
    mocks.teammates = [archived]
    const wrapper = mountView('tm-gone')
    await flushPromises()

    // 归档队友：不渲染输入框，展示只读横幅
    expect(wrapper.findComponent(ChatInput).exists()).toBe(false)
    expect(wrapper.find('[data-testid="teammate-dm-archived-banner"]').exists()).toBe(true)
    // 消息流照常可查（空历史也是只读视图而非空白）
    expect(wrapper.findComponent(MessageList).props('readonly')).toBe(true)
  })

  it('suspends the previous DM when switching to another teammate', async () => {
    mocks.teammates = [teammate('tm-1', { name: 'Scout' }), teammate('tm-2', { name: 'Atlas' })]
    const wrapper = mountView('tm-1')
    await flushPromises()

    // 先发一条消息：引擎已 spawn（进入 sweeper 追踪）
    await wrapper.findComponent(ChatInput).vm.$emit('send', 'hi', { files: [], images: [] }, undefined)
    await vi.waitFor(() => expect(turnMocks.sendMessage).toHaveBeenCalledTimes(1), { timeout: 5000 })
    const firstSessionId = turnMocks.sendMessage.mock.calls[0][3].sessionId

    await wrapper.setProps({ teammateId: 'tm-2' })
    await flushPromises()

    // 切换队友时当前 DM 挂起：旧会话停进程、上下文可 resume
    await vi.waitFor(() =>
      expect(mocks.suspendSession).toHaveBeenCalledWith(firstSessionId),
    )
  })

  it('restores the previous DM history from the engine transcript after a restart', async () => {
    mocks.teammates = [teammate('tm-1', { name: 'Scout' })]
    // 模拟重启：localStorage 里已有上次的 DM 会话记录（本地消息为空、转录在引擎侧磁盘上）
    const sid = await teammateDmSessionId('tm-1')
    localStorage.setItem('chat_sessions_v2', JSON.stringify([{
      id: sid,
      title: 'Scout',
      messages: [],
      createdAt: 1,
      updatedAt: 2,
      workingDirectory: 'D:/repo',
      processStatus: 'none',
      isTabOpen: true,
      lastActivityAt: 2,
      mode: 'code',
      sessionType: 'teammateDm',
      dmTeammateId: 'tm-1',
      systemPrompt: '指令-tm-1',
    }]))

    const wrapper = mountView('tm-1')
    await flushPromises()

    // 打开队友 tab：SQLite 里还没有这份会话（PA-09 之前的旧 DM），
    // 退回引擎转录水合并把结果回填 SQLite（此后 SQLite 是唯一真相）
    expect(mocks.getFullSession).toHaveBeenCalledWith('D:\\repo', sid, undefined)
    expect(wrapper.text()).toContain('Scout')
  })

  it('hydrates DM history from SQLite and pages older messages on demand', async () => {
    mocks.teammates = [teammate('tm-1', { name: 'Scout' })]
    const sid = await teammateDmSessionId('tm-1')
    localStorage.setItem('chat_sessions_v2', JSON.stringify([{
      id: sid,
      title: 'Scout',
      messages: [],
      createdAt: 1,
      updatedAt: 2,
      workingDirectory: 'D:/repo',
      processStatus: 'none',
      isTabOpen: true,
      lastActivityAt: 2,
      mode: 'code',
      sessionType: 'teammateDm',
      dmTeammateId: 'tm-1',
      systemPrompt: '指令-tm-1',
    }]))
    // SQLite 有历史且还有更早的一页
    mocks.teamCommand.mockResolvedValue({
      ok: true,
      value: {
        messages: [
          { id: 'm-1', role: 'assistant', content: '最新回答', timestamp: 2 },
        ],
        hasMore: true,
        oldestSeq: 5,
      },
    })

    const wrapper = mountView('tm-1')
    await flushPromises()

    expect(mocks.teamCommand).toHaveBeenCalledWith({
      type: 'team.dm.loadMessages',
      sessionId: sid,
      limit: 50,
    })
    const messageList = wrapper.findComponent(MessageList)
    expect(messageList.exists()).toBe(true)
    expect(messageList.props('messages').map((m: { id: string }) => m.id)).toEqual(['m-1'])
    // 单助手 DM：气泡不重复作者头像 / 名字，身份由中置 tab 承担
    expect(messageList.props('presentation')).toBe('im-rich')
    expect(messageList.props('assistantAuthorName')).toBeUndefined()
    // 有更早的一页：「加载更早」入口可见
    expect(wrapper.find('[data-testid="dm-load-older"]').exists()).toBe(true)

    await wrapper.find('[data-testid="dm-load-older"]').trigger('click')
    await flushPromises()

    expect(mocks.teamCommand).toHaveBeenLastCalledWith({
      type: 'team.dm.loadMessages',
      sessionId: sid,
      limit: 50,
      beforeSeq: 5,
    })
  })

  it('hides the load-older entry when the history fits in one page', async () => {
    mocks.teammates = [teammate('tm-1', { name: 'Scout' })]
    mocks.teamCommand.mockResolvedValue({
      ok: true,
      value: {
        messages: [
          { id: 'm-1', role: 'assistant', content: '回答', timestamp: 2 },
        ],
        hasMore: false,
        oldestSeq: 1,
      },
    })

    const wrapper = mountView('tm-1')
    await flushPromises()

    expect(wrapper.find('[data-testid="dm-load-older"]').exists()).toBe(false)
  })

  it('routes tool card answers to the DM session itself, not currentSessionId', async () => {
    mocks.teammates = [teammate('tm-1', { name: 'Scout' })]
    const sid = await teammateDmSessionId('tm-1')
    localStorage.setItem('chat_sessions_v2', JSON.stringify([{
      id: sid,
      title: 'Scout',
      messages: [],
      createdAt: 1,
      updatedAt: 2,
      workingDirectory: 'D:/repo',
      processStatus: 'none',
      isTabOpen: true,
      lastActivityAt: 2,
      mode: 'code',
      sessionType: 'teammateDm',
      dmTeammateId: 'tm-1',
      systemPrompt: '指令-tm-1',
    }]))
    mocks.teamCommand.mockResolvedValue({
      ok: true,
      value: { messages: [{ id: 'm-1', role: 'assistant', content: '问', timestamp: 2 }], hasMore: false, oldestSeq: 1 },
    })

    const wrapper = mountView('tm-1')
    await flushPromises()

    // DM 会话是 activate:false 建的，从来不是 currentSessionId；卡片应答必须按它自己的 id 寻址，
    // 否则 pending 询问查不到，答案会被错当成 tool_result 写回 stdin（点了没反应）。
    const list = wrapper.findComponent(MessageList)
    list.vm.$emit('tool-submit', 'm-1', 'tu-1', { answers: { q: 'a' } })
    await flushPromises()
    expect(turnMocks.answerToolPrompt).toHaveBeenCalledWith(sid, 'm-1', 'tu-1', {
      kind: 'submit',
      updatedInput: { answers: { q: 'a' } },
    })

    list.vm.$emit('tool-skip', 'm-1', 'tu-1')
    await flushPromises()
    expect(turnMocks.answerToolPrompt).toHaveBeenLastCalledWith(sid, 'm-1', 'tu-1', { kind: 'skip' })
  })

  it('never creates tickets during DM send flows', async () => {
    mocks.teammates = [teammate('tm-1', { name: 'Scout' })]
    const wrapper = mountView('tm-1')
    await flushPromises()

    await wrapper.findComponent(ChatInput).vm.$emit('send', '建个工单跑一下', { files: [], images: [] }, undefined)
    await flushPromises()

    // DM 全程不产生 Ticket：建单只能经 superAgent 或 team 写命令；
    // team 命令只允许出现 DM 消息读写（PA-09），不得有任何工单写命令
    expect(mocks.superAgentCommand).not.toHaveBeenCalled()
    const teamCommandTypes = mocks.teamCommand.mock.calls.map(
      (call: unknown[]) => (call[0] as { type?: string })?.type,
    )
    for (const type of teamCommandTypes) {
      expect(['team.dm.loadMessages', 'team.dm.appendMessages']).toContain(type)
    }
  })
})
