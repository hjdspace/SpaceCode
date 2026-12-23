/**
 * ChatInput 提交面特征化测试（重构安全网）
 *
 * 只钉"当前行为"，不主张它是理想设计：Enter/Ctrl+Enter 的派发、AI 回复期间的
 * 排队与 steering、command-chip 与直接输入斜杠的分支、待发送队列的三个按钮、
 * 以及 defineExpose 的 getContent/setContent。T1–T6 的每一次搬动都必须让这些
 * 断言继续原样通过 —— 挂了就是行为被改到了，而不是测试写错了。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { createI18n } from 'vue-i18n'
import { defineComponent, ref } from 'vue'
import { Zap } from 'lucide-vue-next'
import ChatInput from '@/components/chat/ChatInput.vue'
import SlashCommandMenu from '@/components/chat/SlashCommandMenu.vue'
import type { SlashCommand } from '@/composables/useSlashCommands'
import { useAppStore } from '@/stores/app'
import { useChatSessionStore } from '@/stores/chatSession'
import { useTurnStore } from '@/stores/turn'
import { useSettingsStore } from '@/stores/settings'
import { api } from '@/services/electronAPI'
import enUS from '@/i18n/locales/en-US'

vi.mock('@/services/llm', () => ({
  initLLMService: vi.fn(),
  llmState: { provider: ref(''), isConfigured: ref(false) },
}))

const aiNextReplyMocks = vi.hoisted(() => ({
  getNextReplySuggestion: vi.fn(),
}))

vi.mock('@/services/aiNextReply', () => ({
  extractLastTurnPair: vi.fn().mockReturnValue({ userMessage: 'hi', assistantMessage: 'ok' }),
  getNextReplySuggestion: aiNextReplyMocks.getNextReplySuggestion,
}))

const Stub = defineComponent({ render: () => '' })

/**
 * jsdom 不实现 innerText —— 召回待发送消息时产品代码用
 * `editorRef.value.innerText = content` 写回编辑器，测试里必须补上这个 DOM API，
 * 否则测的是环境缺陷而不是行为。（getter 只在本套件用到的纯文本场景下等价。）
 */
Object.defineProperty(HTMLElement.prototype, 'innerText', {
  configurable: true,
  get(this: HTMLElement) { return this.textContent ?? '' },
  set(this: HTMLElement, value: string) { this.textContent = value },
})

enableAutoUnmount(afterEach)

const i18n = createI18n({ legacy: false, locale: 'en-US', messages: { 'en-US': enUS } })
const SESSION = 'session-1'

function mountInput(props: Record<string, unknown> = {}) {
  return mount(ChatInput, {
    props: { sessionId: SESSION, ...props },
    global: {
      plugins: [i18n],
      stubs: { Teleport: true, ChatContextToolbar: Stub, ComposerStatusBar: Stub },
    },
    attachTo: document.body,
  })
}

type Wrapper = ReturnType<typeof mountInput>

function editorEl(wrapper: Wrapper): HTMLElement {
  return wrapper.find('.inline-editor').element as HTMLElement
}

/** 走真实键盘路径：handleEditorKeydown 决定 Enter 是发送、排队还是 steering */
async function pressEnter(wrapper: Wrapper, modifiers: { ctrl?: boolean; meta?: boolean } = {}) {
  await wrapper.find('.inline-editor').trigger('keydown', {
    key: 'Enter',
    ctrlKey: !!modifiers.ctrl || !!modifiers.meta,
    metaKey: !!modifiers.meta,
  })
  await flushPromises()
}

/**
 * 直接注入 chip DOM —— 与 useContentEditor 造出的节点同构：
 * 文本序列化靠 data-command / data-kind / data-source 三个属性。
 * 末尾必须补一次 input 事件：hasContent 是 computed，只对 inputText 之类的
 * 响应式状态敏感，光改 DOM 它不会失效（真人打字总会触发 input）。
 */
async function setChips(wrapper: Wrapper, chips: Array<{ command: string; kind: string; source?: string }>, tailText: string) {
  const el = editorEl(wrapper)
  el.innerHTML = ''
  for (const chip of chips) {
    const node = document.createElement('span')
    node.className = 'command-chip'
    node.setAttribute('contenteditable', 'false')
    node.setAttribute('data-command', chip.command)
    node.setAttribute('data-kind', chip.kind)
    node.setAttribute('data-source', chip.source ?? 'builtin')
    el.appendChild(node)
  }
  el.appendChild(document.createTextNode(tailText))
  await wrapper.find('.inline-editor').trigger('input')
  await flushPromises()
}

function emitOf(wrapper: Wrapper, event: string): unknown[][] {
  return (wrapper.emitted() as Record<string, unknown[][]>)[event] ?? []
}

const skillCommand: SlashCommand = {
  name: 'skill-creator',
  description: 'Create and improve skills',
  icon: Zap,
  kind: 'agent_skill',
  source: 'global',
}

function placeSlashQuery(wrapper: Wrapper, suffix: string) {
  const editor = editorEl(wrapper)
  const query = document.createTextNode('/ski')
  const tail = document.createTextNode(suffix)
  editor.replaceChildren(query, tail)
  const range = document.createRange()
  range.setStart(query, query.length)
  range.collapse(true)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
}

async function selectSkill(wrapper: Wrapper) {
  wrapper.findComponent(SlashCommandMenu).vm.$emit('select', skillCommand)
  await flushPromises()
}

let turnStore: ReturnType<typeof useTurnStore>

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
  useAppStore().projectRoot = '/proj'
  vi.spyOn(api, 'httpFetch').mockResolvedValue(null)
  aiNextReplyMocks.getNextReplySuggestion.mockReset()
  aiNextReplyMocks.getNextReplySuggestion.mockResolvedValue(null)
  turnStore = useTurnStore()
})

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('ChatInput · 普通提交', () => {
  it('Enter 发送纯文本，随后清空输入区', async () => {
    const wrapper = mountInput()
    await flushPromises()

    wrapper.vm.setContent('hello')
    await pressEnter(wrapper)

    expect(emitOf(wrapper, 'send')).toEqual([['hello', { files: [], images: [] }]])
    expect(editorEl(wrapper).textContent).toBe('')
  })

  it('引用的 blockquote 前缀在发送文本里', async () => {
    const wrapper = mountInput()
    await flushPromises()

    useAppStore().pushToInput({ quote: { id: 'q1', text: 'line1\nline2' } })
    await flushPromises()
    wrapper.vm.setContent('note')
    await pressEnter(wrapper)

    expect(emitOf(wrapper, 'send')[0][0]).toBe('> line1\n> line2\n\nnote')
    // 引用条随发送一起清空，下一次发送不再带前缀
    wrapper.vm.setContent('again')
    await pressEnter(wrapper)
    expect(emitOf(wrapper, 'send')[1][0]).toBe('again')
  })

  it('只有引用没有正文时，发送的就是引用块', async () => {
    const wrapper = mountInput()
    await flushPromises()

    useAppStore().pushToInput({ quote: { id: 'q1', text: 'only quote' } })
    await flushPromises()
    await pressEnter(wrapper)

    expect(emitOf(wrapper, 'send')).toEqual([['> only quote', { files: [], images: [] }]])
  })

  it('空输入 / disabled 时 Enter 不发送', async () => {
    const empty = mountInput()
    await flushPromises()
    await pressEnter(empty)
    expect(emitOf(empty, 'send')).toHaveLength(0)

    const disabled = mountInput({ disabled: true })
    await flushPromises()
    disabled.vm.setContent('typed anyway')
    await pressEnter(disabled)
    expect(emitOf(disabled, 'send')).toHaveLength(0)
  })

  it('点右下角按钮走同一条发送路径', async () => {
    const wrapper = mountInput()
    await flushPromises()

    wrapper.vm.setContent('clicked')
    await wrapper.find('.send-btn').trigger('click')
    await flushPromises()

    expect(emitOf(wrapper, 'send')).toEqual([['clicked', { files: [], images: [] }]])
  })

  it('showActions=false 时不渲染发送按钮，Enter 仍可发送', async () => {
    const wrapper = mountInput({ showActions: false })
    await flushPromises()

    expect(wrapper.find('.send-btn').exists()).toBe(false)
    wrapper.vm.setContent('enter only')
    await pressEnter(wrapper)
    expect(emitOf(wrapper, 'send')).toHaveLength(1)
  })

  it('enterSubmits=false 时 Enter 不发送，Ctrl+Enter 也不发送', async () => {
    const wrapper = mountInput({ enterSubmits: false })
    await flushPromises()

    wrapper.vm.setContent('no submit')
    await pressEnter(wrapper)
    await pressEnter(wrapper, { ctrl: true })

    expect(emitOf(wrapper, 'send')).toHaveLength(0)
  })
})

describe('ChatInput · AI 回复期间（排队 vs steering）', () => {
  it('Enter 进待发送队列，不发 send', async () => {
    const wrapper = mountInput({ isSending: true })
    await flushPromises()

    wrapper.vm.setContent('queued')
    await pressEnter(wrapper)

    expect(emitOf(wrapper, 'send')).toHaveLength(0)
    expect(turnStore.getPendingMessages(SESSION)).toMatchObject([
      { content: 'queued', priority: 'later', displayLabel: 'queued' },
    ])
    expect(editorEl(wrapper).textContent).toBe('')
  })

  it('Ctrl+Enter 立即插话：没有在飞回合时直接发送且不入队', async () => {
    const wrapper = mountInput({ isSending: true })
    await flushPromises()

    wrapper.vm.setContent('steer now')
    await pressEnter(wrapper, { ctrl: true })

    expect(emitOf(wrapper, 'send')).toEqual([['steer now', { files: [], images: [] }]])
    expect(turnStore.getPendingMessages(SESSION)).toHaveLength(0)
  })

  it('Ctrl+Enter 有在飞回合时进入插话队列（priority now），不直接 send', async () => {
    useChatSessionStore().createSession('Test', undefined, SESSION)
    const wrapper = mountInput({ isSending: true })
    await flushPromises()
    ;(turnStore as any).beginTurn(SESSION, { isAutonomous: false })

    wrapper.vm.setContent('steer now')
    await pressEnter(wrapper, { ctrl: true })

    expect(emitOf(wrapper, 'send')).toHaveLength(0)
    expect(turnStore.getPendingMessages(SESSION)).toMatchObject([
      { content: 'steer now', priority: 'now' },
    ])
    expect(editorEl(wrapper).textContent).toBe('')
  })

  it('停止按钮在 isSending 时发 stop 而非 send', async () => {
    const wrapper = mountInput({ isSending: true })
    await flushPromises()

    await wrapper.find('.send-btn').trigger('click')
    await flushPromises()

    expect(emitOf(wrapper, 'stop')).toHaveLength(1)
    expect(emitOf(wrapper, 'send')).toHaveLength(0)
  })

  it('待发送队列三个按钮：立即发送 / 召回到输入框 / 丢弃', async () => {
    const wrapper = mountInput({ isSending: true })
    await flushPromises()

    wrapper.vm.setContent('first in queue')
    await pressEnter(wrapper)
    expect(wrapper.findAll('.pending-message-item')).toHaveLength(1)

    const buttons = wrapper.findAll('.pending-action-btn')
    await buttons[0].trigger('click')
    await flushPromises()
    expect(emitOf(wrapper, 'send')).toEqual([['first in queue', { files: [], images: [] }]])

    wrapper.vm.setContent('second in queue')
    await pressEnter(wrapper)
    await wrapper.findAll('.pending-action-btn')[1].trigger('click')
    await flushPromises()
    expect(editorEl(wrapper).textContent).toBe('second in queue')
    expect(turnStore.getPendingMessages(SESSION)).toHaveLength(0)

    wrapper.vm.setContent('third in queue')
    await pressEnter(wrapper)
    await wrapper.findAll('.pending-action-btn')[2].trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.pending-message-item')).toHaveLength(0)
    expect(emitOf(wrapper, 'send')).toHaveLength(1)
  })

  it('输入框为空时 ArrowUp 召回最近一条待发送', async () => {
    const wrapper = mountInput({ isSending: true })
    await flushPromises()

    wrapper.vm.setContent('recall me')
    await pressEnter(wrapper)

    await wrapper.find('.inline-editor').trigger('keydown', { key: 'ArrowUp' })
    await flushPromises()

    expect(editorEl(wrapper).textContent).toBe('recall me')
    expect(turnStore.getPendingMessages(SESSION)).toHaveLength(0)
  })

  it('输入框有内容时 ArrowUp 不拦截（交回浏览器）', async () => {
    const wrapper = mountInput({ isSending: true })
    await flushPromises()

    wrapper.vm.setContent('recall me')
    await pressEnter(wrapper)
    wrapper.vm.setContent('typing here')
    await wrapper.find('.inline-editor').trigger('keydown', { key: 'ArrowUp' })
    await flushPromises()

    expect(editorEl(wrapper).textContent).toBe('typing here')
    expect(turnStore.getPendingMessages(SESSION)).toHaveLength(1)
  })
})

describe('ChatInput · 斜杠命令派发', () => {
  it('单枚 sdk_command chip → slash-command 事件，参数与 displayLabel 分离', async () => {
    const wrapper = mountInput()
    await flushPromises()

    await setChips(wrapper, [{ command: '/review', kind: 'sdk_command' }], 'fix tests')
    await pressEnter(wrapper)

    expect(emitOf(wrapper, 'send')).toHaveLength(0)
    expect(emitOf(wrapper, 'slash-command')).toEqual([
      [
        'review',
        'fix tests',
        { files: [], images: [] },
        '/cmd:"review":sdk_command:builtin fix tests',
      ],
    ])
    expect(editorEl(wrapper).textContent).toBe('')
  })

  it('单枚 immediate chip → 同样派发 slash-command，不发送文本', async () => {
    const wrapper = mountInput()
    await flushPromises()

    await setChips(wrapper, [{ command: '/help', kind: 'immediate' }], '')
    await pressEnter(wrapper)

    expect(emitOf(wrapper, 'slash-command')).toEqual([
      ['help', '', { files: [], images: [] }, '/cmd:"help":immediate:builtin'],
    ])
    expect(emitOf(wrapper, 'send')).toHaveLength(0)
  })

  it('多枚 chip → 展开成提示词后按 send 发送（带 displayLabel）', async () => {
    const wrapper = mountInput()
    await flushPromises()

    await setChips(
      wrapper,
      [{ command: '/init', kind: 'codepilot_command' }, { command: '/memory', kind: 'codepilot_command' }],
      'extra ask',
    )
    await pressEnter(wrapper)

    const sends = emitOf(wrapper, 'send')
    expect(sends).toHaveLength(1)
    expect(sends[0][2]).toHaveProperty('displayLabel')
    expect(emitOf(wrapper, 'slash-command')).toHaveLength(0)
  })

  it('直接输入 /review args（无 chip）→ sdk_command 仍走 slash-command', async () => {
    const wrapper = mountInput()
    await flushPromises()

    wrapper.vm.setContent('/review fix tests')
    await pressEnter(wrapper)

    expect(emitOf(wrapper, 'slash-command')).toEqual([['review', 'fix tests', { files: [], images: [] }]])
    expect(emitOf(wrapper, 'send')).toHaveLength(0)
  })

  it('直接输入 immediate 命令 → slash-command 带空参数', async () => {
    const wrapper = mountInput()
    await flushPromises()

    wrapper.vm.setContent('/help')
    await pressEnter(wrapper)

    expect(emitOf(wrapper, 'slash-command')).toEqual([['help', '', { files: [], images: [] }]])
  })

  it('未知 /skill args → 按普通 chip 展开后 send', async () => {
    const wrapper = mountInput()
    await flushPromises()

    wrapper.vm.setContent('/not-a-command do it')
    await pressEnter(wrapper)

    const sends = emitOf(wrapper, 'send')
    expect(sends).toHaveLength(1)
    expect(sends[0][2]).toMatchObject({ displayLabel: '/cmd:"not-a-command":slash_command:builtin do it' })
    expect(editorEl(wrapper).textContent).toBe('')
  })
})

describe('ChatInput · 技能 chip 插入', () => {
  it.each([
    ['紧贴后续文字', '优化该技能，请组织语言'],
    ['后续文字前有空格', ' 优化该技能，请组织语言'],
  ])('%s时只替换 /ski，保留正文并把光标留在 chip 后', async (_label, suffix) => {
    const wrapper = mountInput()
    await flushPromises()
    placeSlashQuery(wrapper, suffix)

    await selectSkill(wrapper)

    const editor = editorEl(wrapper)
    const chip = editor.querySelector('.command-chip')!
    expect(chip.getAttribute('data-command')).toBe('/skill-creator')
    expect(chip.getAttribute('data-kind')).toBe('agent_skill')
    expect(editor.innerHTML).not.toMatch(/^\/ski/)
    expect(editor.querySelector('br, div')).toBeNull()
    expect(wrapper.vm.getContent().text).toBe(
      `/cmd:"skill-creator":agent_skill:global \u00A0${suffix.trimStart()}`,
    )

    const selection = window.getSelection()!
    expect(selection.isCollapsed).toBe(true)
    expect(selection.getRangeAt(0).startContainer).toBe(chip.nextSibling)
    expect(selection.getRangeAt(0).startOffset).toBe(1)
  })

  it('手动删除行首 /ski 时不让浏览器补出空行', async () => {
    const wrapper = mountInput()
    await flushPromises()
    await setChips(wrapper, [{ command: '/skill-creator', kind: 'agent_skill', source: 'global' }], '')
    const editor = editorEl(wrapper)
    const query = document.createTextNode('/ski')
    editor.insertBefore(query, editor.firstChild)
    const range = document.createRange()
    range.setStart(query, 0)
    range.setEnd(query, query.length)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    const event = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true })
    editor.dispatchEvent(event)
    await flushPromises()

    expect(event.defaultPrevented).toBe(true)
    expect(editor.textContent).not.toContain('/ski')
    expect(editor.querySelector('br')).toBeNull()
    expect(editor.querySelector('.command-chip')).not.toBeNull()
  })

  it('退格删掉行首斜杠时也不补空行', async () => {
    const wrapper = mountInput()
    await flushPromises()
    await setChips(wrapper, [{ command: '/skill-creator', kind: 'agent_skill', source: 'global' }], '')
    const editor = editorEl(wrapper)
    const query = document.createTextNode('/')
    editor.insertBefore(query, editor.firstChild)
    const range = document.createRange()
    range.setStart(query, 1)
    range.collapse(true)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)

    const event = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true })
    editor.dispatchEvent(event)
    await flushPromises()

    expect(event.defaultPrevented).toBe(true)
    expect(query.textContent).toBe('')
    expect(editor.querySelector('br')).toBeNull()
    expect(editor.querySelector('.command-chip')).not.toBeNull()
  })
})

describe('ChatInput · 宿主直读直写', () => {
  it('getContent 带引用前缀，setContent 覆盖编辑器', async () => {
    const wrapper = mountInput()
    await flushPromises()

    wrapper.vm.setContent('部署前检查')
    expect(wrapper.vm.getContent()).toEqual({
      text: '部署前检查',
      attachments: { files: [], images: [] },
    })

    useAppStore().pushToInput({ quote: { id: 'q1', text: 'ctx' } })
    await flushPromises()
    expect(wrapper.vm.getContent().text).toBe('> ctx\n\n部署前检查')

    wrapper.vm.setContent('替换后的内容')
    expect(wrapper.vm.getContent().text).toBe('> ctx\n\n替换后的内容')
  })

  it('injectFromWorkbench：text 追加、replace 覆盖', async () => {
    const wrapper = mountInput()
    await flushPromises()

    wrapper.vm.setContent('base')
    useAppStore().pushToInput({ text: 'more' })
    await flushPromises()
    expect(wrapper.vm.getContent().text).toBe('base\nmore')

    useAppStore().pushToInput({ text: 'only this', replace: true })
    await flushPromises()
    expect(wrapper.vm.getContent().text).toBe('only this')
  })

  it('draftScope=none 的宿主不读写会话草稿', async () => {
    const wrapper = mountInput({ draftScope: 'none', showActions: false })
    await flushPromises()

    wrapper.vm.setContent('scratch')
    expect(useChatSessionStore().getDraft(SESSION)).toBeUndefined()
  })
})

describe('ChatInput · 下一步建议', () => {
  /** 建议只在有历史消息的会话上出现：往 store 里塞一个带 assistant 尾消息的会话并挂载 */
  async function mountWithLastAssistant(content: string, metadata?: Record<string, unknown>) {
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('S', '/proj', SESSION)
    sessionStore.sessions[0].messages.push(
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1 },
      { id: 'a1', role: 'assistant', content, timestamp: 2, ...(metadata ? { metadata } : {}) },
    )
    const wrapper = mountInput()
    await flushPromises()
    return wrapper
  }

  it('LLM 建议返回后显示，Tab 采纳进草稿不发送', async () => {
    aiNextReplyMocks.getNextReplySuggestion.mockResolvedValue('Summarize the current result')
    const wrapper = await mountWithLastAssistant('All checks passed.')
    const suggestion = wrapper.find('[data-testid="next-reply-suggestion"]')
    expect(suggestion.exists()).toBe(true)

    await wrapper.find('.inline-editor').trigger('keydown', { key: 'Tab' })
    await flushPromises()

    expect(emitOf(wrapper, 'send')).toHaveLength(0)
    expect(editorEl(wrapper).textContent).toContain('Summarize the current result')
  })

  it('生成中不显示任何建议（不再有规则兜底文案）', async () => {
    aiNextReplyMocks.getNextReplySuggestion.mockImplementation(() => new Promise(() => {}))
    const wrapper = await mountWithLastAssistant('failed', { error: { message: 'boom' } })
    expect(wrapper.find('[data-testid="next-reply-suggestion"]').exists()).toBe(false)
  })

  it('鼠标点击建议文本不写入草稿', async () => {
    aiNextReplyMocks.getNextReplySuggestion.mockResolvedValue('Summarize the current result')
    const wrapper = await mountWithLastAssistant('All checks passed.')
    await wrapper.find('.next-reply-text').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-testid="next-reply-suggestion"]').exists()).toBe(true)
    expect(editorEl(wrapper).textContent?.trim()).toBe('')
    expect(emitOf(wrapper, 'send')).toHaveLength(0)
  })

  it('开始输入即消失；Esc 隐藏本轮候选', async () => {
    aiNextReplyMocks.getNextReplySuggestion.mockResolvedValue('Summarize the current result')
    const wrapper = await mountWithLastAssistant('done')

    wrapper.vm.setContent('typing')
    await flushPromises()
    expect(wrapper.find('[data-testid="next-reply-suggestion"]').exists()).toBe(false)

    wrapper.vm.setContent('')
    await flushPromises()
    expect(wrapper.find('[data-testid="next-reply-suggestion"]').exists()).toBe(true)

    await wrapper.find('.inline-editor').trigger('keydown', { key: 'Escape' })
    await flushPromises()
    expect(wrapper.find('[data-testid="next-reply-suggestion"]').exists()).toBe(false)
  })

  it('showNextReply=false 的宿主不渲染建议', async () => {
    aiNextReplyMocks.getNextReplySuggestion.mockResolvedValue('Summarize the current result')
    const sessionStore = useChatSessionStore()
    sessionStore.createSession('S', '/proj', SESSION)
    sessionStore.sessions[0].messages.push(
      { id: 'u1', role: 'user', content: 'hi', timestamp: 1 },
      { id: 'a1', role: 'assistant', content: 'ok', timestamp: 2 },
    )
    const wrapper = mountInput({ showNextReply: false })
    await flushPromises()
    expect(wrapper.find('[data-testid="next-reply-suggestion"]').exists()).toBe(false)
  })

  it('设置关闭时不请求生成，也不显示建议', async () => {
    const settings = useSettingsStore()
    settings.aiNextReplyEnabled = false
    aiNextReplyMocks.getNextReplySuggestion.mockResolvedValue('Summarize the current result')
    const wrapper = await mountWithLastAssistant('All checks passed.')
    await flushPromises()
    expect(aiNextReplyMocks.getNextReplySuggestion).not.toHaveBeenCalled()
    expect(wrapper.find('[data-testid="next-reply-suggestion"]').exists()).toBe(false)
  })

  it('生成失败时保持隐藏', async () => {
    aiNextReplyMocks.getNextReplySuggestion.mockResolvedValue(null)
    const wrapper = await mountWithLastAssistant('All checks passed.')
    await flushPromises()
    expect(wrapper.find('[data-testid="next-reply-suggestion"]').exists()).toBe(false)
  })

  it('AI 结果到达时候选已切换（新一轮回复）则丢弃', async () => {
    // 每次调用各自一个 deferred：mock 两次调用不能共用 resolveRpc，
    // 否则第二次请求（新候选）也会被同一个 resolve 喂进「过期建议」。
    const deferreds: Array<(v: string) => void> = []
    aiNextReplyMocks.getNextReplySuggestion.mockImplementation(
      () => new Promise((resolve) => { deferreds.push(resolve) }),
    )
    const wrapper = await mountWithLastAssistant('All checks passed.')
    await vi.waitFor(() => {
      expect(aiNextReplyMocks.getNextReplySuggestion).toHaveBeenCalled()
    })
    const staleCandidateId = aiNextReplyMocks.getNextReplySuggestion.mock.calls[0][0]
    expect(staleCandidateId).toBe('session-1:a1')

    // 新一轮回复落地 → 候选 id 变化（session-1:a1 → session-1:a2），触发第二次生成
    const sessionStore = useChatSessionStore()
    sessionStore.sessions[0].messages.push(
      { id: 'u2', role: 'user', content: 'go on', timestamp: 3 },
      { id: 'a2', role: 'assistant', content: 'second', timestamp: 4 },
    )
    await flushPromises()
    expect(deferreds.length).toBe(2)

    // 只 resolve 旧候选（gen=1）的请求：gen token 守卫必须拦住它
    deferreds[0]('过期建议')
    await flushPromises()
    expect(wrapper.find('[data-testid="next-reply-suggestion"]').exists()).toBe(false)

    // 新候选的请求正常落位
    deferreds[1]('新一轮建议')
    await flushPromises()
    expect(wrapper.find('[data-testid="next-reply-suggestion"]').text()).toContain('新一轮建议')
  })
})

// ── 占位符残留 DOM 归一化 ──────────────────────────────────────
// 占位符靠 `.inline-editor:empty::before` 渲染；Chromium 全选删除会留下 `<br>`，
// 不清掉的话输入框看起来是空的却再也不显示提示语（新建会话无提示语）。

describe('ChatInput · 伪空内容归一化', () => {
  it('input 事件后清掉 <br> 残留，编辑器恢复 truly-empty', async () => {
    const wrapper = mountInput({ placeholder: 'ask anything' })
    await flushPromises()
    const editor = editorEl(wrapper)
    editor.innerHTML = '<br>'

    await wrapper.find('.inline-editor').trigger('input')

    expect(editor.innerHTML).toBe('')
    expect(editor.childNodes.length).toBe(0)
  })

  it('输入法组词中（isComposing）不清 DOM，避免打断 IME', async () => {
    const wrapper = mountInput({ placeholder: 'ask anything' })
    await flushPromises()
    const editor = editorEl(wrapper)
    editor.innerHTML = '<br>'

    // jsdom 的 InputEvent 不读 init.isComposing，派发前手动挂上
    const composing = new Event('input', { bubbles: true })
    Object.defineProperty(composing, 'isComposing', { value: true })
    editor.dispatchEvent(composing)
    await flushPromises()

    expect(editor.innerHTML).toBe('<br>')
  })
})

describe('ChatInput �� ���뼴Ԥ��', () => {
  it('�ڱ༭��������Ԥ�ȵ�ǰ�Ự��ͬһ���������������������ظ�����', async () => {
    const store = useChatSessionStore()
    const warmup = vi.spyOn(store, 'warmupSession').mockResolvedValue()
    const wrapper = mountInput()
    await flushPromises()

    const editor = wrapper.find('.inline-editor')
    await editor.trigger('keydown', { key: 'a' })
    await editor.trigger('keydown', { key: 'b' })
    await flushPromises()

    expect(warmup).toHaveBeenCalledTimes(1)
    expect(warmup).toHaveBeenCalledWith(SESSION)
  })

  it('���뷨��ʼ���ͬ������Ԥ��', async () => {
    const store = useChatSessionStore()
    const warmup = vi.spyOn(store, 'warmupSession').mockResolvedValue()
    const wrapper = mountInput()
    await flushPromises()

    await wrapper.find('.inline-editor').trigger('compositionstart')
    await flushPromises()

    expect(warmup).toHaveBeenCalledWith(SESSION)
  })
})
