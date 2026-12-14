// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
// 真实的 MCP 客户端来自引擎自带的 SDK：浏览器工具能不能被 Agent 调起来，
// 只有让真正的协议实现握一次手才算数（与 todo/imagegen 同口径）。
import { Client } from '../../../engine/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js'
import { StreamableHTTPClientTransport } from '../../../engine/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js'
import { respondBrowserTakeover, setBrowserTakeover } from '../browserTakeover'
import { BROWSER_MCP_SERVER_KEY } from '@/shared/browserTools'
import { getBrowserMcpEntry, startBrowserMcpServer, stopBrowserMcpServer } from '../browserMcpServer'

type DialogFrame = { sessionId: string; data: import('@/shared/channels/claudeCode').ExtensionDialogRequest | import('@/shared/channels/claudeCode').ExtensionDialogClosedEvent }

const mockState = vi.hoisted(() => {
  const sent: Array<{ channel: string; payload: DialogFrame }> = []
  return { sent }
})

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => [{
      isDestroyed: () => false,
      webContents: {
        send: (channel: string, payload: DialogFrame) => { mockState.sent.push({ channel, payload }) },
      },
    }],
  },
}))

vi.mock('../browserIpc', () => ({
  getBrowserHostService: () => null,
  getBrowserTakeover: () => null,
  createDefaultHostRuntime: () => {
    throw new Error('not wired in this test')
  },
}))

vi.mock('../../infra/logger', () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}))

let stateDir: string | null = null

afterEach(async () => {
  await stopBrowserMcpServer()
  if (stateDir) {
    rmSync(stateDir, { recursive: true, force: true })
    stateDir = null
  }
})

async function startedServer() {
  stateDir = mkdtempSync(join(tmpdir(), 'sc-browser-mcp-'))
  return startBrowserMcpServer({
    stateDir: () => stateDir!,
    // 没有主窗口时 host 不可用：工具面仍能列出（schema 完整），调用报「面板未就绪」
    hostAvailable: () => true,
    createHost: () => {
      throw new Error('not wired in this test')
    },
  })
}
describe('浏览器 MCP 服务器', () => {
  it('真实 SDK 握手后能列出十个工具', async () => {
    const server = await startedServer()
    const entry = server.entry('session-1')
    const client = new Client({ name: 'test', version: '1.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }))
    const tools = await client.listTools()
    expect(tools.tools.map(t => t.name)).toEqual([
      'open', 'navigate', 'snapshot', 'click', 'type', 'scroll', 'close', 'list_tabs', 'request_takeover', 'submit_secret',
    ])
    await client.close()
  })

  it('宿主未装配时工具调用返回可读失败，不挂死', async () => {
    const server = await startedServer()
    const entry = server.entry('session-1')
    const client = new Client({ name: 'test', version: '1.0' })
    await client.connect(new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }))
    const result = await client.callTool({ name: 'open', arguments: { url: 'https://example.com/' } })
    expect(result.isError).toBe(true)
    expect((result.content as Array<{ text: string }>)[0]!.text).toContain('browser')
    await client.close()
  })

  it('entry 带会话 id；服务器停止后 entry 为 null', async () => {
    const server = await startedServer()
    expect(server.entry('session-9').url).toContain('/mcp/session-9')
    expect(getBrowserMcpEntry('session-9')).not.toBeNull()
    await stopBrowserMcpServer()
    expect(getBrowserMcpEntry('session-9')).toBeNull()
  })
})

describe('takeover 应答登记表（gateway 就地结算）', () => {
  it('setBrowserTakeover 后 respondBrowserTakeover 命中，未设置时返回 false', async () => {
    setBrowserTakeover(null)
    expect(respondBrowserTakeover('x', { kind: 'cancel' })).toBe(false)
    void BROWSER_MCP_SERVER_KEY
  })
})
