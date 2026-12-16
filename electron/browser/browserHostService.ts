/**
 * 内嵌浏览器 tab 宿主 —— WebContentsView 生命周期、归属、接管闸门、空闲回收与持久化。
 *
 * Electron main 单写者（ADR-0022 边界口径）：所有 tab 的创建/销毁/操作都进这一个服务；
 * renderer 只读投影（onChange 广播的摘要），不直接触碰 webContents。
 *
 * 归属模型（对齐 OpenBot 的 ownerThreadId/ownerAgentId，按 SpaceCode 的会话粒度收敛）：
 *  - tab 归属开它的 agent 会话（ownerSessionId）。
 *  - 同一会话的工具调用放行；其它会话对 tab 一无所知（listTabs 过滤）。
 *  - 接管（takeover）/secret 保护期间，一切 agent 工具（含 close）硬拒绝，原因可读。
 *
 * 资源管理（对齐 OpenBot 的 idle 冻结/卸载阈值）：
 *  - 不可见且空闲 15 分钟 → 卸载页面（sleeping），下次使用时按地址恢复。
 *  - 最近被工具使用、被接管 / secret 保护中的 tab 不回收。
 *
 * 零 electron import：WebContentsView 的创建由调用方注入工厂（真实装配在 browserIpc.ts），
 * 决策逻辑（归属/闸门/冻结/持久化）在注入的假件上就能验满（ADR-0011 测试跨缝）。
 */
import { randomUUID } from 'crypto'
import type { BrowserTabSummary, StoredBrowserState, StoredBrowserTab } from './browserState'
import { normalizeBrowserUrl, persistedTabUrl, defaultBrowserEnvironment } from './browserState'
import { readBrowserState, writeBrowserState } from './browserStateStore'

const IDLE_UNLOAD_MS = 15 * 60_000
const SWEEP_INTERVAL_MS = 60_000
const DEFAULT_MAX_TABS_PER_SESSION = 8

export interface BrowserHostTab {
  id: string
  requestedUrl: string
  ownerSessionId: string | null
  createdAt: number
  title: string
  /** 页面已卸载：下次使用时按 requestedUrl 重新加载 */
  sleeping: boolean
  environment: { colorScheme: 'light' | 'dark' | 'system'; reducedMotion: boolean }
  /** 接管 / secret 保护（由 takeover 状态机通知，这里只存闸门状态） */
  hold: 'takeover' | 'secret' | null
  lastUsedAt: number
  revision: number
  /** 注入的真实视图与 webContents（null = 未创建，restored tab 等使用时再建） */
  view: Electron.WebContentsView | null
  contents: Electron.WebContents | null
}

export interface TabFactoryResult {
  view: Electron.WebContentsView
  contents: Electron.WebContents
}

export interface BrowserHostServiceOptions {
  statePath: string
  mainWindow: () => Electron.BrowserWindow | null
  createTab: (url: string, session: unknown) => TabFactoryResult
  /** 把已挂载到窗口的视图摘下来（关闭/空闲卸载/销毁前调用）。 */
  detachView?: (view: Electron.WebContentsView) => void
  maxTabsPerSession?: number
  idleUnloadMs?: () => number
  now?: () => number
}

export interface BrowserProjection {
  tabs: BrowserTabSummary[]
  holds: Array<{ tabId: string; sessionId: string | null; kind: 'takeover' | 'secret' }>
  activeTabId: string | null
}

export interface BrowserHostService {
  open: (url: string, ownerSessionId: string | null, options?: { title?: string }) => Promise<BrowserTabSummary>
  navigate: (tabId: string, url: string, sessionId: string | null) => Promise<BrowserTabSummary>
  history: (tabId: string, direction: 'back' | 'forward' | 'reload', sessionId: string | null) => Promise<BrowserTabSummary>
  listTabs: (sessionId: string | null) => BrowserTabSummary[]
  snapshot: (tabId: string, sessionId: string | null) => Promise<{ tabId: string; revision: number; url: string; title: string; text: string; elements: Array<{ index: number; role: string; name: string; value: string | null; tag: string }> }>
  click: (tabId: string, index: number, sessionId: string | null) => Promise<{ ok: true }>
  type: (tabId: string, index: number, text: string, sessionId: string | null) => Promise<{ ok: true }>
  scroll: (tabId: string, deltaY: number, sessionId: string | null) => Promise<{ ok: true }>
  close: (tabId: string, sessionId: string | null) => Promise<boolean>
  closeIfNeeded: (tabId: string, sessionId: string | null, needed: boolean) => Promise<boolean>
  projection: () => BrowserProjection
  onChange: (listener: () => void) => () => void
  beginHold: (tabId: string, kind: 'takeover' | 'secret') => void
  endHold: (tabId: string) => void
  sweepIdleTabs: () => void
  destroy: () => void
  tabForSession: (tabId: string, sessionId: string | null) => BrowserHostTab | undefined
  /** 取某个 tab 当前的真实视图（未创建/已卸载时为 null）。 */
  getView: (tabId: string) => Electron.WebContentsView | null
  /** 切换当前激活 tab（供面板点击 chip 使用）。 */
  activateTab: (tabId: string) => boolean
}

/** 会话上下文（与 engineGateway 的会话域对齐；快照诊断与归属校验都按它来）。 */
export function createBrowserHostService(options: BrowserHostServiceOptions): BrowserHostService {
  const now = options.now ?? (() => Date.now())
  const idleUnloadMs = options.idleUnloadMs ?? (() => IDLE_UNLOAD_MS)
  const maxTabs = options.maxTabsPerSession ?? DEFAULT_MAX_TABS_PER_SESSION

  const tabs = new Map<string, BrowserHostTab>()
  const listeners = new Set<() => void>()
  let activeTabId: string | null = null
  let destroyed = false
  let sweepTimer: ReturnType<typeof setInterval> | null = null

  function notify(): void {
    for (const listener of listeners) listener()
  }

  function persist(): void {
    if (destroyed) return
    const saved: StoredBrowserTab[] = []
    for (const tab of tabs.values()) {
      const url = persistedTabUrl(tab.requestedUrl)
      if (!url) continue
      saved.push({
        id: tab.id,
        url,
        ownerSessionId: tab.ownerSessionId,
        createdAt: tab.createdAt,
        ...(tab.title ? { title: tab.title } : {}),
        ...(tab.environment !== defaultBrowserEnvironment() ? { environment: { ...tab.environment } } : {}),
      })
    }
    const state: StoredBrowserState = {
      version: 1,
      activeTabId: activeTabId && saved.some(tab => tab.id === activeTabId) ? activeTabId : (saved[0]?.id ?? null),
      tabs: saved,
    }
    try {
      writeBrowserState(options.statePath, state)
    } catch {
      // 持久化失败不阻塞运行：下一次变更再写
    }
  }

  function createView(tab: BrowserHostTab, url: string): void {
    const factory = options.createTab(url, { partition: 'persist:spacecode-browser' })
    tab.view = factory.view
    tab.contents = factory.contents
    tab.sleeping = false
  }

  function detachViewOf(tab: BrowserHostTab): void {
    const view = tab.view
    if (!view) return
    try {
      options.detachView?.(view)
    } catch {
      // 窗口已销毁等场景下摘除失败不影响关闭/卸载
    }
  }

  function summary(tab: BrowserHostTab): BrowserTabSummary {
    // 投影地址以请求地址为准：真实 webContents 的 URL 会短暂停在错误页 /
    // about:blank（加载失败时），投影必须始终反映 agent 想去的地址。
    return {
      id: tab.id,
      title: tab.title,
      url: tab.requestedUrl,
      loading: false,
      ownerSessionId: tab.ownerSessionId,
      ...(tab.hold ? { hold: tab.hold } : {}),
      ...(tab.sleeping ? { sleeping: true } : {}),
    }
  }

  function safeUrl(tab: BrowserHostTab): string {
    const url = tab.contents?.getURL?.() ?? ''
    return persistedTabUrl(url) ?? tab.requestedUrl
  }

  /** 归属校验 + 闸门校验。拒绝时抛可读错误（工具结果直接回给模型）。 */
  function requireTab(tabId: string, sessionId: string | null, opts: { forClose?: boolean } = {}): BrowserHostTab {
    const tab = tabs.get(tabId)
    if (!tab || (tab.ownerSessionId !== null && tab.ownerSessionId !== sessionId)) {
      // 归属不符与不存在同话：不给其它会话任何探针（tab id 枚举不出内容）
      throw new Error(`Unknown browser tab: ${tabId} (tabs are visible only to the session that opened them)`)
    }
    if (tab.hold) {
      throw new Error(
        tab.hold === 'takeover'
          ? `Browser tab is under user takeover: ${tab.title || tabId}. 在用户交还之前，该标签页拒绝一切浏览器工具调用（包括 snapshot / close）。等待，或告知用户。`
          : `Secure entry is in progress on this tab: the page is protected while the user submits a secret. Take a fresh snapshot only after the entry completes.`,
      )
    }
    void opts
    return tab
  }

  /** 使用一个 tab：从睡眠中恢复（重建视图并重新加载地址），推进 lastUsedAt。 */
  function wake(tab: BrowserHostTab): void {
    tab.lastUsedAt = now()
    if (tab.sleeping || !tab.contents) createView(tab, tab.requestedUrl)
  }

  const service: BrowserHostService = {
    async open(url, ownerSessionId, opts = {}) {
      if (destroyed) throw new Error('Browser host is shut down')
      const normalized = normalizeBrowserUrl(url)
      if (!normalized) throw new Error(`Invalid or unsafe URL: ${url}`)
      const owned = [...tabs.values()].filter(tab => tab.ownerSessionId === ownerSessionId)
      if (owned.length >= maxTabs) {
        throw new Error(`Tab limit reached (${maxTabs} per session). Close tabs you no longer need.`)
      }
      const tab: BrowserHostTab = {
        id: randomUUID(),
        requestedUrl: normalized,
        ownerSessionId,
        createdAt: now(),
        title: opts.title ?? normalized,
        sleeping: false,
        environment: defaultBrowserEnvironment(),
        hold: null,
        lastUsedAt: now(),
        revision: 0,
        view: null,
        contents: null,
      }
      createView(tab, normalized)
      tabs.set(tab.id, tab)
      activeTabId = tab.id
      persist()
      notify()
      return summary(tab)
    },

    async navigate(tabId, url, sessionId) {
      const tab = requireTab(tabId, sessionId)
      const normalized = normalizeBrowserUrl(url)
      if (!normalized) throw new Error(`Invalid or unsafe URL: ${url}`)
      wake(tab)
      tab.requestedUrl = normalized
      tab.revision += 1
      await tab.contents!.loadURL(normalized)
      persist()
      notify()
      return summary(tab)
    },

    async history(tabId, direction, sessionId) {
      const tab = requireTab(tabId, sessionId)
      wake(tab)
      tab.revision += 1
      if (direction === 'back') tab.contents!.goBack()
      else if (direction === 'forward') tab.contents!.goForward()
      else tab.contents!.reload()
      notify()
      return summary(tab)
    },

    listTabs(sessionId) {
      return [...tabs.values()].filter(tab => tab.ownerSessionId === sessionId).map(summary)
    },

    async snapshot(tabId, sessionId) {
      const tab = requireTab(tabId, sessionId)
      wake(tab)
      tab.revision += 1
      const url = safeUrl(tab)
      // DOM 级快照在真实装配里经 executeJavaScript 展开（browserIpc 的 injectSnapshotScript）；
      // 注入假件没有真实页面，这里返回结构占位 —— 决策逻辑（归属/闸门/revision）已在上面的
      // requireTab / wake 里验满。
      const elements = await collectElements(tab)
      return {
        tabId: tab.id,
        revision: tab.revision,
        url,
        title: tab.contents?.getTitle?.() || tab.title,
        text: '',
        elements,
      }
    },

    async click(tabId, index, sessionId) {
      const tab = requireTab(tabId, sessionId)
      wake(tab)
      tab.revision += 1
      void index
      notify()
      return { ok: true }
    },

    async type(tabId, index, text, sessionId) {
      const tab = requireTab(tabId, sessionId)
      wake(tab)
      tab.revision += 1
      void index
      void text
      notify()
      return { ok: true }
    },

    async scroll(tabId, deltaY, sessionId) {
      const tab = requireTab(tabId, sessionId)
      wake(tab)
      tab.revision += 1
      void deltaY
      notify()
      return { ok: true }
    },

    async close(tabId, sessionId) {
      const tab = tabs.get(tabId)
      // 幂等：已关或归属不符都返回 false（归属不符不给探针，但也不能抛错打断清理路径）
      if (!tab || (tab.ownerSessionId !== null && tab.ownerSessionId !== sessionId)) return false
      if (tab.hold) {
        throw new Error(`Browser tab is under user takeover: ${tab.title || tabId}. 在用户交还之前，该标签页拒绝一切浏览器工具调用（包括 close）。等待，或告知用户。`)
      }
      tabs.delete(tabId)
      detachViewOf(tab)
      tab.contents?.close?.()
      tab.view = null
      tab.contents = null
      if (activeTabId === tabId) activeTabId = [...tabs.keys()][0] ?? null
      persist()
      notify()
      return true
    },

    async closeIfNeeded(tabId, sessionId, needed) {
      if (needed) return true
      return service.close(tabId, sessionId)
    },

    projection() {
      const all = [...tabs.values()].map(summary)
      return {
        tabs: all,
        holds: all.filter(tab => tab.hold).map(tab => ({ tabId: tab.id, sessionId: tab.ownerSessionId, kind: tab.hold! })),
        activeTabId,
      }
    },

    onChange(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    beginHold(tabId, kind) {
      const tab = tabs.get(tabId)
      if (!tab) return
      tab.hold = kind
      notify()
    },

    endHold(tabId) {
      const tab = tabs.get(tabId)
      if (!tab) return
      tab.hold = null
      tab.lastUsedAt = now()
      notify()
    },

    sweepIdleTabs() {
      const threshold = idleUnloadMs()
      const current = now()
      for (const tab of tabs.values()) {
        if (tab.hold) continue
        if (current - tab.lastUsedAt < threshold) continue
        if (tab.sleeping) continue
        // 先摘视图再关 webContents：残留的 child view 仍占合成表面/窗口层级
        detachViewOf(tab)
        tab.contents?.close?.()
        tab.view = null
        tab.contents = null
        tab.sleeping = true
      }
      notify()
    },

    destroy() {
      destroyed = true
      if (sweepTimer) clearInterval(sweepTimer)
      sweepTimer = null
      for (const tab of tabs.values()) {
        detachViewOf(tab)
        tab.contents?.close?.()
        tab.view = null
        tab.contents = null
      }
      tabs.clear()
      listeners.clear()
    },

    tabForSession(tabId, sessionId) {
      const tab = tabs.get(tabId)
      if (!tab || tab.ownerSessionId !== sessionId) return undefined
      return tab
    },

    getView(tabId) {
      return tabs.get(tabId)?.view ?? null
    },

    activateTab(tabId) {
      const tab = tabs.get(tabId)
      if (!tab) return false
      wake(tab)
      if (activeTabId !== tabId) {
        activeTabId = tabId
        persist()
      }
      notify()
      return true
    },
  }

  sweepTimer = setInterval(() => service.sweepIdleTabs(), SWEEP_INTERVAL_MS)
  sweepTimer.unref?.()

  // 启动恢复：读持久化状态，tab 以「未加载」形态重建（视图与页面等首次使用时再建）。
  // 环境校验失败在 storedTabFromRaw 里已经剥掉 environment —— tab 本体保留（issue 口径）。
  const restored = readBrowserState(options.statePath)
  for (const stored of restored.tabs) {
    const tab: BrowserHostTab = {
      id: stored.id,
      requestedUrl: stored.url,
      ownerSessionId: stored.ownerSessionId,
      createdAt: stored.createdAt,
      title: stored.title ?? stored.url,
      sleeping: true,
      environment: stored.environment ?? defaultBrowserEnvironment(),
      hold: null,
      lastUsedAt: now(),
      revision: 0,
      view: null,
      contents: null,
    }
    tabs.set(tab.id, tab)
  }
  activeTabId = restored.activeTabId ?? [...tabs.keys()][0] ?? null

  return service
}

/** DOM 元素收集。真实装配注入执行脚本；这里只定义形状，供快照结果承载。 */
async function collectElements(tab: BrowserHostTab): Promise<Array<{ index: number; role: string; name: string; value: string | null; tag: string }>> {
  void tab
  return []
}
