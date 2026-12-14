/**
 * 内嵌浏览器 MCP 服务器 —— 协议与安全外壳在 tools/loopbackMcpServer，这一层提供
 * 浏览器的工具表、说明书、宿主（browserHostService + browserTakeover）的接线与单例生命周期。
 *
 * 与 imageGenMcpServer / todoMcpServer 同款：内置服务器不写进 mcp-servers.json，
 * 只作为 spawn 时的额外条目存在，用户设置里看不到、删不掉。
 */
import { join } from 'path'
import { BROWSER_MCP_SERVER_KEY } from '@/shared/browserTools'
import { callBrowserTool, BROWSER_MCP_TOOLS } from './browserTools'
import type { BrowserTabView } from './browserTools'
import { createBrowserHostService, type BrowserHostService } from './browserHostService'
import type { BrowserTabSummary } from './browserState'
import { createBrowserTakeover, setBrowserTakeover, type BrowserTakeover } from './browserTakeover'
import { info, warn } from '../infra/logger'
import { createLoopbackMcpServer, type LoopbackMcpEntry, type LoopbackMcpServer } from '../tools/loopbackMcpServer'

const SERVER_INSTRUCTIONS = [
  'The embedded browser keeps persistent tabs: pages keep their state and sign-ins between turns.',
  'open returns the first snapshot; navigate returns a fresh one. Operate elements by their snapshot index, never by pixel coordinates.',
  'Take a fresh snapshot after every state-changing action to verify.',
  'request_takeover hands the tab to the user for sign-in steps you cannot complete (OAuth choice, CAPTCHA, passkeys); the call waits until the user releases it. While held, all browser tools on the tab are refused.',
  'submit_secret shows the user a secure input card: the secret is typed by the user and filled into the page directly. It never enters your context. Never pass a secret as a tool argument anywhere.',
  'Close tabs a task no longer needs.',
].join('\n')

export interface BrowserMcpHostOptions {
  stateDir: () => string
  hostAvailable: () => boolean
  createHost: () => { host: BrowserHostService; takeover: BrowserTakeover }
}

/** 保持与 todo/imagegen 相同的导出形态：两个引擎的注入点 import 这两个类型。 */
export type BrowserMcpEntry = LoopbackMcpEntry
export type BrowserMcpServer = LoopbackMcpServer

// ── 单例：会话 spawn 前拿条目，退出时收口 ──────────────────────────

let instance: BrowserMcpServer | null = null
let starting: Promise<BrowserMcpServer> | null = null
let host: BrowserHostService | null = null
let takeover: BrowserTakeover | null = null

function ensureHost(options: BrowserMcpHostOptions): { host: BrowserHostService; takeover: BrowserTakeover } {
  if (!host || !takeover) {
    const created = options.createHost()
    host = created.host
    takeover = created.takeover
    setBrowserTakeover(created.takeover)
  }
  return { host, takeover }
}

export function startBrowserMcpServer(options: BrowserMcpHostOptions): Promise<BrowserMcpServer> {
  if (instance) return Promise.resolve(instance)
  if (!starting) {
    const created = createLoopbackMcpServer({
      serverKey: BROWSER_MCP_SERVER_KEY,
      instructions: SERVER_INSTRUCTIONS,
      logTag: 'BrowserMcp',
      tools: BROWSER_MCP_TOOLS,
      dispatch: (context, name, args) => dispatchBrowserTool(options, context, name, args),
      unexpectedErrorPrefix: 'The browser tool failed unexpectedly',
    })
    starting = created
      .start()
      .then(() => {
        instance = created
        starting = null
        return created
      })
      .catch(err => {
        starting = null
        warn('BrowserMcp', 'Failed to start; agent browser tools will be unavailable', { error: String(err) })
        throw err
      })
  }
  return starting
}

/** 摘要投影 → 工具视图（tabId 命名统一）。 */
function toView(tab: BrowserTabSummary): BrowserTabView {
  return { tabId: tab.id, url: tab.url, title: tab.title, sleeping: tab.sleeping ?? false }
}

async function dispatchBrowserTool(
  options: BrowserMcpHostOptions,
  context: { sessionId: string | null },
  name: string,
  args: unknown,
) {
  if (!options.hostAvailable()) {
    return {
      content: [{ type: 'text' as const, text: 'The embedded browser is not available in this window. The user can open it from the InfoPanel; try again once it is open.' }],
      isError: true,
    }
  }
  const { host, takeover } = ensureHost(options)
  return callBrowserTool(name, args, context, {
    open: async (url, sessionId) => toView(await host.open(url, sessionId)),
    navigate: async (tabId, url, sessionId) => toView(await host.navigate(tabId, url, sessionId)),
    listTabs: async sessionId => (await Promise.resolve(host.listTabs(sessionId))).map(toView),
    snapshot: (tabId, sessionId) => host.snapshot(tabId, sessionId),
    click: (tabId, index, sessionId) => host.click(tabId, index, sessionId),
    type: (tabId, index, text, sessionId) => host.type(tabId, index, text, sessionId),
    scroll: (tabId, deltaY, sessionId) => host.scroll(tabId, deltaY, sessionId),
    close: async (tabId, sessionId) => ({ closed: await host.close(tabId, sessionId) }),
    requestTakeover: async (tabId, sessionId, reason) => {
      // 接管等待期间 tab 进 hold：该会话的一切浏览器工具（含 close）被 host 硬拒绝
      host.beginHold(tabId, 'takeover')
      try {
        const result = await takeover.requestTakeover(sessionId ?? '', tabId, reason)
        return { released: result.released, completed: result.completed }
      } finally {
        host.endHold(tabId)
      }
    },
    submitSecret: async (tabId, sessionId) => {
      // secret 保护期间同样进 hold：快照/脚本被拒绝，防止页面状态被读走
      host.beginHold(tabId, 'secret')
      try {
        const result = await takeover.requestSecret(sessionId ?? '', tabId, 'password', secret => {
          // filler 把 secret 经 webContents.executeJavaScript 打进页面：值只出现在
          // 主进程内存与页面 DOM，不落日志、不进模型上下文。
          void fillSecretIntoPage(host, tabId, secret)
          info('BrowserMcp', `Secret submitted for tab ${tabId.slice(0, 8)}`)
        })
        return { submitted: result.submitted }
      } finally {
        host.endHold(tabId)
      }
    },
  })
}

/** 把 secret 填进当前聚焦的输入框并触发提交。值不进任何日志或返回值。 */
async function fillSecretIntoPage(host: BrowserHostService, tabId: string, secret: string): Promise<void> {
  const internals = host as unknown as {
    tabForSession: (id: string, sid: string | null) => { contents: Electron.WebContents | null } | undefined
    projection: () => { tabs: Array<{ id: string; ownerSessionId: string | null }>; activeTabId: string | null }
  }
  const tab0 = internals.projection().tabs.find(entry => entry.id === tabId)
  const tab = internals.tabForSession(tabId, tab0?.ownerSessionId ?? null)
  const contents = tab?.contents
  if (!contents) return
  const script = `(function () {
    const el = document.activeElement;
    const target = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') ? el
      : document.querySelector('input[type=password]:not([disabled])');
    if (!target) return false;
    target.focus();
    target.value = ${JSON.stringify(secret)};
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.dispatchEvent(new Event('change', { bubbles: true }));
    const form = target.closest('form');
    if (form) {
      const submit = form.querySelector('button[type=submit], input[type=submit]');
      if (submit) { submit.click(); return true; }
      form.requestSubmit ? form.requestSubmit() : form.submit();
    }
    return true;
  })()`
  try {
    await contents.executeJavaScript(script, false)
  } catch {
    // 页面导航中填入失败：不重试（secrets are not retried），用户可再走一次 submit_secret
  }
}

/** 注入给引擎的 MCP 条目。服务器还没起来时返回 null（与生图同口径）。 */
export function getBrowserMcpEntry(sessionId: string | null, projectRoot?: string | null): BrowserMcpEntry | null {
  if (!instance || instance.port === 0) return null
  return instance.entry(sessionId, projectRoot)
}

export async function stopBrowserMcpServer(): Promise<void> {
  const current = instance
  instance = null
  starting = null
  setBrowserTakeover(null)
  if (host) {
    host.destroy()
    host = null
  }
  takeover = null
  if (current) await current.stop()
}

/** 供装配层（browserIpc）构造宿主：默认把状态文件放在 userData 下。 */
export function defaultBrowserStatePath(stateDir: string): string {
  return join(stateDir, 'spacecode-browser-state-v1.json')
}

export function createDefaultHost(options: { stateDir: string; mainWindow: () => Electron.BrowserWindow | null }): { host: BrowserHostService; takeover: BrowserTakeover } {
  const host = createBrowserHostService({
    statePath: defaultBrowserStatePath(options.stateDir),
    mainWindow: options.mainWindow,
    // createTab 的真实装配在 browserIpc（WebContentsView + persist:spacecode-browser）；
    // 这里先给一个不可用的占位，装配层注入后覆盖。
    createTab: () => {
      throw new Error('Browser view factory is not wired; open the browser panel first.')
    },
  })
  const takeover = createBrowserTakeover({
    tabFor: tabId => host.projection().tabs.find(tab => tab.id === tabId),
    sendDialog: (sessionId, request) => {
      // 真实广播在 browserIpc 接线；这里默认 no-op 以保持模块独立可测。
      void sessionId
      void request
    },
    sendClosed: (sessionId, event) => {
      void sessionId
      void event
    },
  })
  return { host, takeover }
}
