/**
 * 本地脚本 loopback HTTP 服务器（#168）。
 *
 * 形态照 OpenBot `src/main/automation-server.ts` 的单机子集：
 *  - 只监听 `127.0.0.1`，端口交给系统分配（0）；
 *  - **在读 token 之前**先拒绝带 `Origin` 或非本机 `Host` 的请求
 *    （DNS rebinding 防护）；
 *  - token 只从 `Authorization: Bearer` 读取，常数时间比较；
 *  - 请求体 32 KiB、只接受 JSON，超限 413 / 类型不符 415；
 *  - 写路由（发消息 / 跑 routine）先过按队友配额，超限 429；读请求与
 *    审批应答不计数（与 OpenBot 的 automationRunsPerHour 一致）。
 *
 * 业务面由 `handlers` 注入：本文件只做协议、鉴权与错误码映射，
 * 不碰数据库、不碰引擎。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { timingSafeEqual } from 'crypto'
import {
  AUTOMATION_BODY_MAX_BYTES,
  type AutomationAgentPublic,
  type AutomationDeliverySummary,
  type AutomationPendingSummary,
} from '@/shared/automation'
import { AutomationError, toAutomationErrorBody } from './errors'

const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

export interface AutomationMessageResponse {
  delivery: AutomationDeliverySummary
  pending: AutomationPendingSummary[]
}

export interface AutomationServerHandlers {
  listAgents(): AutomationAgentPublic[]
  sendMessage(input: {
    agentId: string
    body: Record<string, unknown>
  }): Promise<AutomationMessageResponse> | AutomationMessageResponse
  getDelivery(input: { agentId: string; deliveryId: string }): AutomationDeliverySummary
  runRoutine(input: {
    agentId: string
    routineId: string
    body: Record<string, unknown>
  }): AutomationMessageResponse
  listPending(agentId: string): AutomationPendingSummary[]
  answerPrompt(input: {
    agentId: string
    requestId: string
    body: Record<string, unknown>
  }): Promise<void> | void
  respondApproval(input: {
    agentId: string
    requestId: string
    body: Record<string, unknown>
  }): Promise<void> | void
  updateSettings(input: { agentId: string; body: Record<string, unknown> }): Promise<void> | void
}

export interface AutomationServerOptions {
  token: string
  handlers: AutomationServerHandlers
  /** 只对写路由调用的配额闸门；缺省不限流。 */
  quota?: { consume(agentId: string): boolean }
  host?: string
  port?: number
  bodyMaxBytes?: number
}

export interface AutomationServer {
  readonly port: number
  readonly url: string
  start(): Promise<{ url: string; port: number }>
  stop(): Promise<void>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function tokenMatches(expected: string, provided: string): boolean {
  const a = Buffer.from(expected)
  const b = Buffer.from(provided)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** Host 可能是 `127.0.0.1:43111`、`localhost:43111`、`[::1]:43111`。 */
function hostnameOf(host: string): string {
  const match = /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(host.trim())
  return match ? match[1].toLowerCase() : ''
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

class BodyTooLarge extends Error {}

function readJsonBody(req: IncomingMessage, limit: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) {
        // 只暂停不 destroy：销毁 socket 会让 413 发不出去。
        req.pause()
        reject(new BodyTooLarge())
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8')
      if (raw.trim().length === 0) {
        resolve({})
        return
      }
      try {
        resolve(JSON.parse(raw))
      } catch {
        reject(new AutomationError('invalid_request', 'body must be valid JSON'))
      }
    })
    req.on('error', reject)
  })
}

export function createAutomationServer(options: AutomationServerOptions): AutomationServer {
  const host = options.host ?? '127.0.0.1'
  const bodyMaxBytes = options.bodyMaxBytes ?? AUTOMATION_BODY_MAX_BYTES
  let server: Server | null = null
  let port = 0

  function decode(segment: string | undefined): string {
    if (!segment) throw new AutomationError('not_found', 'unknown route')
    try {
      return decodeURIComponent(segment)
    } catch {
      throw new AutomationError('invalid_request', 'invalid path segment')
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // ── 前置拒绝：Origin / Host 在读 token 之前 ──
    if (typeof req.headers.origin === 'string' && req.headers.origin.length > 0) {
      writeJson(res, 403, { error: { code: 'forbidden', message: 'origin header is not allowed' } })
      return
    }
    const hostHeader = req.headers.host ?? ''
    if (!ALLOWED_HOSTS.has(hostnameOf(hostHeader))) {
      writeJson(res, 403, { error: { code: 'forbidden', message: 'host is not loopback' } })
      return
    }

    const authorization = req.headers.authorization ?? ''
    const match = /^Bearer (.+)$/.exec(authorization)
    if (!match || !tokenMatches(options.token, match[1])) {
      writeJson(res, 401, { error: { code: 'unauthorized', message: 'invalid token' } })
      return
    }

    const url = new URL(req.url ?? '/', `http://${host}:${port}`)
    const segments = url.pathname.split('/').filter((segment) => segment.length > 0)
    const method = req.method ?? 'GET'

    // GET /v1/agents
    if (method === 'GET' && segments.length === 2 && segments[0] === 'v1' && segments[1] === 'agents') {
      writeJson(res, 200, { agents: options.handlers.listAgents() })
      return
    }

    if (segments.length < 3 || segments[0] !== 'v1' || segments[1] !== 'agents') {
      throw new AutomationError('not_found', 'unknown route')
    }
    const agentId = decode(segments[2])
    const action = segments[3]

    if (method === 'GET' && action === 'pending' && segments.length === 4) {
      writeJson(res, 200, { pending: options.handlers.listPending(agentId) })
      return
    }

    if (method === 'GET' && action === 'deliveries' && segments.length === 5) {
      const delivery = options.handlers.getDelivery({ agentId, deliveryId: decode(segments[4]) })
      writeJson(res, 200, { delivery })
      return
    }

    if (method !== 'POST') throw new AutomationError('not_found', 'unknown route')

    // 此后都是写请求：先卡 Content-Type，读体校验后再卡配额。
    const contentType = String(req.headers['content-type'] ?? '')
    if (!contentType.toLowerCase().includes('application/json')) {
      writeJson(res, 415, {
        error: { code: 'unsupported_media_type', message: 'content-type must be application/json' },
      })
      return
    }

    const isQuotaRoute =
      (action === 'messages' && segments.length === 4)
      || (action === 'routines' && segments.length === 6 && segments[5] === 'run')

    let parsed: unknown
    try {
      parsed = await readJsonBody(req, bodyMaxBytes)
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        writeJson(res, 413, { error: { code: 'payload_too_large', message: 'request body too large' } })
        return
      }
      throw err
    }
    if (!isRecord(parsed)) throw new AutomationError('invalid_request', 'body must be a JSON object')

    // 配额在体校验之后扣：坏 JSON / 超大体重放不吃额度。
    if (isQuotaRoute && options.quota && !options.quota.consume(agentId)) {
      writeJson(res, 429, { error: { code: 'quota_exceeded', message: 'hourly quota exceeded' } })
      return
    }

    if (action === 'messages' && segments.length === 4) {
      const response = await options.handlers.sendMessage({ agentId, body: parsed })
      const wait = parsed.wait === true
      writeJson(res, wait ? 200 : 202, response)
      return
    }

    if (action === 'routines' && segments.length === 6 && segments[5] === 'run') {
      const response = await options.handlers.runRoutine({
        agentId,
        routineId: decode(segments[4]),
        body: parsed,
      })
      writeJson(res, 202, response)
      return
    }

    if (action === 'prompts' && segments.length === 6 && segments[5] === 'answer') {
      await options.handlers.answerPrompt({
        agentId,
        requestId: decode(segments[4]),
        body: parsed,
      })
      writeJson(res, 200, { ok: true })
      return
    }

    if (action === 'approvals' && segments.length === 6 && segments[5] === 'respond') {
      await options.handlers.respondApproval({
        agentId,
        requestId: decode(segments[4]),
        body: parsed,
      })
      writeJson(res, 200, { ok: true })
      return
    }

    if (action === 'settings' && segments.length === 4) {
      await options.handlers.updateSettings({ agentId, body: parsed })
      writeJson(res, 200, { ok: true })
      return
    }

    throw new AutomationError('not_found', 'unknown route')
  }

  return {
    get port() {
      return port
    },
    get url() {
      return `http://${host}:${port}`
    },
    start() {
      if (server) return Promise.resolve({ url: `http://${host}:${port}`, port })
      return new Promise((resolve, reject) => {
        const created = createServer((req, res) => {
          void handle(req, res).catch((err: unknown) => {
            const mapped = toAutomationErrorBody(err)
            if (!res.headersSent) writeJson(res, mapped.status, mapped.body)
            else res.end()
          })
        })
        created.on('error', reject)
        created.listen(options.port ?? 0, host, () => {
          server = created
          const address = created.address()
          port = typeof address === 'object' && address !== null ? address.port : 0
          resolve({ url: `http://${host}:${port}`, port })
        })
      })
    },
    stop() {
      const current = server
      server = null
      if (!current) return Promise.resolve()
      return new Promise((resolve) => {
        current.close(() => resolve())
        current.closeAllConnections?.()
      })
    },
  }
}
