import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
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

const mermaidMocks = vi.hoisted(() => {
  let seq = 0
  return {
    renderAll: vi.fn().mockResolvedValue(undefined),
    generateId: () => `mermaid-test-${++seq}`,
  }
})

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

vi.mock('@/utils/mermaidRenderer', () => ({
  generateMermaidId: mermaidMocks.generateId,
  createMermaidContainerHtml: (code: string) => `<div class="mermaid-container">${code}</div>`,
  renderAllMermaidDiagrams: mermaidMocks.renderAll,
}))

/**
 * Mermaid / 图片这类重增强按「块」判定静止：块自身不再变化 250ms 后才执行。
 * 否则一个仍在增长的 ```mermaid 围栏会在每个流式节流帧被重新渲染一次。
 */
describe('MarkdownRenderer settled block enhancement', () => {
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
    vi.clearAllMocks()
    vi.unstubAllGlobals()
  })

  it('流式期间不重复渲染 Mermaid，块静止后才补做', async () => {
    const wrapper = mount(MarkdownRenderer, {
      props: { content: '```mermaid\ngraph LR\nA-->B\n```' },
      global: { plugins: [createPinia()] },
    })
    await vi.advanceTimersByTimeAsync(1)
    await nextTick()
    // 首屏必须立即渲染一次
    expect(mermaidMocks.renderAll).toHaveBeenCalledTimes(1)
    mermaidMocks.renderAll.mockClear()

    // 连续流式：图表块仍在增长，任何一帧都不应触发 Mermaid
    for (let i = 0; i < 5; i++) {
      await wrapper.setProps({ content: `\`\`\`mermaid\ngraph LR\nA-->${'B'.repeat(i + 1)}\n\`\`\`` })
      await vi.advanceTimersByTimeAsync(80)
    }
    expect(mermaidMocks.renderAll).not.toHaveBeenCalled()

    // 内容静止后补做一次
    await vi.advanceTimersByTimeAsync(400)
    expect(mermaidMocks.renderAll).toHaveBeenCalled()
    wrapper.unmount()
  })
})
