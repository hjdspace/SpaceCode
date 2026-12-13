// @vitest-environment node
/**
 * 本地脚本 loopback HTTP 服务器（#168）。
 *
 * 钉住入口安全与状态码边界：
 *  - 带 Origin 的请求在读 token 之前就被 403（DNS rebinding 防护）；
 *  - 非本机 Host 403；错误 token 401；未知路由 404；
 *  - 非 JSON 415；超大请求体 413；坏 JSON 400；
 *  - 写路由超配额 429，读路由不计数；
 *  - 业务错误按稳定 code 映射状态码（owner_only → 403）。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { request as httpRequest } from 'http'

import {
  createAutomationServer,
  type AutomationServer,
  type AutomationServerHandlers,
} from '../server'
import { AutomationError } from '../errors'

const TOKEN = 'test-token'
const servers: AutomationServer[] = []

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!
    await server.stop()
  }
})

function makeHandlers(overrides: Partial<AutomationServerHandlers> = {}): AutomationServerHandlers {
  return {
    listAgents: () => [
      { id: 'agent-a', name: 'A', title: '', provider: 'anthropic', model: 'claude', status: 'idle' },
    ],
    sendMessage: vi.fn(({ agentId, body }) => ({
      delivery: {
        id: 'd-1',
        teammateId: agentId,
        kind: 'message' as const,
        status: 'running' as const,
        clientMessageId: String(body.clientMessageId ?? ''),
        answer: null,
        error: null,
        runId: null,
        createdAt: 'now',
        updatedAt: 'now',
      },
      pending: [],
    })),
    getDelivery: vi.fn(({ agentId, deliveryId }) => {
      if (deliveryId !== 'd-1') throw new AutomationError('not_found', 'delivery not found')
      return {
        id: deliveryId,
        teammateId: agentId,
        kind: 'message' as const,
        status: 'completed' as const,
        clientMessageId: 'm-1',
        answer: 'hi',
        error: null,
        runId: null,
        createdAt: 'now',
        updatedAt: 'now',
      }
    }),
    runRoutine: vi.fn(({ agentId }) => ({
      delivery: {
        id: 'r-1',
        teammateId: agentId,
        kind: 'routine' as const,
        status: 'running' as const,
        clientMessageId: null,
        answer: null,
        error: null,
        runId: 'run-1',
        createdAt: 'now',
        updatedAt: 'now',
      },
      pending: [],
    })),
    listPending: vi.fn(() => []),
    answerPrompt: vi.fn(async () => {}),
    respondApproval: vi.fn(async () => {}),
    updateSettings: vi.fn(() => {}),
    ...overrides,
  }
}

interface HttpResult {
  status: number
  body: Record<string, unknown>
}

function request(
  port: number,
  options: {
    method: string
    path: string
    headers?: Record<string, string>
    body?: string
  },
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8')
          let body: Record<string, unknown> = {}
          try {
            body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {}
          } catch {
            body = { raw }
          }
          resolve({ status: res.statusCode ?? 0, body })
        })
      },
    )
    req.on('error', reject)
    if (options.body !== undefined) req.write(options.body)
    req.end()
  })
}

async function start(
  options: {
    handlers?: AutomationServerHandlers
    quota?: { consume: (agentId: string) => boolean }
  } = {},
): Promise<{ server: AutomationServer; handlers: AutomationServerHandlers; port: number }> {
  const handlers = options.handlers ?? makeHandlers()
  const server = createAutomationServer({
    token: TOKEN,
    handlers,
    ...(options.quota ? { quota: options.quota } : {}),
  })
  await server.start()
  servers.push(server)
  return { server, handlers, port: server.port }
}

const AUTH = { Authorization: `Bearer ${TOKEN}` }
const JSON_HEADERS = { ...AUTH, 'Content-Type': 'application/json' }

describe('automation http server', () => {
  it('带 Origin 的请求在读 token 之前被 403（错误 token 也返回 403，不是 401）', async () => {
    const { port } = await start()
    const result = await request(port, {
      method: 'GET',
      path: '/v1/agents',
      headers: { Origin: 'https://evil.example', Authorization: 'Bearer wrong' },
    })
    expect(result.status).toBe(403)
    expect((result.body.error as { code: string }).code).toBe('forbidden')
  })

  it('非本机 Host 被 403', async () => {
    const { port } = await start()
    const result = await request(port, {
      method: 'GET',
      path: '/v1/agents',
      headers: { ...AUTH, Host: 'evil.example:80' },
    })
    expect(result.status).toBe(403)
  })

  it('缺少 / 错误 token 返回 401；正确 token 返回白名单字段', async () => {
    const { port } = await start()
    const missing = await request(port, { method: 'GET', path: '/v1/agents' })
    expect(missing.status).toBe(401)

    const wrong = await request(port, {
      method: 'GET',
      path: '/v1/agents',
      headers: { Authorization: 'Bearer nope' },
    })
    expect(wrong.status).toBe(401)

    const ok = await request(port, { method: 'GET', path: '/v1/agents', headers: AUTH })
    expect(ok.status).toBe(200)
    const agents = (ok.body as { agents?: unknown }).agents as Array<Record<string, unknown>>
    expect(agents).toEqual([
      { id: 'agent-a', name: 'A', title: '', provider: 'anthropic', model: 'claude', status: 'idle' },
    ])
  })

  it('未知路由 404；非 JSON 415；坏 JSON 400；超大请求体 413', async () => {
    const { port } = await start()
    expect((await request(port, { method: 'GET', path: '/v1/nope', headers: AUTH })).status).toBe(404)

    expect((await request(port, {
      method: 'POST',
      path: '/v1/agents/agent-a/messages',
      headers: { ...AUTH, 'Content-Type': 'text/plain' },
      body: 'hello',
    })).status).toBe(415)

    expect((await request(port, {
      method: 'POST',
      path: '/v1/agents/agent-a/messages',
      headers: JSON_HEADERS,
      body: '{not json',
    })).status).toBe(400)

    const huge = JSON.stringify({ clientMessageId: 'm-1', content: 'x'.repeat(40 * 1024) })
    expect((await request(port, {
      method: 'POST',
      path: '/v1/agents/agent-a/messages',
      headers: JSON_HEADERS,
      body: huge,
    })).status).toBe(413)
  })

  it('写路由超配额 429，读路由不消费配额', async () => {
    const consume = vi.fn(() => false)
    const { port, handlers } = await start({ quota: { consume } })

    const blocked = await request(port, {
      method: 'POST',
      path: '/v1/agents/agent-a/messages',
      headers: JSON_HEADERS,
      body: JSON.stringify({ clientMessageId: 'm-1', content: 'hi' }),
    })
    expect(blocked.status).toBe(429)
    expect(handlers.sendMessage).not.toHaveBeenCalled()

    const read = await request(port, {
      method: 'GET',
      path: '/v1/agents/agent-a/pending',
      headers: AUTH,
    })
    expect(read.status).toBe(200)
    // 读路由一次都没有消费
    expect(consume).toHaveBeenCalledTimes(1)
  })

  it('正常消息 / 投递查询 / 审批应答按路由分发；业务错误映射状态码', async () => {
    const handlers = makeHandlers({
      respondApproval: vi.fn(async () => {
        throw new AutomationError('owner_only', 'owner only')
      }),
    })
    const { port } = await start({ handlers })

    const sent = await request(port, {
      method: 'POST',
      path: '/v1/agents/agent-a/messages',
      headers: JSON_HEADERS,
      body: JSON.stringify({ clientMessageId: 'm-1', content: 'hi', wait: false }),
    })
    expect(sent.status).toBe(202)
    expect(handlers.sendMessage).toHaveBeenCalledWith({
      agentId: 'agent-a',
      body: expect.objectContaining({ clientMessageId: 'm-1', content: 'hi' }),
    })

    const delivery = await request(port, {
      method: 'GET',
      path: '/v1/agents/agent-a/deliveries/d-1',
      headers: AUTH,
    })
    expect(delivery.status).toBe(200)
    expect((delivery.body.delivery as { answer: string }).answer).toBe('hi')

    const missing = await request(port, {
      method: 'GET',
      path: '/v1/agents/agent-a/deliveries/nope',
      headers: AUTH,
    })
    expect(missing.status).toBe(404)

    const ownerOnly = await request(port, {
      method: 'POST',
      path: '/v1/agents/agent-a/approvals/req-1/respond',
      headers: JSON_HEADERS,
      body: JSON.stringify({ decision: 'allow' }),
    })
    expect(ownerOnly.status).toBe(403)
    expect((ownerOnly.body.error as { code: string }).code).toBe('owner_only')
  })

  it('stop 之后端口不再接受请求', async () => {
    const { server, port } = await start()
    await server.stop()
    servers.splice(servers.indexOf(server), 1)
    await expect(request(port, { method: 'GET', path: '/v1/agents', headers: AUTH })).rejects.toBeTruthy()
  })
})
