// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { createBrowserHostService } from '../browserHostService'
import type { BrowserTabSummary } from '../browserState'

// ── 假 webContents / view：browserHostService 不真开 WebContentsView，
//    生命周期、归属、冻结、持久化这些决策逻辑在注入的工厂上就能验满。 ──

interface FakeWorld {
  closed: string[]
}

function fakeContents(world: FakeWorld, url = 'about:blank') {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>()
  let current = url
  let loading = false
  const contents = {
    isDestroyed: () => false,
    close: () => { world.closed.push(current) },
    getURL: () => current,
    getTitle: () => current,
    isLoading: () => loading,
    loadURL: vi.fn(async (next: string) => {
      loading = true
      current = next
      loading = false
      emit('did-navigate', {}, next)
    }),
    stop: vi.fn(),
    reload: vi.fn(),
    goBack: vi.fn(),
    goForward: vi.fn(),
    canGoBack: () => false,
    canGoForward: () => false,
    setWindowOpenHandler: vi.fn(),
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return contents
    },
    off: () => contents,
    once: () => contents,
    executeJavaScript: vi.fn(async () => null),
    capturePage: vi.fn(async () => null),
    setUserAgent: vi.fn(),
    session: {},
  }
  function emit(event: string, ...args: unknown[]): void {
    for (const listener of listeners.get(event) ?? []) listener(...args)
  }
  return { contents: contents as unknown as Electron.WebContents, emit }
}

function fakeView(contents: Electron.WebContents) {
  return {
    webContents: contents,
    setBounds: vi.fn(),
    getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    setVisible: vi.fn(),
    addChildView: vi.fn(),
    removeChildView: vi.fn(),
  } as unknown as Electron.WebContentsView
}

function harness(overrides: Partial<Parameters<typeof createBrowserHostService>[0]> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'sc-browser-host-'))
  mkdirSync(dir, { recursive: true })
  const world: FakeWorld = { closed: [] }
  let counter = 0
  const service = createBrowserHostService({
    statePath: join(dir, 'spacecode-browser-state-v1.json'),
    mainWindow: () => null,
    createTab: () => {
      const created = fakeContents(world, `https://page-${(counter += 1)}.example/`)
      return { view: fakeView(created.contents), contents: created.contents, emit: created.emit }
    },
    now: () => 1_000_000,
    ...overrides,
  })
  return {
    service,
    dir,
    world,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

describe('tab 生命周期与归属', () => {
  it('open 创建 tab 并加载地址，投影带编号摘要', async () => {
    const h = harness()
    try {
      const tab = await h.service.open('https://example.com/', 'session-1')
      expect(tab.url).toBe('https://example.com/')
      expect(tab.ownerSessionId).toBe('session-1')
      expect(h.service.listTabs('session-1')).toHaveLength(1)
      expect(h.service.listTabs('other-session')).toHaveLength(0)
    } finally {
      h.cleanup()
    }
  })

  it('close 幂等：关两次只关一次', async () => {
    const h = harness()
    try {
      const tab = await h.service.open('https://example.com/', 'session-1')
      expect(await h.service.close(tab.id, 'session-1')).toBe(true)
      expect(await h.service.close(tab.id, 'session-1')).toBe(false)
      expect(h.service.listTabs('session-1')).toHaveLength(0)
    } finally {
      h.cleanup()
    }
  })

  it('close 先 detach 视图再关闭 contents；getView 在关闭后返回 null', async () => {
    const detached: unknown[] = []
    const h = harness({ detachView: view => detached.push(view) })
    try {
      const tab = await h.service.open('https://example.com/', 'session-1')
      const view = h.service.getView(tab.id)
      expect(view).not.toBeNull()
      expect(await h.service.close(tab.id, 'session-1')).toBe(true)
      expect(detached).toEqual([view])
      expect(h.service.getView(tab.id)).toBeNull()
    } finally {
      h.cleanup()
    }
  })

  it('activateTab 切换投影的 activeTabId 并保留未知 id 不切换', async () => {
    const changes: number[] = []
    const h = harness()
    h.service.onChange(() => changes.push(1))
    try {
      const first = await h.service.open('https://example.com/1', 'session-1')
      const second = await h.service.open('https://example.com/2', 'session-1')
      expect(h.service.projection().activeTabId).toBe(second.id)
      expect(h.service.activateTab(first.id)).toBe(true)
      expect(h.service.projection().activeTabId).toBe(first.id)
      expect(h.service.activateTab('missing')).toBe(false)
      expect(h.service.projection().activeTabId).toBe(first.id)
      expect(changes.length).toBeGreaterThanOrEqual(3)
    } finally {
      h.cleanup()
    }
  })

  it('close 校验归属：别的会话关不掉这个 tab', async () => {
    const h = harness()
    try {
      const tab = await h.service.open('https://example.com/', 'session-1')
      expect(await h.service.close(tab.id, 'session-2')).toBe(false)
      expect(h.service.listTabs('session-1')).toHaveLength(1)
    } finally {
      h.cleanup()
    }
  })

  it('tab 数量上限按会话计', async () => {
    const h = harness({ maxTabsPerSession: 2 })
    try {
      await h.service.open('https://a.example/', 's')
      await h.service.open('https://b.example/', 's')
      await expect(h.service.open('https://c.example/', 's')).rejects.toThrow(/Tab limit/)
      // 别的会话不受影响
      await expect(h.service.open('https://d.example/', 'other')).resolves.toBeDefined()
    } finally {
      h.cleanup()
    }
  })
})

describe('工具调用的归属校验', () => {
  it('导航/快照/点击/输入要求 tab 归属本会话', async () => {
    const h = harness()
    try {
      const tab = await h.service.open('https://example.com/', 'session-1')
      await expect(h.service.navigate(tab.id, 'https://x.example/', 'session-2')).rejects.toThrow(/Unknown browser tab/)
      await expect(h.service.snapshot(tab.id, 'session-2')).rejects.toThrow(/Unknown browser tab/)
      await expect(h.service.click(tab.id, 0, 'session-2')).rejects.toThrow(/Unknown browser tab/)
      await expect(h.service.type(tab.id, 0, 'text', 'session-2')).rejects.toThrow(/Unknown browser tab/)
      await expect(h.service.scroll(tab.id, 100, 'session-2')).rejects.toThrow(/Unknown browser tab/)
    } finally {
      h.cleanup()
    }
  })

  it('归属会话内的操作正常放行并推进状态', async () => {
    const h = harness()
    try {
      const tab = await h.service.open('https://example.com/', 'session-1')
      await h.service.navigate(tab.id, 'https://next.example/', 'session-1')
      const listed = h.service.listTabs('session-1').find(t => t.id === tab.id)
      expect(listed!.url).toBe('https://next.example/')
      const snapshot = await h.service.snapshot(tab.id, 'session-1')
      expect(snapshot.tabId).toBe(tab.id)
      expect(snapshot.revision).toBeGreaterThan(0)
    } finally {
      h.cleanup()
    }
  })
})

describe('接管与 secret 的硬闸门', () => {
  it('接管期间一切 agent 工具被拒且原因可读', async () => {
    const h = harness()
    try {
      const tab = await h.service.open('https://example.com/', 'session-1')
      h.service.beginHold(tab.id, 'takeover')
      await expect(h.service.snapshot(tab.id, 'session-1')).rejects.toThrow(/takeover/)
      await expect(h.service.click(tab.id, 0, 'session-1')).rejects.toThrow(/takeover/)
      await expect(h.service.navigate(tab.id, 'https://x.example/', 'session-1')).rejects.toThrow(/takeover/)
      // close 也不行 —— OpenBot 口径：takeover held 拒绝 close_tab
      await expect(h.service.close(tab.id, 'session-1')).rejects.toThrow(/takeover/)
      h.service.endHold(tab.id)
      await expect(h.service.snapshot(tab.id, 'session-1')).resolves.toBeDefined()
    } finally {
      h.cleanup()
    }
  })

  it('secret 保护期间拒绝快照与脚本执行', async () => {
    const h = harness()
    try {
      const tab = await h.service.open('https://example.com/', 'session-1')
      h.service.beginHold(tab.id, 'secret')
      await expect(h.service.snapshot(tab.id, 'session-1')).rejects.toThrow(/Secure entry is in progress/)
      await expect(h.service.type(tab.id, 0, 'x', 'session-1')).rejects.toThrow(/Secure entry is in progress/)
      h.service.endHold(tab.id)
      await expect(h.service.snapshot(tab.id, 'session-1')).resolves.toBeDefined()
    } finally {
      h.cleanup()
    }
  })
})

describe('空闲冻结/卸载', () => {
  it('激活已睡眠的 tab 会重新建视图并切换 activeTabId', async () => {
    let now = 1_000_000
    const h = harness({ now: () => now, idleUnloadMs: () => 15 * 60_000 })
    try {
      const first = await h.service.open('https://example.com/1', 'session-1')
      await h.service.open('https://example.com/2', 'session-1')
      now += 16 * 60_000
      h.service.sweepIdleTabs()
      expect(h.service.getView(first.id)).toBeNull()
      expect(h.service.activateTab(first.id)).toBe(true)
      expect(h.service.projection().activeTabId).toBe(first.id)
      expect(h.service.getView(first.id)).not.toBeNull()
    } finally {
      h.cleanup()
    }
  })

  it('空闲卸载先 detach 已挂载视图，getView 返回 null', async () => {
    let now = 1_000_000
    const detached: unknown[] = []
    const h = harness({
      now: () => now,
      idleUnloadMs: () => 15 * 60_000,
      detachView: view => detached.push(view),
    })
    try {
      const tab = await h.service.open('https://example.com/', 'session-1')
      const view = h.service.getView(tab.id)
      now += 16 * 60_000
      h.service.sweepIdleTabs()
      expect(detached).toEqual([view])
      expect(h.service.getView(tab.id)).toBeNull()
    } finally {
      h.cleanup()
    }
  })

  it('不可见且空闲超过阈值的 tab 被 unload，重新使用时恢复地址', async () => {
    let now = 1_000_000
    const h = harness({ now: () => now, idleUnloadMs: () => 15 * 60_000 })
    try {
      const tab = await h.service.open('https://example.com/deep', 'session-1')
      now += 16 * 60_000
      h.service.sweepIdleTabs()
      const listed = h.service.listTabs('session-1').find(t => t.id === tab.id)
      expect(listed!.sleeping).toBe(true)
      // 再次使用恢复
      const snapshot = await h.service.snapshot(tab.id, 'session-1')
      expect(snapshot.tabId).toBe(tab.id)
      expect(h.service.listTabs('session-1').find(t => t.id === tab.id)!.sleeping ?? false).toBe(false)
    } finally {
      h.cleanup()
    }
  })

  it('被 agent 使用中的 tab 不冻结', async () => {
    let now = 1_000_000
    const h = harness({ now: () => now, idleUnloadMs: () => 15 * 60_000 })
    try {
      const tab = await h.service.open('https://example.com/', 'session-1')
      now += 16 * 60_000
      // 最近被工具用过（lastUsedAt 被 wake 推进到使用时刻）→ 再过 16 分钟才到阈值
      await h.service.snapshot(tab.id, 'session-1')
      now += 14 * 60_000
      h.service.sweepIdleTabs()
      expect(h.service.listTabs('session-1').find(t => t.id === tab.id)!.sleeping ?? false).toBe(false)
      // 再过 2 分钟（合计超阈值）→ 卸载
      now += 2 * 60_000
      h.service.sweepIdleTabs()
      expect(h.service.listTabs('session-1').find(t => t.id === tab.id)!.sleeping).toBe(true)
    } finally {
      h.cleanup()
    }
  })

  it('接管/secret 中的 tab 不冻结', async () => {
    let now = 1_000_000
    const h = harness({ now: () => now, idleUnloadMs: () => 15 * 60_000 })
    try {
      const tab = await h.service.open('https://example.com/', 'session-1')
      h.service.beginHold(tab.id, 'takeover')
      now += 16 * 60_000
      h.service.sweepIdleTabs()
      expect(h.service.listTabs('session-1').find(t => t.id === tab.id)!.sleeping ?? false).toBe(false)
    } finally {
      h.cleanup()
    }
  })
})

describe('持久化与恢复', () => {
  it('open/close 后落盘，重启后恢复 tab 与地址（未加载，等使用时再载）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-browser-host-'))
    const statePath = join(dir, 'spacecode-browser-state-v1.json')
    const world: FakeWorld = { closed: [] }
    const createTab = () => {
      const created = fakeContents(world)
      return { view: fakeView(created.contents), contents: created.contents, emit: created.emit }
    }
    try {
      const first = createBrowserHostService({ statePath, mainWindow: () => null, createTab })
      await first.open('https://persist.example/page', 'session-1')
      expect(first.listTabs('session-1')).toHaveLength(1)
      first.destroy()

      const second = createBrowserHostService({ statePath, mainWindow: () => null, createTab })
      const restored = second.listTabs('session-1')
      expect(restored).toHaveLength(1)
      expect(restored[0]!.url).toBe('https://persist.example/page')
      expect(restored[0]!.sleeping).toBe(true) // 未加载
      second.destroy()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('重启后地址恢复但环境校验失败时只丢环境不丢 tab', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sc-browser-host-'))
    const statePath = join(dir, 'spacecode-browser-state-v1.json')
    const world: FakeWorld = { closed: [] }
    const createTab = () => {
      const created = fakeContents(world)
      return { view: fakeView(created.contents), contents: created.contents, emit: created.emit }
    }
    try {
      // 手写一份带坏环境的 state
      writeStateFile(statePath)
      const service = createBrowserHostService({ statePath, mainWindow: () => null, createTab })
      const restored = service.listTabs('session-1')
      expect(restored).toHaveLength(1)
      expect(restored[0]!.url).toBe('https://ok.example/')
      service.destroy()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

function writeStateFile(path: string): void {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { writeFileSync } = require('fs') as typeof import('fs')
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      activeTabId: 'tab-2',
      tabs: [{ id: 'tab-2', url: 'https://ok.example/', ownerSessionId: 'session-1', createdAt: 1, environment: { colorScheme: 'bogus' } }],
    }),
    'utf-8',
  )
}

describe('投影给 UI', () => {
  it('projection 汇总全部 tab 与 hold 状态', async () => {
    const h = harness()
    try {
      const tab = await h.service.open('https://example.com/', 'session-1')
      h.service.beginHold(tab.id, 'takeover')
      const projection = h.service.projection()
      expect(projection.tabs).toHaveLength(1)
      const summary = projection.tabs[0] as BrowserTabSummary
      expect(summary.hold).toBe('takeover')
      expect(projection.holds).toHaveLength(1)
    } finally {
      h.cleanup()
    }
  })

  it('onChange 订阅拿得到变更通知', async () => {
    const h = harness()
    try {
      const events: unknown[] = []
      const off = h.service.onChange(() => { events.push(1) })
      await h.service.open('https://example.com/', 'session-1')
      expect(events.length).toBeGreaterThan(0)
      off()
    } finally {
      h.cleanup()
    }
  })
})
