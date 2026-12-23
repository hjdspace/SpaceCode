/**
 * 隐藏容器不得触发 fit：
 * v-show 切 tab 后容器尺寸为 0，fitAddon 会从百分比样式算出极小行列并 resize pty，
 * 导致 ConPTY 重排清屏、切回 tab 后历史内容丢失。
 */
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  fit: vi.fn(),
  create: vi.fn(),
  resize: vi.fn(),
  write: vi.fn(),
  runCommand: vi.fn(),
  kill: vi.fn(),
  onData: vi.fn(() => () => {}),
  onExit: vi.fn(() => () => {}),
  resizeObserverCallbacks: [] as ResizeObserverCallback[],
}))

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 24
    options: Record<string, unknown> = {}
    loadAddon() {}
    open() {}
    attachCustomKeyEventHandler() {}
    onData() { return { dispose() {} } }
    onResize() { return { dispose() {} } }
    dispose() {}
    focus() {}
    clear() {}
    getSelection() { return '' }
    clearSelection() {}
  },
}))

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit() { mocks.fit() }
  },
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    terminal: {
      create: mocks.create,
      resize: mocks.resize,
      write: mocks.write,
      runCommand: mocks.runCommand,
      kill: mocks.kill,
      onData: mocks.onData,
      onExit: mocks.onExit,
    },
  },
}))

vi.mock('@/stores/app', () => ({
  useAppStore: () => ({ theme: 'light' }),
}))

import TerminalContainer from '../TerminalContainer.vue'
import { useTerminalStore } from '@/stores/terminal'

let visibleWidth = 0
let visibleHeight = 0

function setVisible(width: number, height: number) {
  visibleWidth = width
  visibleHeight = height
}

function triggerResizeObserver() {
  for (const cb of mocks.resizeObserverCallbacks) {
    cb([], {} as ResizeObserver)
  }
}

describe('TerminalContainer fit guard', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.resizeObserverCallbacks = []
    mocks.create.mockResolvedValue({ id: 'pty-1' })
    setVisible(0, 0)
    vi.useFakeTimers()

    Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
      configurable: true,
      get: () => visibleWidth,
    })
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get: () => visibleHeight,
    })

    vi.stubGlobal('ResizeObserver', class {
      constructor(cb: ResizeObserverCallback) {
        mocks.resizeObserverCallbacks.push(cb)
      }
      observe() {}
      disconnect() {}
    })

    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth
    delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight
  })

  it('隐藏容器挂载后不调用 fit，也不 resize pty', async () => {
    const terminalStore = useTerminalStore()
    const tabId = terminalStore.createTab()!
    const wrapper = mount(TerminalContainer, { props: { tabId } })

    await flushPromises()
    await vi.advanceTimersByTimeAsync(100)

    expect(mocks.create).toHaveBeenCalledTimes(1)
    expect(mocks.fit).not.toHaveBeenCalled()
    expect(mocks.resize).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('从隐藏切回可见（尺寸从 0 恢复）时才 fit', async () => {
    const terminalStore = useTerminalStore()
    const tabId = terminalStore.createTab()!
    const wrapper = mount(TerminalContainer, { props: { tabId } })

    await flushPromises()
    await vi.advanceTimersByTimeAsync(100)
    expect(mocks.fit).not.toHaveBeenCalled()

    // 隐藏 → 仍不 fit
    triggerResizeObserver()
    expect(mocks.fit).not.toHaveBeenCalled()

    // 可见 → fit
    setVisible(600, 400)
    triggerResizeObserver()
    expect(mocks.fit).toHaveBeenCalledTimes(1)

    // 再次隐藏 → 不 fit
    setVisible(0, 0)
    triggerResizeObserver()
    expect(mocks.fit).toHaveBeenCalledTimes(1)

    wrapper.unmount()
  })
})
