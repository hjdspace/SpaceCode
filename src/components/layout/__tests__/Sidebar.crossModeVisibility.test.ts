/**
 * Sidebar 跨模式会话可见性契约（issue #173）：
 *
 *  - 方案 1（会话属于创建时的模式）：Work 会话只在 Work 标签下出现，
 *    Code 会话只在 Code 标签下出现 —— 这是现状的显式契约。
 *  - 但项目组头的可见性来自 allProjects 登记（与模式无关），两边会矛盾：
 *    Code 模式下组头在、组内一条会话都没有；组头「+」新建的会话却落在
 *    当前模式 —— 在 Code 模式下点 Work 项目的组头「+」会建出 Code 会话，
 *    下一秒切回 Work 标签又找不到这条会话（它被过滤掉了）。
 *
 * 本测试钉住修复后的行为：
 *  1. 切模式后，「该模式下无可见会话」的项目组头不再渲染；
 *  2. 项目组头有当前模式的会话时正常渲染；
 *  3. 只有 ephemeral 会话的项目不算跨模式项目，组头保留；
 *  4. 组头「+」在当前模式下新建的会话归属当前模式，不会「建完就消失」。
 */
import { flushPromises, shallowMount } from '@vue/test-utils'
import { createPinia, setActivePinia, type Pinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import Sidebar from '../Sidebar.vue'
import SessionList from '@/components/explorer/SessionList.vue'
import { useAppStore } from '@/stores/app'
import { useChatSessionStore } from '@/stores/chatSession'

vi.mock('vue-i18n', () => ({
  createI18n: () => ({
    global: {
      locale: { value: 'en-US' },
      t: (key: string) => key,
    },
  }),
  useI18n: () => ({
    t: (key: string) => key,
    locale: { value: 'en-US' },
    tm: () => undefined,
  }),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    claudeCode: null,
    image: null,
    trace: { event: vi.fn() },
    getCwd: vi.fn().mockResolvedValue('D:/repo'),
    loadGuiSettings: vi.fn().mockResolvedValue({ success: true, data: null }),
    saveGuiSettings: vi.fn().mockResolvedValue({ success: true }),
    getEnv: vi.fn().mockResolvedValue(''),
    notifyEngineSourceChanged: vi.fn().mockResolvedValue(undefined),
    terminal: { onExit: vi.fn() },
    todo: {
      list: vi.fn().mockResolvedValue([]),
      listGroups: vi.fn().mockResolvedValue([]),
      listActiveReminders: vi.fn().mockResolvedValue([]),
      getSyncState: vi.fn().mockResolvedValue({
        supported: false,
        permission: 'unsupported',
        config: { enabled: false, listId: null },
        lists: [],
        conflicts: [],
        syncing: false,
      }),
      onChanged: vi.fn(() => vi.fn()),
      onAgentOperation: vi.fn(() => vi.fn()),
      onReminderDue: vi.fn(() => vi.fn()),
      onSyncStateChanged: vi.fn(() => vi.fn()),
    },
  },
}))

function mountSidebar(pinia: Pinia) {
  return shallowMount(Sidebar, {
    props: { collapsed: false },
    global: { plugins: [pinia] },
  })
}

/** 读取 Sidebar 传给 SessionList 的 projects prop（侧栏组头可见性的唯一输入）。 */
function sidebarProjectsProp(wrapper: ReturnType<typeof mountSidebar>): string[] {
  const list = wrapper.findComponent(SessionList)
  return list.props('projects') as string[]
}

/** 给会话灌一条消息，让它脱离「空草稿」判定（isDraftSession）进入 normalSessions。 */
function sendMessage(sessionStore: ReturnType<typeof useChatSessionStore>, sessionId: string) {
  const before = sessionStore.sessions.find(s => s.id === sessionId)?.messages.length
  sessionStore.addMessage({ role: 'user', content: 'hello' }, sessionId)
  const after = sessionStore.sessions.find(s => s.id === sessionId)?.messages.length
  if (after !== (before ?? 0) + 1) throw new Error(`addMessage did not land on session ${sessionId}`)
}

describe('Sidebar cross-mode project visibility (issue #173)', () => {
  let pinia: Pinia
  let sessionStore: ReturnType<typeof useChatSessionStore>
  let appStore: ReturnType<typeof useAppStore>

  beforeEach(() => {
    localStorage.clear()
    pinia = createPinia()
    setActivePinia(pinia)
    vi.stubGlobal('crypto', { randomUUID: vi.fn(() => `uuid-${Math.random().toString(36).slice(2)}`) })
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    })
    sessionStore = useChatSessionStore()
    appStore = useAppStore()
  })

  it('hides a project group whose sessions all belong to another mode', async () => {
    appStore.setMode('code')
    const work = sessionStore.createSession('办公会话', 'D:\\work-proj', undefined, { activate: false })
    work.mode = 'work'
    sendMessage(sessionStore, work.id)

    const wrapper = mountSidebar(pinia)
    await flushPromises()

    // Work 项目的组头不该出现在 code 模式下（组内会话全部属于别的模式 = 无可见会话）
    expect(sidebarProjectsProp(wrapper)).not.toContain('D:\\work-proj')
    wrapper.unmount()
  })

  it('keeps a project group when it has at least one session of the current mode', async () => {
    appStore.setMode('code')
    const codeSession = sessionStore.createSession('编码会话', 'D:\\proj', undefined, { activate: false })
    sendMessage(sessionStore, codeSession.id)

    const wrapper = mountSidebar(pinia)
    await flushPromises()

    expect(sidebarProjectsProp(wrapper)).toContain('D:\\proj')
    wrapper.unmount()
  })

  it('shows a purely registered project (no sessions at all) in any mode', async () => {
    appStore.setMode('code')
    sessionStore.addProject('D:\\empty-proj')

    const wrapper = mountSidebar(pinia)
    await flushPromises()

    // 纯空项目（从未有过任何模式的会话）保留组头：那是「添加项目」的唯一可见反馈
    expect(sidebarProjectsProp(wrapper)).toContain('D:\\empty-proj')
    wrapper.unmount()
  })

  it('keeps a project group whose only sessions are ephemeral (not visible but not cross-mode)', async () => {
    appStore.setMode('code')
    // 侧边任务等 ephemeral 会话有自己的展示通道，不进 filteredSessions；
    // 但它们的目录不该被当成「全部属于其他模式」而藏掉组头 ——
    // 否则给某项目开过侧边任务后，该项目的组头会在所有模式下消失。
    sessionStore.createSession(
      '侧边任务', 'D:\\side-task-proj', undefined,
      { ephemeral: true, activate: false },
    )
    sessionStore.addProject('D:\\side-task-proj')

    const wrapper = mountSidebar(pinia)
    await flushPromises()

    expect(sidebarProjectsProp(wrapper)).toContain('D:\\side-task-proj')
    wrapper.unmount()
  })

  it('creates the new session in the current mode when clicking a group header "+"', async () => {
    appStore.setMode('code')
    const work = sessionStore.createSession('办公会话', 'D:\\proj', undefined, { activate: false })
    work.mode = 'work'
    sendMessage(sessionStore, work.id)
    // 同项目下再放一条 code 会话：这样组头在 code 模式下可见，
    // 「组头 + 建出的会话会不会消失」这条用户路径才真正可达。
    const code = sessionStore.createSession('编码会话', 'D:\\proj', undefined, { activate: false })
    sendMessage(sessionStore, code.id)

    const wrapper = mountSidebar(pinia)
    await flushPromises()
    expect(sidebarProjectsProp(wrapper)).toContain('D:\\proj')

    const list = wrapper.findComponent(SessionList)
    // 组头「+」在 code 模式下点 D:\proj：新建的会话必须归属 code 模式，
    // 否则它一建出来就被模式过滤吞掉（「建完就消失」）。
    list.vm.$emit('create-session-in-project', new MouseEvent('click'), 'D:\\proj')
    await flushPromises()

    const created = sessionStore.sessions.filter(
      s => s.workingDirectory === 'D:\\proj' && s.mode === 'code',
    )
    // createSession 用 appStore.mode 冻结归属：新建的就是 code 会话
    expect(created.length).toBeGreaterThanOrEqual(2)
    expect(sessionStore.currentSession?.mode).toBe('code')
    wrapper.unmount()
  })
})
