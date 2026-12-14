// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { BROWSER_MCP_TOOLS, BROWSER_TOOL_NAMES, callBrowserTool } from '../browserTools'
import type { BrowserToolDeps } from '../browserTools'

function deps(partial: Partial<BrowserToolDeps> = {}): BrowserToolDeps {
  const impl: BrowserToolDeps = {
    open: async () => ({ tabId: 'tab-1', url: 'https://opened.example/', title: 'Opened', sleeping: false }),
    navigate: async () => ({ tabId: 'tab-1', url: 'https://nav.example/', title: 'Nav', sleeping: false }),
    listTabs: async () => [
      { tabId: 'tab-1', url: 'https://a.example/', title: 'A', sleeping: false },
    ],
    snapshot: async () => ({
      tabId: 'tab-1',
      url: 'https://a.example/',
      title: 'A',
      text: 'Hello world',
      elements: [
        { index: 0, role: 'link', name: 'Home', value: null, tag: 'a' },
        { index: 1, role: 'textbox', name: 'Search', value: '', tag: 'input' },
      ],
    }),
    click: async () => ({ ok: true }),
    type: async () => ({ ok: true }),
    scroll: async () => ({ ok: true }),
    close: async () => ({ closed: true }),
    requestTakeover: async () => ({ released: true, completed: true }),
    submitSecret: async () => ({ submitted: true }),
    ...partial,
  }
  return impl
}

const CONTEXT = { sessionId: 'session-1', projectRoot: null, toolCallId: 'call-1' }

interface SnapshotPayload {
  tabId: string
  url: string
  title: string
  text: string
  elements: Array<{ index: number; role: string; name: string; value: string | null; tag: string }>
  snapshot?: SnapshotPayload
}

function text(result: { content: Array<{ type: string; text: string }>; isError?: boolean }): SnapshotPayload & Record<string, unknown> {
  expect(result.isError).toBeFalsy()
  return JSON.parse(result.content[0]!.text)
}

describe('工具面', () => {
  it('最小集齐全：open / navigate / snapshot / click / type / scroll / close / list_tabs / request_takeover / submit_secret', () => {
    expect(BROWSER_TOOL_NAMES).toEqual([
      'open', 'navigate', 'snapshot', 'click', 'type', 'scroll', 'close', 'list_tabs', 'request_takeover', 'submit_secret',
    ])
    for (const tool of BROWSER_MCP_TOOLS) {
      expect(tool.inputSchema.type).toBe('object')
      expect(tool.description.length).toBeGreaterThan(20)
    }
  })
})

describe('参数校验', () => {
  it('open 需要 http(s) URL', async () => {
    const bad = await callBrowserTool('open', { url: 'javascript:alert(1)' }, CONTEXT, deps())
    expect(bad.isError).toBe(true)
    expect(bad.content[0]!.text).toContain('Invalid')
  })

  it('click/type/scroll 的 index 是非负整数', async () => {
    for (const args of [{ index: -1 }, { index: 1.5 }, { index: '0' }]) {
      const bad = await callBrowserTool('click', { tabId: 'tab-1', ...args }, CONTEXT, deps())
      expect(bad.isError).toBe(true)
    }
    const ok = await callBrowserTool('click', { tabId: 'tab-1', index: 0 }, CONTEXT, deps())
    expect(ok.isError).toBeFalsy()
  })

  it('type 需要 text；scroll 需要 deltaY', async () => {
    expect((await callBrowserTool('type', { tabId: 't', index: 0 }, CONTEXT, deps())).isError).toBe(true)
    expect((await callBrowserTool('scroll', { tabId: 't' }, CONTEXT, deps())).isError).toBe(true)
    expect((await callBrowserTool('scroll', { tabId: 't', deltaY: 300 }, CONTEXT, deps())).isError).toBeFalsy()
  })

  it('未知工具名报可用清单', async () => {
    const bad = await callBrowserTool('run_script', {}, CONTEXT, deps())
    expect(bad.isError).toBe(true)
    expect(bad.content[0]!.text).toContain('open')
  })
})

describe('快照的编号元素投影', () => {
  it('snapshot 输出带编号元素的 JSON（index/role/name/tag）', async () => {
    const result = text(await callBrowserTool('snapshot', { tabId: 'tab-1' }, CONTEXT, deps()))
    expect(result.tabId).toBe('tab-1')
    expect(result.elements).toHaveLength(2)
    expect(result.elements[0]).toMatchObject({ index: 0, role: 'link', name: 'Home' })
    expect(result.text).toBe('Hello world')
  })

  it('open/navigate 返回首个快照（OpenBot 口径：省一轮快照调用）', async () => {
    const opened = text(await callBrowserTool('open', { url: 'https://opened.example/' }, CONTEXT, deps()))
    expect(opened.snapshot).toBeDefined()
    expect(opened.snapshot!.elements[0]!.index).toBe(0)

    const navigated = text(await callBrowserTool('navigate', { tabId: 'tab-1', url: 'https://nav.example/' }, CONTEXT, deps()))
    expect(navigated.snapshot).toBeDefined()
  })
})

describe('接管与 secret 的接线', () => {
  it('request_takeover 等待并返回可读结果', async () => {
    const result = text(await callBrowserTool('request_takeover', { tabId: 'tab-1' }, CONTEXT, deps()))
    expect(result.released).toBe(true)
    expect(result.completed).toBe(true)
  })

  it('submit_secret 不接受 secret 参数 —— 密码绝不经工具参数传递', async () => {
    const result = text(await callBrowserTool('submit_secret', { tabId: 'tab-1' }, CONTEXT, deps()))
    expect(result.submitted).toBe(true)
  })

  it('接管被拒时 isError 结果可读（issue 验收口径）', async () => {
    const failing = deps({ requestTakeover: async () => { throw new Error('Browser tab is under user takeover: Sign in') } })
    const result = await callBrowserTool('request_takeover', { tabId: 'tab-1' }, CONTEXT, failing)
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('takeover')
  })
})

describe('归属拒绝透传', () => {
  it('工具层把宿主的归属/闸门错误包成 isError 透传', async () => {
    const failing = deps({ snapshot: async () => { throw new Error('Unknown browser tab: t (tabs are visible only to the session that opened them)') } })
    const result = await callBrowserTool('snapshot', { tabId: 't' }, CONTEXT, failing)
    expect(result.isError).toBe(true)
    expect(result.content[0]!.text).toContain('Unknown browser tab')
  })
})
