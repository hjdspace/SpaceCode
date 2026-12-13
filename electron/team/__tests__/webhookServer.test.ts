// @vitest-environment node
/**
 * Webhook loopback HTTP 入口测试（#169）。
 *
 * 接缝：真实 HTTP 请求 + 真实事件服务 + 真实 SQLite。验证状态码语义：
 * 202 首次接收 / 200 重复 / 401 坏签名 / 404 未知或撤销 / 413 超大 /
 * 503 暂停 / 403 非本机来源 / 415 非 JSON。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService } from '../service'
import { createWorkflowWebhookRow, revokeWorkflowWebhookRow } from '../webhookStore'
import { createWebhookEventService } from '../webhookEvents'
import { createWebhookServer, WEBHOOK_BODY_MAX_BYTES, type WebhookServer } from '../webhookServer'
import { signWebhookStandard } from '../webhookSignature'

const NOW = Date.parse('2026-12-13T10:00:00.000Z')
const TS = String(Math.floor(NOW / 1000))
const SECRET = 'whsec_' + Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url')

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []
const servers: WebhookServer[] = []

async function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-webhook-server-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  let runCounter = 0
  const service = createTeamService({
    db,
    now: () => new Date(NOW),
    newWorkflowId: () => 'wf-1',
    newWorkflowRunId: () => `run-${++runCounter}`,
    stepRunner: async () => ({ status: 'completed', outputSummary: 'ok' }),
  })
  service.execute({
    type: 'team.workflow.create',
    name: 'Webhook WF',
    steps: [{ kind: 'teammate', teammateId: 'tm-1', instruction: 'base instruction' }],
  })
  createWorkflowWebhookRow(db.connection, {
    id: 'route-1',
    workflowId: 'wf-1',
    teamId: 'team-default',
    secretCiphertext: `sealed:${SECRET}`,
    at: new Date(NOW).toISOString(),
  })

  const events = createWebhookEventService({
    db: db.connection,
    service,
    eventsDir: join(dir, 'webhook-events'),
    unseal: (blob) => (blob.startsWith('sealed:') ? blob.slice('sealed:'.length) : ''),
    now: () => new Date(NOW),
    newRunId: () => `run-${++runCounter}`,
  })
  const server = createWebhookServer({ handleEvent: (input) => events.handleEvent(input), port: 0 })
  servers.push(server)
  const { url } = await server.start()

  return { db, service, server, url }
}

function headers(bodyText: string, deliveryId = 'delivery-1'): Record<string, string> {
  return {
    'content-type': 'application/json',
    'webhook-id': deliveryId,
    'webhook-timestamp': TS,
    'webhook-signature': `v1,${signWebhookStandard(SECRET, deliveryId, TS, bodyText)}`,
  }
}

const BODY = JSON.stringify({ action: 'opened', number: 42 })

afterEach(async () => {
  while (servers.length > 0) await servers.pop()!.stop()
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('webhook HTTP server', () => {
  it('returns 202 and starts a run for a valid delivery', async () => {
    const { url, service } = await makeFixture()

    const response = await fetch(`${url}/v1/webhooks/route-1`, {
      method: 'POST',
      headers: headers(BODY),
      body: BODY,
    })

    expect(response.status).toBe(202)
    const payload = await response.json() as { runId: string }
    expect(payload.runId).toBe('run-1')

    const runs = service.execute({ type: 'team.workflow.run.list' }) as Array<{ id: string }>
    expect(runs.map((run) => run.id)).toEqual(['run-1'])
  })

  it('returns 200 and does not run twice for a replayed delivery', async () => {
    const { url, service } = await makeFixture()
    const send = () => fetch(`${url}/v1/webhooks/route-1`, {
      method: 'POST',
      headers: headers(BODY),
      body: BODY,
    })

    expect((await send()).status).toBe(202)
    const replay = await send()
    expect(replay.status).toBe(200)
    expect(await replay.json()).toMatchObject({ duplicate: true, runId: 'run-1' })
    const runs = service.execute({ type: 'team.workflow.run.list' }) as unknown[]
    expect(runs).toHaveLength(1)
  })

  it('returns 401 for a bad signature and writes no receipt', async () => {
    const { url, service } = await makeFixture()
    const wrong = { ...headers(BODY), 'webhook-signature': 'v1,bogus' }

    const response = await fetch(`${url}/v1/webhooks/route-1`, {
      method: 'POST',
      headers: wrong,
      body: BODY,
    })
    expect(response.status).toBe(401)

    const retry = await fetch(`${url}/v1/webhooks/route-1`, {
      method: 'POST',
      headers: headers(BODY),
      body: BODY,
    })
    expect(retry.status).toBe(202)

    const runs = service.execute({ type: 'team.workflow.run.list' }) as unknown[]
    expect(runs).toHaveLength(1)
  })

  it('returns 404 for an unknown or revoked route', async () => {
    const { url, db } = await makeFixture()
    const unknown = await fetch(`${url}/v1/webhooks/route-missing`, {
      method: 'POST',
      headers: headers(BODY),
      body: BODY,
    })
    expect(unknown.status).toBe(404)

    revokeWorkflowWebhookRow(db.connection, {
      routeId: 'route-1',
      reason: 'deleted',
      at: new Date(NOW).toISOString(),
    })
    const revoked = await fetch(`${url}/v1/webhooks/route-1`, {
      method: 'POST',
      headers: headers(BODY),
      body: BODY,
    })
    expect(revoked.status).toBe(404)
  })

  it('returns 413 when the body exceeds 512 KiB', async () => {
    const { url } = await makeFixture()
    const oversized = 'x'.repeat(WEBHOOK_BODY_MAX_BYTES + 1)

    const response = await fetch(`${url}/v1/webhooks/route-1`, {
      method: 'POST',
      headers: headers('{}'),
      body: oversized,
    })
    expect(response.status).toBe(413)
  })

  it('returns 503 when the workflow is paused', async () => {
    const { url, service } = await makeFixture()
    service.execute({ type: 'team.workflow.setState', workflowId: 'wf-1', state: 'paused' })

    const response = await fetch(`${url}/v1/webhooks/route-1`, {
      method: 'POST',
      headers: headers(BODY),
      body: BODY,
    })
    expect(response.status).toBe(503)
  })

  it('rejects browser origins and non-JSON content types', async () => {
    const { url } = await makeFixture()
    const withOrigin = await fetch(`${url}/v1/webhooks/route-1`, {
      method: 'POST',
      headers: { ...headers(BODY), origin: 'https://evil.example' },
      body: BODY,
    })
    expect(withOrigin.status).toBe(403)

    const textPlain = await fetch(`${url}/v1/webhooks/route-1`, {
      method: 'POST',
      headers: { ...headers(BODY), 'content-type': 'text/plain' },
      body: BODY,
    })
    expect(textPlain.status).toBe(415)
  })

  it('requires webhook id, timestamp and signature headers', async () => {
    const { url } = await makeFixture()
    const response = await fetch(`${url}/v1/webhooks/route-1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: BODY,
    })
    expect(response.status).toBe(401)
  })

  it('returns 404 for unknown paths and non-POST methods', async () => {
    const { url } = await makeFixture()
    const wrongPath = await fetch(`${url}/v1/other`, {
      method: 'POST',
      headers: headers(BODY),
      body: BODY,
    })
    expect(wrongPath.status).toBe(404)

    const wrongMethod = await fetch(`${url}/v1/webhooks/route-1`, {
      method: 'GET',
      headers: headers(BODY),
    })
    expect(wrongMethod.status).toBe(404)
  })
})
