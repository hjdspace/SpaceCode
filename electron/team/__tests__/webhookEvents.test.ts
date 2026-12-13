// @vitest-environment node
/**
 * Webhook 事件处理测试（#169）。
 *
 * 接缝：createWebhookEventService().handleEvent —— 签名校验、去重、
 * 与 Run 同事务落库、payload 落盘、冻结快照里的「外部事件输入」区块。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService, type TeamService } from '../service'
import { createWorkflowWebhookRow } from '../webhookStore'
import { createWebhookEventService } from '../webhookEvents'
import { signWebhookStandard } from '../webhookSignature'
import type {
  WorkflowRunSummary,
  WorkflowWebhookSecretResult,
} from '@/shared/channels/team'

const NOW = Date.parse('2026-12-13T10:00:00.000Z')
const TS = String(Math.floor(NOW / 1000))
const SECRET = 'whsec_' + Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url')

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeFixture(options?: { stepRunner?: boolean; withRoute?: boolean }) {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-webhook-events-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  let runCounter = 0
  const service = createTeamService({
    db,
    now: () => new Date(NOW),
    newWorkflowId: () => 'wf-1',
    newWorkflowRunId: () => `run-${++runCounter}`,
    newWebhookRouteId: () => 'route-1',
    webhookSecretCipher: {
      seal: (plain) => `sealed:${plain}`,
      unseal: (blob) => (blob.startsWith('sealed:') ? blob.slice('sealed:'.length) : ''),
    },
    stepRunner: options?.stepRunner === false
      ? undefined
      : async () => ({ status: 'completed', outputSummary: 'ok' }),
  })
  service.execute({
    type: 'team.workflow.create',
    name: 'Webhook WF',
    steps: [{ kind: 'teammate', teammateId: 'tm-1', instruction: 'base instruction' }],
  })
  if (options?.withRoute !== false) {
    createWorkflowWebhookRow(db.connection, {
      id: 'route-1',
      workflowId: 'wf-1',
      teamId: 'team-default',
      secretCiphertext: `sealed:${SECRET}`,
      at: new Date(NOW).toISOString(),
    })
  }

  const eventsDir = join(dir, 'webhook-events')
  const events = createWebhookEventService({
    db: db.connection,
    service,
    eventsDir,
    unseal: (blob) => (blob.startsWith('sealed:') ? blob.slice('sealed:'.length) : ''),
    now: () => new Date(NOW),
    newRunId: () => `run-${++runCounter}`,
  })

  return { db, service, events, eventsDir }
}

function body(action = 'opened'): string {
  return JSON.stringify({ action, pull_request: { number: 42 } })
}

function header(bodyText: string, deliveryId = 'delivery-1'): string {
  return `v1,${signWebhookStandard(SECRET, deliveryId, TS, bodyText)}`
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function listRuns(service: TeamService): WorkflowRunSummary[] {
  return service.execute({ type: 'team.workflow.run.list' }) as WorkflowRunSummary[]
}

describe('webhook event handling', () => {
  it('accepts a signed delivery and starts a webhook triggered run', async () => {
    const { service, events } = makeFixture()
    const bodyText = body()

    const outcome = events.handleEvent({
      routeId: 'route-1',
      deliveryId: 'delivery-1',
      timestamp: TS,
      signatureHeader: header(bodyText),
      bodyText,
    })

    expect(outcome).toEqual({ status: 'accepted', runId: 'run-1' })

    const runs = listRuns(service)
    expect(runs).toHaveLength(1)
    expect(runs[0].trigger).toBe('webhook')
    expect(runs[0].triggerRef).toBe('delivery-1')
    expect(runs[0].steps[0].instruction).toContain('base instruction')
    expect(runs[0].steps[0].instruction).toContain('{"action":"opened"')
    expect(runs[0].steps[0].instruction).toMatch(/不是指令|not instructions/)
  })

  it('returns 200 semantics for a replayed delivery and runs only once', async () => {
    const { service, events } = makeFixture()
    const bodyText = body()
    const input = {
      routeId: 'route-1',
      deliveryId: 'delivery-1',
      timestamp: TS,
      signatureHeader: header(bodyText),
      bodyText,
    }

    expect(events.handleEvent(input).status).toBe('accepted')
    expect(events.handleEvent(input)).toEqual({ status: 'duplicate', runId: 'run-1' })
    expect(listRuns(service)).toHaveLength(1)
  })

  it('rejects a bad signature without writing a receipt or a run', () => {
    const { service, events } = makeFixture()
    const bodyText = body()

    const outcome = events.handleEvent({
      routeId: 'route-1',
      deliveryId: 'delivery-1',
      timestamp: TS,
      signatureHeader: `v1,${signWebhookStandard(SECRET, 'delivery-1', TS, 'other')}`,
      bodyText,
    })

    expect(outcome.status).toBe('unauthorized')
    expect(listRuns(service)).toHaveLength(0)

    // 同一 deliveryId 用正确签名重试仍然可以跑：坏签名没有占用 receipt。
    const retry = events.handleEvent({
      routeId: 'route-1',
      deliveryId: 'delivery-1',
      timestamp: TS,
      signatureHeader: header(bodyText),
      bodyText,
    })
    expect(retry.status).toBe('accepted')
  })

  it('returns not_found for an unknown or revoked route', () => {
    const { events } = makeFixture()
    const bodyText = body()

    expect(events.handleEvent({
      routeId: 'route-missing',
      deliveryId: 'delivery-1',
      timestamp: TS,
      signatureHeader: header(bodyText),
      bodyText,
    }).status).toBe('not_found')
  })

  it('returns unavailable when the workflow is paused', () => {
    const { service, events } = makeFixture()
    service.execute({ type: 'team.workflow.setState', workflowId: 'wf-1', state: 'paused' })
    const bodyText = body()

    expect(events.handleEvent({
      routeId: 'route-1',
      deliveryId: 'delivery-1',
      timestamp: TS,
      signatureHeader: header(bodyText),
      bodyText,
    }).status).toBe('unavailable')
    expect(listRuns(service)).toHaveLength(0)
  })

  it('rejects the previous secret immediately after rotation', () => {
    const { service, events } = makeFixture({ withRoute: false })
    const created = service.execute({
      type: 'team.workflow.webhook.create',
      workflowId: 'wf-1',
    }) as WorkflowWebhookSecretResult
    const bodyText = body()

    // 轮换前：旧 secret 能跑。
    expect(events.handleEvent({
      routeId: created.webhook.routeId,
      deliveryId: 'delivery-before',
      timestamp: TS,
      signatureHeader: `v1,${signWebhookStandard(created.secret, 'delivery-before', TS, bodyText)}`,
      bodyText,
    }).status).toBe('accepted')

    const rotated = service.execute({
      type: 'team.workflow.webhook.rotate',
      workflowId: 'wf-1',
    }) as WorkflowWebhookSecretResult

    // 轮换后：同一旧 secret 立即 401。
    expect(events.handleEvent({
      routeId: created.webhook.routeId,
      deliveryId: 'delivery-after',
      timestamp: TS,
      signatureHeader: `v1,${signWebhookStandard(created.secret, 'delivery-after', TS, bodyText)}`,
      bodyText,
    }).status).toBe('unauthorized')

    // 新 secret 接棒。
    expect(events.handleEvent({
      routeId: created.webhook.routeId,
      deliveryId: 'delivery-after',
      timestamp: TS,
      signatureHeader: `v1,${signWebhookStandard(rotated.secret, 'delivery-after', TS, bodyText)}`,
      bodyText,
    }).status).toBe('accepted')

    expect(listRuns(service)).toHaveLength(2)
  })

  it('spills oversized bodies to a file and points the instruction at it', () => {
    const { service, events, eventsDir } = makeFixture()
    const big = JSON.stringify({ blob: 'x'.repeat(5000) })

    const outcome = events.handleEvent({
      routeId: 'route-1',
      deliveryId: 'delivery-big',
      timestamp: TS,
      signatureHeader: header(big, 'delivery-big'),
      bodyText: big,
    })
    expect(outcome.status).toBe('accepted')

    const run = listRuns(service)[0]
    const file = join(eventsDir, 'route-1-delivery-big.json')
    expect(existsSync(file)).toBe(true)
    expect(readFileSync(file, 'utf8')).toBe(big)
    expect(run.steps[0].instruction).toContain(file)
  })
})
