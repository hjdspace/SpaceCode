/**
 * 浏览器接管（takeover）与 secret 通道的挂起状态机。
 *
 * 接管卡 / secret 卡是宿主自持的：不挂任一引擎的权限管线（与生图授权同款理由，
 * 两个引擎管线形态不同），复用既有的宿主问答通道（ExtensionDialogRequest 帧 +
 * extensionDialogService 卡片），没有新卡片组件、没有新 IPC 通道。
 *
 * 语义对齐 OpenBot：
 *  - 接管等待期间，该 tab 对一切 agent 工具关闭（硬闸门在 browserHostService）。
 *  - secret 走 `input` 帧：密码从渲染层经应答帧直达 filler 回调，绝不进模型上下文、
 *    不进工具参数；本模块发出的帧（会进 renderer 状态与日志）不含密码。
 *  - 无人应答按 watchdog 自动释放：等不到人就拒绝，绝不默认放行，也绝不挂死工具调用。
 *
 * 零 electron：发帧、计时由调用方注入。
 */
import { EXTENSION_DIALOG_WATCHDOG_MS } from '@/shared/channels/claudeCode'
import type { ExtensionDialogAnswer, ExtensionDialogClosedEvent, ExtensionDialogRequest } from '@/shared/channels/claudeCode'
import type { BrowserTabSummary, BrowserTabHold } from './browserState'

/** 一次接管等待的最终结果。released=true 表示 tab 已回到 agent 可用状态。 */
export interface TakeoverResult {
  released: boolean
  /** 用户点了「完成」才为 true；取消 / 超时都是 false */
  completed: boolean
}

export interface SecretResult {
  /** 用户提交且 filler 已被调用才为 true */
  submitted: boolean
}

export interface HeldHold {
  tabId: string
  sessionId: string
  kind: BrowserTabHold
  startedAt: number
  /** 应答这张卡的 dialogId（渲染层经 respondExtensionDialog 原路回答）。 */
  dialogId: string
}

const RELEASE_OPTION = '接管完成，交还'
const CANCEL_OPTION = '取消'

export interface BrowserTakeoverDeps {
  tabFor: (tabId: string) => BrowserTabSummary | undefined
  sendDialog: (sessionId: string, request: ExtensionDialogRequest) => void
  sendClosed: (sessionId: string, event: ExtensionDialogClosedEvent) => void
  mintId?: () => string
  /** 接管/secret 挂起的最长等待；测试注入短值。默认与引擎对话框 watchdog 同口径。 */
  holdMs?: () => number
  now?: () => number
}

export interface BrowserTakeover {
  requestTakeover: (sessionId: string, tabId: string, reason?: string) => Promise<TakeoverResult>
  requestSecret: (
    sessionId: string,
    tabId: string,
    method: 'password' | 'otp',
    fill: (secret: string) => void,
  ) => Promise<SecretResult>
  /** 命中宿主自持的卡就地结算并返回 true；未命中返回 false（调用方透传给引擎）。 */
  respond: (dialogId: string, answer: ExtensionDialogAnswer) => boolean
  holdsTab: (tabId: string) => boolean
  heldHolds: () => HeldHold[]
  /** 会话中止（用户点停止 / 进程没了）时按 aborted 关掉它的待应答卡；null = 全部。 */
  cancelSession: (sessionId: string | null) => void
}

interface PendingHold {
  sessionId: string
  tabId: string
  kind: BrowserTabHold
  dialogId: string
  timer: ReturnType<typeof setTimeout>
  settle: (answer: ExtensionDialogAnswer) => void
}

function siteOf(tab: BrowserTabSummary): string {
  try {
    return new URL(tab.url).host || tab.url
  } catch {
    return tab.url
  }
}

function truncate(text: string, max = 300): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

export function createBrowserTakeover(deps: BrowserTakeoverDeps): BrowserTakeover {
  const pending = new Map<string, PendingHold>()
  const mintId = deps.mintId ?? (() => `browser-${Math.random().toString(36).slice(2)}-${Date.now()}`)
  const holdMs = deps.holdMs ?? (() => EXTENSION_DIALOG_WATCHDOG_MS)
  const now = deps.now ?? (() => Date.now())

  function close(entry: PendingHold, reason: ExtensionDialogClosedEvent['reason']): void {
    deps.sendClosed(entry.sessionId, { dialogId: entry.dialogId, method: entry.kind === 'takeover' ? 'select' : 'input', reason })
  }

  function release(entry: PendingHold, answer: ExtensionDialogAnswer, reason: ExtensionDialogClosedEvent['reason']): void {
    pending.delete(entry.dialogId)
    clearTimeout(entry.timer)
    close(entry, reason)
    entry.settle(answer)
  }

  function begin(
    sessionId: string,
    tabId: string,
    kind: BrowserTabHold,
    request: Omit<ExtensionDialogRequest, 'dialogId'>,
  ): Promise<ExtensionDialogAnswer> {
    const dialogId = mintId()
    const entry: PendingHold = {
      sessionId,
      tabId,
      kind,
      dialogId,
      timer: null as unknown as ReturnType<typeof setTimeout>,
      settle: () => {},
    }
    const promise = new Promise<ExtensionDialogAnswer>(resolve => {
      entry.settle = resolve
      // 无人应答就自动释放：等不到人时绝不默认放行，也绝不把 MCP 调用挂死。
      entry.timer = setTimeout(() => {
        const expired = pending.get(dialogId)
        if (!expired) return
        release(expired, { kind: 'cancel' }, 'watchdog')
      }, Math.max(1, holdMs()))
    })
    pending.set(dialogId, entry)
    deps.sendDialog(sessionId, { dialogId, ...request })
    return promise
  }

  return {
    requestTakeover(sessionId, tabId, reason) {
      const tab = deps.tabFor(tabId)
      if (!tab) return Promise.reject(new Error(`Unknown browser tab: ${tabId}`))
      if ([...pending.values()].some(entry => entry.tabId === tabId)) {
        return Promise.reject(new Error('A takeover of this tab already waits for the user. Wait for it to return.'))
      }
      const site = siteOf(tab)
      return begin(sessionId, tabId, 'takeover', {
        method: 'select',
        title: `需要你接管页面：${site}`,
        message: [
          `助手请求接管 ${site} 上的页面${tab.title ? `（${truncate(tab.title, 80)}）` : ''}。`,
          reason ? `原因：${truncate(reason)}` : '助手无法完成当前步骤（登录验证 / 验证码 / 需要人的决定）。',
          '接管期间该标签页对助手完全锁定；完成后请点「接管完成，交还」。',
        ].join('\n'),
        options: [RELEASE_OPTION, CANCEL_OPTION],
      }).then(answer => {
        const completed = answer.kind === 'value' && answer.value === RELEASE_OPTION
        return { released: true, completed }
      })
    },

    requestSecret(sessionId, tabId, method, fill) {
      const tab = deps.tabFor(tabId)
      if (!tab) return Promise.reject(new Error(`Unknown browser tab: ${tabId}`))
      if ([...pending.values()].some(entry => entry.tabId === tabId)) {
        return Promise.reject(new Error('A takeover of this tab already waits for the user. Wait for it to return.'))
      }
      const site = siteOf(tab)
      return begin(sessionId, tabId, 'secret', {
        method: 'input',
        title: method === 'password' ? `输入 ${site} 的密码` : `输入 ${site} 的验证码`,
        message: [
          '密码 / 验证码通过安全通道直接填入页面：',
          '不会出现在对话记录、工具参数或日志里。',
          '助手只会看到「已提交」，看不到内容。留空提交或不提交则不填。',
        ].join('\n'),
        placeholder: method === 'password' ? '密码' : '验证码',
      }).then(answer => {
        const value = answer.kind === 'value' ? answer.value.trim() : ''
        if (!value) return { submitted: false }
        fill(value)
        return { submitted: true }
      })
    },

    respond(dialogId, answer) {
      const entry = pending.get(dialogId)
      if (!entry) return false
      release(entry, answer, 'answered')
      return true
    },

    holdsTab(tabId) {
      return [...pending.values()].some(entry => entry.tabId === tabId)
    },

    heldHolds() {
      return [...pending.values()].map(entry => ({
        tabId: entry.tabId,
        sessionId: entry.sessionId,
        kind: entry.kind,
        startedAt: now(),
        dialogId: entry.dialogId,
      }))
    },

    cancelSession(sessionId) {
      for (const entry of [...pending.values()]) {
        if (sessionId !== null && entry.sessionId !== sessionId) continue
        release(entry, { kind: 'cancel' }, 'aborted')
      }
    },
  }
}

// ── 宿主登记表：engineGateway 在把应答交给引擎之前先问这里 ────────────────
//
// 与 respondImageGenDialog 同款：登记表放在零依赖模块层，网关只认这个查询口，
// 实例由应用启动时接线。

let hostTakeover: BrowserTakeover | null = null

export function setBrowserTakeover(instance: BrowserTakeover | null): void {
  hostTakeover = instance
}

export function respondBrowserTakeover(dialogId: string, answer: ExtensionDialogAnswer): boolean {
  return hostTakeover?.respond(dialogId, answer) ?? false
}

export function cancelBrowserTakeovers(sessionId: string | null): void {
  hostTakeover?.cancelSession(sessionId)
}

/** 接管/secret 等待期间拒绝工具调用的可读原因（issue 验收口径）。 */
export function formatTakeoverSummary(sessionId: string, tabTitle: string, text?: { takeover?: string; blocked?: string }): string {
  void sessionId
  const table = { takeover: '{tab} 正由用户接管：在用户交还之前，该标签页拒绝一切浏览器工具调用（包括 snapshot）。等待，或告知用户。', blocked: '...', ...text }
  return table.takeover.replace('{tab}', tabTitle)
}
