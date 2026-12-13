// @vitest-environment node
/**
 * Webhook 路由 / 墓碑 / 投递凭据仓储测试（#169）。
 *
 * 接缝：webhookStore 的公开函数 + 真实 SQLite（openTeamDatabase）。
 * workflow 通过 TeamService 创建，避免手抄表结构。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService, type TeamService } from '../service'
import {
  WEBHOOK_ROUTE_LIMIT,
  countActiveWorkflowWebhookRows,
  createWebhookSecret,
  createWorkflowWebhookRow,
  findWebhookReceipt,
  findWebhookRowByRouteId,
  findWorkflowWebhookRow,
  insertWebhookReceipt,
  isWebhookRouteTombstoned,
  listWorkflowWebhookRowsForTeammate,
  pruneWebhookReceipts,
  revokeWorkflowWebhookRow,
  rotateWorkflowWebhookSecretRow,
} from '../webhookStore'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-webhook-store-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  let workflowCounter = 0
  const service = createTeamService({
    db,
    now: () => new Date('2026-12-13T10:00:00.000Z'),
    newWorkflowId: () => `wf-${++workflowCounter}`,
  })
  return { db, service }
}

function createWorkflow(service: TeamService, teammateId = 'tm-1'): string {
  const workflow = service.execute({
    type: 'team.workflow.create',
    name: `WF ${teammateId}`,
    steps: [{ kind: 'teammate', teammateId, instruction: 'do it' }],
  }) as { id: string }
  return workflow.id
}

function createRoute(
  db: TeamDatabase,
  workflowId: string,
  routeId: string,
  at = '2026-12-13T10:00:00.000Z',
) {
  return createWorkflowWebhookRow(db.connection, {
    id: routeId,
    workflowId,
    teamId: 'team-default',
    secretCiphertext: `sealed:${routeId}`,
    at,
  })
}

function errorCode(run: () => unknown): string {
  try {
    run()
    return ''
  } catch (err) {
    return (err as { code?: string }).code ?? 'unknown'
  }
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('workflow webhook store', () => {
  it('creates one route per workflow and reads it back by workflow and route id', () => {
    const { db, service } = makeFixture()
    const workflowId = createWorkflow(service)

    const created = createRoute(db, workflowId, 'route-1')
    expect(created.workflow_id).toBe(workflowId)
    expect(created.team_id).toBe('team-default')

    expect(findWorkflowWebhookRow(db.connection, workflowId)?.id).toBe('route-1')
    expect(findWebhookRowByRouteId(db.connection, 'route-1')?.workflow_id).toBe(workflowId)
  })

  it('rejects a second route for the same workflow', () => {
    const { db, service } = makeFixture()
    const workflowId = createWorkflow(service)
    createRoute(db, workflowId, 'route-1')

    expect(errorCode(() => createRoute(db, workflowId, 'route-2'))).toBe('workflowWebhookExists')
  })

  it(`rejects the ${WEBHOOK_ROUTE_LIMIT + 1}th active route`, () => {
    const { db, service } = makeFixture()
    for (let i = 0; i < WEBHOOK_ROUTE_LIMIT; i += 1) {
      const workflowId = createWorkflow(service)
      createRoute(db, workflowId, `route-${i}`)
    }
    expect(countActiveWorkflowWebhookRows(db.connection)).toBe(WEBHOOK_ROUTE_LIMIT)

    const overflowWorkflow = createWorkflow(service)
    expect(errorCode(() => createRoute(db, overflowWorkflow, 'route-overflow'))).toBe('webhookRouteLimitReached')
  })

  it('rotates the sealed secret and keeps the route id', () => {
    const { db, service } = makeFixture()
    const workflowId = createWorkflow(service)
    createRoute(db, workflowId, 'route-1')

    const rotated = rotateWorkflowWebhookSecretRow(db.connection, {
      routeId: 'route-1',
      secretCiphertext: 'sealed:rotated',
      at: '2026-12-13T11:00:00.000Z',
    })
    expect(rotated?.secret_ciphertext).toBe('sealed:rotated')
    expect(rotated?.id).toBe('route-1')
    expect(findWorkflowWebhookRow(db.connection, workflowId)?.secret_ciphertext).toBe('sealed:rotated')
  })

  it('revokes by tombstoning the route id and deleting the route', () => {
    const { db, service } = makeFixture()
    const workflowId = createWorkflow(service)
    createRoute(db, workflowId, 'route-1')

    expect(revokeWorkflowWebhookRow(db.connection, {
      routeId: 'route-1',
      reason: 'workflow_deleted',
      at: '2026-12-13T12:00:00.000Z',
    })).toBe(true)

    expect(findWebhookRowByRouteId(db.connection, 'route-1')).toBeNull()
    expect(isWebhookRouteTombstoned(db.connection, 'route-1')).toBe(true)
    expect(revokeWorkflowWebhookRow(db.connection, {
      routeId: 'route-1',
      reason: 'again',
      at: '2026-12-13T12:00:01.000Z',
    })).toBe(false)
  })

  it('never lets a tombstoned route id be reused', () => {
    const { db, service } = makeFixture()
    const workflowId = createWorkflow(service)
    createRoute(db, workflowId, 'route-1')
    revokeWorkflowWebhookRow(db.connection, {
      routeId: 'route-1',
      reason: 'rotated',
      at: '2026-12-13T12:00:00.000Z',
    })

    expect(errorCode(() => createRoute(db, workflowId, 'route-1'))).toBe('webhookRouteRevoked')
  })

  it('records receipts idempotently and prunes expired ones', () => {
    const { db, service } = makeFixture()
    const workflowId = createWorkflow(service)
    createRoute(db, workflowId, 'route-1')

    expect(insertWebhookReceipt(db.connection, {
      routeId: 'route-1',
      deliveryId: 'delivery-1',
      workflowId,
      runId: 'run-1',
      at: '2026-12-01T00:00:00.000Z',
    })).toBe(true)
    expect(insertWebhookReceipt(db.connection, {
      routeId: 'route-1',
      deliveryId: 'delivery-1',
      workflowId,
      runId: 'run-2',
      at: '2026-12-01T00:00:01.000Z',
    })).toBe(false)
    expect(findWebhookReceipt(db.connection, 'route-1', 'delivery-1')?.run_id).toBe('run-1')

    expect(pruneWebhookReceipts(db.connection, '2026-12-05T00:00:00.000Z')).toBe(1)
    expect(findWebhookReceipt(db.connection, 'route-1', 'delivery-1')).toBeNull()
  })

  it('lists routes whose workflow has a step owned by a teammate', () => {
    const { db, service } = makeFixture()
    const owned = createWorkflow(service, 'tm-owned')
    const other = createWorkflow(service, 'tm-other')
    createRoute(db, owned, 'route-owned')
    createRoute(db, other, 'route-other')

    const rows = listWorkflowWebhookRowsForTeammate(db.connection, 'tm-owned')
    expect(rows.map((row) => row.id)).toEqual(['route-owned'])
  })
})

describe('createWebhookSecret', () => {
  it('generates distinct whsec_ secrets', () => {
    const a = createWebhookSecret()
    const b = createWebhookSecret()
    expect(a.startsWith('whsec_')).toBe(true)
    expect(a).not.toBe(b)
    expect(a.length).toBeGreaterThan(20)
  })
})
