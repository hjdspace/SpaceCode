/**
 * Webhook loopback HTTP 入口（#169）。
 *
 * 形态照 `electron/automation/server.ts` 的单机子集：
 *  - 只监听 `127.0.0.1`；在读 body 之前先拒绝带 `Origin` 或非本机 `Host`
 *    的请求（DNS rebinding 与浏览器跨站防护）；
 *  - 路由只有 `POST /v1/webhooks/:routeId`；
 *  - 请求体 512 KiB、只接受 JSON，超限 413 / 类型不符 415；
 *  - 状态码语义：202 首次接收、200 重复投递、401 签名/时间戳不符、
 *    404 未知或已撤销路由、503 workflow 暂停（可重试）。
 *
 * 业务面由 `handleEvent` 注入：本文件只做协议、鉴权与状态码映射，
 * 不碰数据库、不碰引擎。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import type { WebhookEventInput, WebhookEventOutcome } from './webhookEvents'

/** 请求体上限：512 KiB（#169 验收项）。 */
export const WEBHOOK_BODY_MAX_BYTES = 512 * 1024

const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

export interface WebhookServerOptions {
  handleEvent(input: WebhookEventInput): WebhookEventOutcome
  host?: string
  port?: number
  bodyMaxBytes?: number
}

export interface WebhookServer {
  readonly port: number
  readonly url: string
  start(): Promise<{ url: string; port: number }>
  stop(): Promise<void>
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

function errorBody(code: string, message: string): { error: { code: string; message: string } } {
  return { error: { code, message } }
}

/** Host 可能是 `127.0.0.1:43111`、`localhost:43111`、`[::1]:43111`。 */
function hostnameOf(host: string): string {
  const match = /^(\[[^\]]+\]|[^:]+)(?::\d+)?$/.exec(host.trim())
  return match ? match[1].toLowerCase() : ''
}

class BodyTooLarge extends Error {}

function readBody(req: IncomingMessage, limit: number): Promise<string> {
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
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')))
    req.on('error', reject)
  })
}

function outcomeResponse(outcome: WebhookEventOutcome): { status: number; body: unknown } {
  switch (outcome.status) {
    case 'accepted':
      return { status: 202, body: { runId: outcome.runId } }
    case 'duplicate':
      return { status: 200, body: { duplicate: true, runId: outcome.runId } }
    case 'unauthorized':
      return { status: 401, body: errorBody('unauthorized', 'invalid signature or timestamp') }
    case 'not_found':
      return { status: 404, body: errorBody('not_found', 'webhook route not found') }
    case 'unavailable':
      return { status: 503, body: errorBody('unavailable', 'workflow is not available') }
    default:
      return { status: 503, body: errorBody('unavailable', 'webhook unavailable') }
  }
}

export function createWebhookServer(options: WebhookServerOptions): WebhookServer {
  const host = options.host ?? '127.0.0.1'
  const bodyMaxBytes = options.bodyMaxBytes ?? WEBHOOK_BODY_MAX_BYTES
  let server: Server | null = null
  let port = 0

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // ── 前置拒绝：Origin / Host 在读 body 之前 ──
    if (typeof req.headers.origin === 'string' && req.headers.origin.length > 0) {
      writeJson(res, 403, errorBody('forbidden', 'origin header is not allowed'))
      return
    }
    if (!ALLOWED_HOSTS.has(hostnameOf(req.headers.host ?? ''))) {
      writeJson(res, 403, errorBody('forbidden', 'host is not loopback'))
      return
    }

    const url = new URL(req.url ?? '/', `http://${host}:${port}`)
    const segments = url.pathname.split('/').filter((segment) => segment.length > 0)
    if (
      (req.method ?? 'GET') !== 'POST'
      || segments.length !== 3
      || segments[0] !== 'v1'
      || segments[1] !== 'webhooks'
    ) {
      writeJson(res, 404, errorBody('not_found', 'unknown route'))
      return
    }

    let routeId: string
    try {
      routeId = decodeURIComponent(segments[2])
    } catch {
      writeJson(res, 400, errorBody('invalid_request', 'invalid route id'))
      return
    }

    const deliveryId = req.headers['webhook-id']
    const timestamp = req.headers['webhook-timestamp']
    const signature = req.headers['webhook-signature']
    if (
      typeof deliveryId !== 'string'
      || deliveryId.length === 0
      || typeof timestamp !== 'string'
      || timestamp.length === 0
      || typeof signature !== 'string'
      || signature.length === 0
    ) {
      writeJson(res, 401, errorBody('unauthorized', 'missing webhook headers'))
      return
    }

    const contentType = String(req.headers['content-type'] ?? '')
    if (!contentType.toLowerCase().includes('application/json')) {
      writeJson(res, 415, errorBody('unsupported_media_type', 'content-type must be application/json'))
      return
    }

    let bodyText: string
    try {
      bodyText = await readBody(req, bodyMaxBytes)
    } catch (err) {
      if (err instanceof BodyTooLarge) {
        writeJson(res, 413, errorBody('payload_too_large', 'request body too large'))
        return
      }
      throw err
    }

    try {
      JSON.parse(bodyText)
    } catch {
      writeJson(res, 400, errorBody('invalid_request', 'body must be valid JSON'))
      return
    }

    const outcome = options.handleEvent({
      routeId,
      deliveryId,
      timestamp,
      signatureHeader: signature,
      bodyText,
    })
    const mapped = outcomeResponse(outcome)
    writeJson(res, mapped.status, mapped.body)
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
          void handle(req, res).catch(() => {
            if (!res.headersSent) {
              writeJson(res, 503, errorBody('unavailable', 'webhook unavailable'))
            } else {
              res.end()
            }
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
