/**
 * 内嵌浏览器的 agent 工具面 —— 工具定义（JSON Schema）、参数校验与分发。
 *
 * 最小集（issue 步骤 3）：open / navigate / snapshot / click / type / scroll / close
 * + list_tabs / request_takeover / submit_secret。`run_script` 与像素级操作后续再加。
 *
 * 语义对齐 OpenBot：
 *  - open / navigate 返回首个快照，省一轮 snapshot 调用；
 *  - snapshot 输出编号元素（index/role/name/value/tag），agent 按索引操作而不是像素坐标；
 *  - submit_secret 绝不接受 secret 参数：密码只从用户在面板里的输入，经 takeover 状态机
 *    直达 filler（browserTakeover.requestSecret），不经模型上下文与工具参数；
 *  - 归属 / 接管闸门的拒绝原样透传为 isError（browserHostService 已给出可读原因）。
 *
 * 依赖注入：宿主行为全部由 BrowserToolDeps 提供（真实装配在 browserMcpServer），
 * 本模块零 fs / 零 electron（ADR-0011：测试真的 import 被测模块）。
 */
import { normalizeBrowserUrl } from './browserState'
import type { LoopbackMcpContext, LoopbackMcpToolDefinition, LoopbackMcpToolResult } from '../tools/loopbackMcpServer'

export interface BrowserTabView {
  tabId: string
  url: string
  title: string
  sleeping: boolean
}

export interface BrowserElementView {
  index: number
  role: string
  name: string
  value: string | null
  tag: string
}

export interface BrowserSnapshotView {
  tabId: string
  url: string
  title: string
  text: string
  elements: BrowserElementView[]
}

export interface BrowserToolDeps {
  open: (url: string, sessionId: string | null) => Promise<BrowserTabView>
  navigate: (tabId: string, url: string, sessionId: string | null) => Promise<BrowserTabView>
  listTabs: (sessionId: string | null) => Promise<BrowserTabView[]>
  snapshot: (tabId: string, sessionId: string | null) => Promise<BrowserSnapshotView>
  click: (tabId: string, index: number, sessionId: string | null) => Promise<{ ok: true }>
  type: (tabId: string, index: number, text: string, sessionId: string | null) => Promise<{ ok: true }>
  scroll: (tabId: string, deltaY: number, sessionId: string | null) => Promise<{ ok: true }>
  close: (tabId: string, sessionId: string | null) => Promise<{ closed: boolean }>
  requestTakeover: (tabId: string, sessionId: string | null, reason?: string) => Promise<{ released: boolean; completed: boolean }>
  submitSecret: (tabId: string, sessionId: string | null) => Promise<{ submitted: boolean }>
}

const OBJECT_SCHEMA = { type: 'object', additionalProperties: false } as const

const TAB_ID_SCHEMA = {
  type: 'string',
  description: 'Tab id from open / navigate / list_tabs.',
}

const URL_SCHEMA = {
  type: 'string',
  description: 'Absolute HTTP(S) URL, or a bare host like "example.com" (https is added automatically).',
}

const INDEX_SCHEMA = {
  type: 'integer',
  minimum: 0,
  description: 'Element index from the latest snapshot of this tab.',
}

export const BROWSER_MCP_TOOLS: LoopbackMcpToolDefinition[] = [
  {
    name: 'open',
    description:
      'Open an HTTP(S) URL in a new persistent embedded-browser tab. Returns the tab and its first snapshot. Tabs keep their page state and sign-ins between turns.',
    inputSchema: { ...OBJECT_SCHEMA, properties: { url: URL_SCHEMA }, required: ['url'] },
  },
  {
    name: 'navigate',
    description: 'Navigate the tab to an HTTP(S) URL and return a fresh snapshot.',
    inputSchema: { ...OBJECT_SCHEMA, properties: { tabId: TAB_ID_SCHEMA, url: URL_SCHEMA }, required: ['tabId', 'url'] },
  },
  {
    name: 'snapshot',
    description:
      'Read the page as numbered elements (index, role, name, value, tag) plus visible text. Use element index for every click and type. Take a fresh snapshot after any state-changing action.',
    inputSchema: { ...OBJECT_SCHEMA, properties: { tabId: TAB_ID_SCHEMA }, required: ['tabId'] },
  },
  {
    name: 'click',
    description: 'Click the element with the given snapshot index.',
    inputSchema: { ...OBJECT_SCHEMA, properties: { tabId: TAB_ID_SCHEMA, index: INDEX_SCHEMA }, required: ['tabId', 'index'] },
  },
  {
    name: 'type',
    description: 'Replace the value of the element (text input) with the text, by snapshot index.',
    inputSchema: {
      ...OBJECT_SCHEMA,
      properties: { tabId: TAB_ID_SCHEMA, index: INDEX_SCHEMA, text: { type: 'string', description: 'Text to enter. Never a password or code: use submit_secret.' } },
      required: ['tabId', 'index', 'text'],
    },
  },
  {
    name: 'scroll',
    description: 'Scroll the page by deltaY pixels (positive scrolls down).',
    inputSchema: {
      ...OBJECT_SCHEMA,
      properties: { tabId: TAB_ID_SCHEMA, deltaY: { type: 'number' } },
      required: ['tabId', 'deltaY'],
    },
  },
  {
    name: 'close',
    description: 'Close the tab once the task no longer needs it.',
    inputSchema: { ...OBJECT_SCHEMA, properties: { tabId: TAB_ID_SCHEMA }, required: ['tabId'] },
  },
  {
    name: 'list_tabs',
    description:
      'List the browser tabs of this session with id, url and title. After a sign-in click, check for a new tab, take a fresh snapshot there, and continue the sign-in.',
    inputSchema: { ...OBJECT_SCHEMA, properties: {}, required: [] },
  },
  {
    name: 'request_takeover',
    description:
      'Ask the user to take over the tab: unclear OAuth account selection, CAPTCHA, passkeys, or any step you cannot complete. The call waits until the user releases the tab, then returns whether they completed the step. While the user holds the tab, all browser tools on it are refused.',
    inputSchema: {
      ...OBJECT_SCHEMA,
      properties: {
        tabId: TAB_ID_SCHEMA,
        reason: { type: 'string', description: 'One short sentence on why you need the user.' },
      },
      required: ['tabId'],
    },
  },
  {
    name: 'submit_secret',
    description:
      'Request the secure-input card for this tab: the user types the password or one-time code in the browser panel and it is filled into the page directly. The secret never appears in your context, in tool arguments, or in logs. Call this for the page\'s password / OTP field instead of type. The result only says whether a secret was submitted.',
    inputSchema: { ...OBJECT_SCHEMA, properties: { tabId: TAB_ID_SCHEMA }, required: ['tabId'] },
  },
]

export const BROWSER_TOOL_NAMES = BROWSER_MCP_TOOLS.map(tool => tool.name)

function json(payload: unknown): LoopbackMcpToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] }
}

function fail(message: string): LoopbackMcpToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

function str(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  return typeof value === 'string' ? value : undefined
}

function int(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key]
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

/** 一次调用的入口：校验参数 → 分发。宿主抛错原样透传（归属/闸门原因已可读）。 */
export async function callBrowserTool(
  name: string,
  rawArgs: unknown,
  context: Pick<LoopbackMcpContext, 'sessionId'>,
  deps: BrowserToolDeps,
): Promise<LoopbackMcpToolResult> {
  const sessionId = context.sessionId
  const args: Record<string, unknown> =
    rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {}

  if (!BROWSER_TOOL_NAMES.includes(name)) {
    return fail(`Unknown browser tool "${name}". Available tools: ${BROWSER_TOOL_NAMES.join(', ')}.`)
  }

  try {
    switch (name) {
      case 'open': {
        const url = normalizeBrowserUrl(str(args, 'url') ?? '')
        if (!url) return fail(`Invalid browser URL: ${JSON.stringify(str(args, 'url') ?? '')}. Use an absolute http(s) URL or a bare host.`)
        const tab = await deps.open(url, sessionId)
        const snapshot = await deps.snapshot(tab.tabId, sessionId)
        return json({ ...tab, snapshot })
      }
      case 'navigate': {
        const tabId = str(args, 'tabId')
        if (!tabId) return fail('navigate needs a "tabId".')
        const url = normalizeBrowserUrl(str(args, 'url') ?? '')
        if (!url) return fail(`Invalid browser URL: ${JSON.stringify(str(args, 'url') ?? '')}.`)
        const tab = await deps.navigate(tabId, url, sessionId)
        const snapshot = await deps.snapshot(tab.tabId, sessionId)
        return json({ ...tab, snapshot })
      }
      case 'snapshot': {
        const tabId = str(args, 'tabId')
        if (!tabId) return fail('snapshot needs a "tabId".')
        return json(await deps.snapshot(tabId, sessionId))
      }
      case 'click': {
        const tabId = str(args, 'tabId')
        const index = int(args, 'index')
        if (!tabId || index === undefined) {
          return fail('click needs a "tabId" and an integer "index" (element index from the latest snapshot).')
        }
        return json(await deps.click(tabId, index, sessionId))
      }
      case 'type': {
        const tabId = str(args, 'tabId')
        const index = int(args, 'index')
        const text = str(args, 'text')
        if (!tabId || index === undefined || text === undefined) {
          return fail('type needs a "tabId", an integer "index" and the "text" to enter. Never a secret: use submit_secret.')
        }
        return json(await deps.type(tabId, index, text, sessionId))
      }
      case 'scroll': {
        const tabId = str(args, 'tabId')
        const deltaY = typeof args.deltaY === 'number' && Number.isFinite(args.deltaY) ? args.deltaY : undefined
        if (!tabId || deltaY === undefined) return fail('scroll needs a "tabId" and a numeric "deltaY".')
        return json(await deps.scroll(tabId, deltaY, sessionId))
      }
      case 'close': {
        const tabId = str(args, 'tabId')
        if (!tabId) return fail('close needs a "tabId".')
        return json(await deps.close(tabId, sessionId))
      }
      case 'list_tabs': {
        return json({ tabs: await deps.listTabs(sessionId) })
      }
      case 'request_takeover': {
        const tabId = str(args, 'tabId')
        if (!tabId) return fail('request_takeover needs a "tabId".')
        const reason = str(args, 'reason')
        return json(await deps.requestTakeover(tabId, sessionId, reason))
      }
      case 'submit_secret': {
        const tabId = str(args, 'tabId')
        if (!tabId) return fail('submit_secret needs a "tabId".')
        return json(await deps.submitSecret(tabId, sessionId))
      }
    }
    return fail(`Unknown browser tool "${name}".`)
  } catch (err) {
    // 宿主（归属/接管闸门）的错误已经可读，原样透传；意外异常包一层稳定前缀。
    const message = err instanceof Error ? err.message : String(err)
    return fail(message)
  }
}
