// @vitest-environment node
/**
 * Webhook 路由命令测试（#169）。
 *
 * 接缝：TeamService.execute 的 webhook 命令 + 真实 SQLite。验证一次性 secret、
 * 轮换、撤销墓碑，以及「删除 workflow / 归档队友」时的自动撤销。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService, type TeamService } from '../service'
import { isWebhookRouteTombstoned } from '../webhookStore'
import type { TeammateSummary, WorkflowWebhookSecretResult, WorkflowWebhookSummary } from '@/shared/channels/team'

const BASE_URL = 'http://127.0.0.1:43111'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeService() {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-webhook-commands-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  let routeCounter = 0
  const service = createTeamService({
    db,
    now: () => new Date('2026-12-13T10:00:00.000Z'),
    newWorkflowId: () => 'wf-1',
    newWebhookRouteId: () => `route-${++routeCounter}`,
    webhookBaseUrl: () => BASE_URL,
    webhookSecretCipher: {
      seal: (plain) => `cipher:${plain}`,
      unseal: (blob) => (blob.startsWith('cipher:') ? blob.slice('cipher:'.length) : ''),
    },
  })
  return { db, service }
}

function errorCode(run: () => unknown): string {
  try {
    run()
    return ''
  } catch (err) {
    return (err as { code?: string }).code ?? 'unknown'
  }
}

function createTeammate(service: TeamService, name = 'Scout'): TeammateSummary {
  return service.execute({
    type: 'team.teammate.create',
    teammate: { name, model: 'claude-sonnet-4-20250514' },
  }) as TeammateSummary
}

function createWorkflow(service: TeamService, teammateId: string): void {
  service.execute({
    type: 'team.workflow.create',
    name: 'Webhook WF',
    steps: [{ kind: 'teammate', teammateId, instruction: 'do it' }],
  })
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('team.workflow.webhook commands', () => {
  it('creates a route and returns the secret exactly once', () => {
    const { service } = makeService()
    const teammate = createTeammate(service)
    createWorkflow(service, teammate.id)

    const created = service.execute({
      type: 'team.workflow.webhook.create',
      workflowId: 'wf-1',
    }) as WorkflowWebhookSecretResult

    expect(created.secret.startsWith('whsec_')).toBe(true)
    expect(created.webhook).toEqual({
      routeId: 'route-1',
      workflowId: 'wf-1',
      url: `${BASE_URL}/v1/webhooks/route-1`,
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
    })
    expect(created.webhook).not.toHaveProperty('secret')

    const detail = service.execute({
      type: 'team.workflow.webhook.detail',
      workflowId: 'wf-1',
    }) as WorkflowWebhookSummary
    expect(detail).not.toHaveProperty('secret')
    expect(detail.routeId).toBe('route-1')
  })

  it('rejects a second route for the same workflow', () => {
    const { service } = makeService()
    const teammate = createTeammate(service)
    createWorkflow(service, teammate.id)
    service.execute({ type: 'team.workflow.webhook.create', workflowId: 'wf-1' })

    expect(errorCode(() => service.execute({
      type: 'team.workflow.webhook.create',
      workflowId: 'wf-1',
    }))).toBe('workflowWebhookExists')
  })

  it('rotates the secret without changing the route id', () => {
    const { service } = makeService()
    const teammate = createTeammate(service)
    createWorkflow(service, teammate.id)
    const created = service.execute({
      type: 'team.workflow.webhook.create',
      workflowId: 'wf-1',
    }) as WorkflowWebhookSecretResult

    const rotated = service.execute({
      type: 'team.workflow.webhook.rotate',
      workflowId: 'wf-1',
    }) as WorkflowWebhookSecretResult

    expect(rotated.webhook.routeId).toBe(created.webhook.routeId)
    expect(rotated.secret).not.toBe(created.secret)
  })

  it('revokes the route and returns a stable not-found afterwards', () => {
    const { service, db } = makeService()
    const teammate = createTeammate(service)
    createWorkflow(service, teammate.id)
    service.execute({ type: 'team.workflow.webhook.create', workflowId: 'wf-1' })

    expect(service.execute({
      type: 'team.workflow.webhook.remove',
      workflowId: 'wf-1',
    })).toEqual({ revoked: true })

    expect(errorCode(() => service.execute({
      type: 'team.workflow.webhook.detail',
      workflowId: 'wf-1',
    }))).toBe('workflowWebhookNotFound')
    expect(isWebhookRouteTombstoned(db.connection, 'route-1')).toBe(true)
    expect(service.execute({
      type: 'team.workflow.webhook.remove',
      workflowId: 'wf-1',
    })).toEqual({ revoked: false })
  })

  it('revokes the route when the workflow is deleted', () => {
    const { service, db } = makeService()
    const teammate = createTeammate(service)
    createWorkflow(service, teammate.id)
    service.execute({ type: 'team.workflow.webhook.create', workflowId: 'wf-1' })

    service.execute({ type: 'team.workflow.delete', workflowId: 'wf-1' })

    expect(isWebhookRouteTombstoned(db.connection, 'route-1')).toBe(true)
  })

  it('revokes routes when a teammate participating in the workflow is archived', () => {
    const { service, db } = makeService()
    const teammate = createTeammate(service)
    createWorkflow(service, teammate.id)
    service.execute({ type: 'team.workflow.webhook.create', workflowId: 'wf-1' })

    service.execute({ type: 'team.teammate.archive', teammateId: teammate.id })

    expect(isWebhookRouteTombstoned(db.connection, 'route-1')).toBe(true)
  })
})
