import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { marked } from 'marked'
import MarkdownRenderer from '../MarkdownRenderer.vue'

const apiMocks = vi.hoisted(() => ({
  readFile: vi.fn(),
  readFileAsBase64: vi.fn(),
  openExternal: vi.fn(),
  openFile: vi.fn(),
  loadGuiSettings: vi.fn(),
  getEnv: vi.fn(),
  terminalOnExit: vi.fn(),
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    readFile: apiMocks.readFile,
    readFileAsBase64: apiMocks.readFileAsBase64,
    openExternal: apiMocks.openExternal,
    openFile: apiMocks.openFile,
    loadGuiSettings: apiMocks.loadGuiSettings,
    getEnv: apiMocks.getEnv,
    terminal: { onExit: apiMocks.terminalOnExit },
  },
}))

/**
 * 流式增量渲染：稳定顶层块必须命中 token 缓存，而不是每帧整篇重解析。
 * 渲染/净化链路（hljs / DOMPurify / outerHTML）都挂在 marked.parser 之后，
 * 因此用它的调用次数就能判定「实际重渲染了几个顶层块」。
 */
describe('MarkdownRenderer incremental block rendering', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    apiMocks.readFile.mockResolvedValue(null)
    apiMocks.readFileAsBase64.mockResolvedValue('aW1hZ2U=')
    apiMocks.loadGuiSettings.mockResolvedValue({ success: false })
    apiMocks.getEnv.mockResolvedValue(undefined)
    setActivePinia(createPinia())
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      window.setTimeout(() => callback(performance.now()), 0))
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  const paragraphs = Array.from({ length: 8 }, (_, index) =>
    `第 ${index} 段正文，里面提到 src/module-${index}.ts 这个文件。`)

  it('流式追加时只渲染新增的顶层块，稳定块命中缓存', async () => {
    const parserSpy = vi.spyOn(marked, 'parser')

    const wrapper = mount(MarkdownRenderer, {
      props: { content: paragraphs.join('\n\n') },
      global: { plugins: [createPinia()] },
    })
    await vi.advanceTimersByTimeAsync(1)
    expect(parserSpy.mock.calls.length).toBeGreaterThanOrEqual(paragraphs.length)

    parserSpy.mockClear()
    await wrapper.setProps({ content: `${paragraphs.join('\n\n')}\n\n尾部追加的一段。` })
    await vi.advanceTimersByTimeAsync(200)

    // 8 个稳定段落里最多只有「上一帧的尾块」需要补渲染一次，
    // 其余段落必须全部命中缓存；新增的那一段本身也要渲染一次。
    const paragraphRenderCount = parserSpy.mock.calls.filter(
      ([token]) => (token as { type?: string }).type === 'paragraph',
    ).length
    expect(paragraphRenderCount).toBeLessThanOrEqual(2)
    expect(wrapper.text()).toContain('尾部追加的一段。')
    expect(wrapper.findAll('.file-link')).toHaveLength(paragraphs.length)
    wrapper.unmount()
  })

  it('尾部块内容变化时重建该块，且不重复渲染前面的块', async () => {
    const parserSpy = vi.spyOn(marked, 'parser')

    const head = paragraphs.join('\n\n')
    const wrapper = mount(MarkdownRenderer, {
      props: { content: `${head}\n\n正在输出` },
      global: { plugins: [createPinia()] },
    })
    await vi.advanceTimersByTimeAsync(1)
    parserSpy.mockClear()

    for (const tail of ['正在输出更多', '正在输出更多内容', '正在输出更多内容。']) {
      await wrapper.setProps({ content: `${head}\n\n${tail}` })
      await vi.advanceTimersByTimeAsync(100)
    }

    // 每次只有尾块（标题相同但 raw 变化的 paragraph token）重渲染
    expect(parserSpy.mock.calls.length).toBeLessThanOrEqual(3)
    expect(wrapper.text()).toContain('正在输出更多内容。')
    wrapper.unmount()
  })

  it('块内容未变时尾随帧不重复渲染', async () => {
    const wrapper = mount(MarkdownRenderer, {
      props: { content: paragraphs.join('\n\n') },
      global: { plugins: [createPinia()] },
    })
    await vi.advanceTimersByTimeAsync(1)
    await nextTick()

    const parserSpy = vi.spyOn(marked, 'parser')
    await vi.advanceTimersByTimeAsync(500)

    expect(parserSpy).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('后追加的引用式链接定义会重新解析前面的段落', async () => {
    const wrapper = mount(MarkdownRenderer, {
      props: { content: '见 [docs] 说明' },
      global: { plugins: [createPinia()] },
    })
    await vi.advanceTimersByTimeAsync(1)
    // 定义还不存在：先按字面量渲染
    expect(wrapper.find('.markdown-renderer a').exists()).toBe(false)

    await wrapper.setProps({ content: '见 [docs] 说明\n\n[docs]: https://example.com/doc' })
    await vi.advanceTimersByTimeAsync(200)

    const link = wrapper.find('.markdown-renderer a')
    expect(link.exists()).toBe(true)
    expect(link.attributes('href')).toBe('https://example.com/doc')
    wrapper.unmount()
  })

  it('跨空行的原始 HTML 块保持嵌套结构', async () => {
    const wrapper = mount(MarkdownRenderer, {
      props: { content: '<details>\n\n**折叠内容**\n\n</details>' },
      global: { plugins: [createPinia()] },
    })
    await vi.advanceTimersByTimeAsync(1)

    // 只有整篇解析才能让浏览器把中间段落归入 <details>；逐 token 渲染会
    // 被拆成兄弟节点，折叠区里就没有正文了
    expect(wrapper.find('details p').exists()).toBe(true)
    expect(wrapper.find('details strong').text()).toBe('折叠内容')
    wrapper.unmount()
  })
})
