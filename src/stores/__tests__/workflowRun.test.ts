/**
 * Workflow Run store 测试（PA-23 #152）：
 *
 * 1. startRun — 调用 commandAsync，成功后更新 currentRun
 * 2. stopRun — 调用 commandAsync，成功后更新 currentRun
 * 3. retryRun — 调用 commandAsync，成功后更新 currentRun
 * 4. approveRun — 调用 commandAsync，成功后更新 currentRun
 * 5. loadHistory — 调用 command（同步），填充 runs 列表
 * 6. loadDetail — 调用 command（同步），填充 currentRun
 * 7. 错误信封返回 error payload
 * 8. selectRun — 设置 selectedRunId
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { WorkflowRunSummary } from '@/shared/channels/team'

const H = vi.hoisted(() => ({
  command: null as ((cmd: Record<string, unknown>) => Promise<unknown>) | null,
  commandAsync: null as ((cmd: Record<string, unknown>) => Promise<unknown>) | null,
}))

vi.mock('@/services/electronAPI', () => ({
  api: {
    team: {
      command: vi.fn((cmd: Record<string, unknown>) => H.command?.(cmd)),
      commandAsync: vi.fn((cmd: Record<string, unknown>) => H.commandAsync?.(cmd)),
    },
  },
}))

import { useWorkflowRunStore } from '../workflowRun'

function makeRun(overrides: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary {
  return {
    id: 'run-1',
    teamId: 'team-default',
    workflowId: 'wf-1',
    snapshotJson: JSON.stringify({ id: 'wf-1', name: 'Test', steps: [] }),
    ticketId: null,
    state: 'completed',
    currentStep: 0,
    steps: [],
    graphNodes: [],
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:01:00.000Z',
    failReason: null,
    trigger: 'manual',
    triggerRef: null,
    ...overrides,
  }
}

beforeEach(() => {
  setActivePinia(createPinia())
  H.command = null
  H.commandAsync = null
  vi.clearAllMocks()
})

describe('workflowRun store', () => {
  it('startRun calls commandAsync and sets currentRun on success', async () => {
    const run = makeRun({ state: 'running' })
    H.commandAsync = vi.fn(async () => ({ ok: true, value: run }))

    const store = useWorkflowRunStore()
    const result = await store.startRun('wf-1')

    expect(result).toBe(true)
    expect(store.currentRun).toEqual(run)
    expect(H.commandAsync).toHaveBeenCalledWith({
      type: 'team.workflow.run',
      workflowId: 'wf-1',
    })
  })

  it('startRun returns false and sets error on failure', async () => {
    H.commandAsync = vi.fn(async () => ({
      ok: false,
      error: { code: 'workflowNotFound', i18nKey: 'team.errors.workflowNotFound', params: {} },
    }))

    const store = useWorkflowRunStore()
    const result = await store.startRun('missing')

    expect(result).toBe(false)
    expect(store.currentRun).toBeNull()
    expect(store.lastError?.code).toBe('workflowNotFound')
  })

  it('stopRun calls commandAsync with runId', async () => {
    const run = makeRun({ state: 'stopped' })
    H.commandAsync = vi.fn(async () => ({ ok: true, value: run }))

    const store = useWorkflowRunStore()
    const result = await store.stopRun('run-1')

    expect(result).toBe(true)
    expect(store.currentRun?.state).toBe('stopped')
    expect(H.commandAsync).toHaveBeenCalledWith({
      type: 'team.workflow.run.stop',
      runId: 'run-1',
    })
  })

  it('retryRun calls commandAsync with runId', async () => {
    const run = makeRun({ state: 'running' })
    H.commandAsync = vi.fn(async () => ({ ok: true, value: run }))

    const store = useWorkflowRunStore()
    const result = await store.retryRun('run-1')

    expect(result).toBe(true)
    expect(store.currentRun?.state).toBe('running')
    expect(H.commandAsync).toHaveBeenCalledWith({
      type: 'team.workflow.run.retry',
      runId: 'run-1',
    })
  })

  it('approveRun calls commandAsync with response and note', async () => {
    const run = makeRun({ state: 'completed' })
    H.commandAsync = vi.fn(async () => ({ ok: true, value: run }))

    const store = useWorkflowRunStore()
    const result = await store.approveRun('run-1', 'approved', 'LGTM')

    expect(result).toBe(true)
    expect(H.commandAsync).toHaveBeenCalledWith({
      type: 'team.workflow.run.approve',
      runId: 'run-1',
      response: 'approved',
      note: 'LGTM',
    })
  })

  it('loadHistory calls command and populates runs', async () => {
    const runs = [makeRun({ id: 'run-1' }), makeRun({ id: 'run-2' })]
    H.command = vi.fn(async () => ({ ok: true, value: runs }))

    const store = useWorkflowRunStore()
    await store.loadHistory('wf-1')

    expect(store.runs).toHaveLength(2)
    expect(store.runs[0].id).toBe('run-1')
    expect(H.command).toHaveBeenCalledWith({
      type: 'team.workflow.run.list',
      workflowId: 'wf-1',
    })
  })

  it('loadDetail calls command and sets currentRun', async () => {
    const run = makeRun({ id: 'run-detail', state: 'awaiting_approval' })
    H.command = vi.fn(async () => ({ ok: true, value: run }))

    const store = useWorkflowRunStore()
    await store.loadDetail('run-detail')

    expect(store.currentRun?.id).toBe('run-detail')
    expect(store.currentRun?.state).toBe('awaiting_approval')
    expect(H.command).toHaveBeenCalledWith({
      type: 'team.workflow.run.detail',
      runId: 'run-detail',
    })
  })

  it('clearError resets lastError', () => {
    const store = useWorkflowRunStore()
    store.lastError = { code: 'test', category: 'unknown', i18nKey: 'test', params: {}, known: false }
    store.clearError()
    expect(store.lastError).toBeNull()
  })

  it('selectRun sets selectedRunId', () => {
    const store = useWorkflowRunStore()
    store.selectRun('run-42')
    expect(store.selectedRunId).toBe('run-42')
  })

  it('startRun without workflowId returns false', async () => {
    const store = useWorkflowRunStore()
    const result = await store.startRun('')
    expect(result).toBe(false)
  })

  // ── Webhook（#169） ──

  const webhook = {
    routeId: 'route-1',
    workflowId: 'wf-1',
    url: 'http://127.0.0.1:43111/v1/webhooks/route-1',
    createdAt: '2026-12-13T10:00:00.000Z',
    updatedAt: '2026-12-13T10:00:00.000Z',
  }

  it('createWebhook exposes the secret once and stores the route', async () => {
    H.command = vi.fn(async () => ({ ok: true, value: { webhook, secret: 'whsec_new' } }))

    const store = useWorkflowRunStore()
    const result = await store.createWebhook('wf-1')

    expect(result).toBe(true)
    expect(store.webhook).toEqual(webhook)
    expect(store.webhookSecret).toBe('whsec_new')
    expect(H.command).toHaveBeenCalledWith({
      type: 'team.workflow.webhook.create',
      workflowId: 'wf-1',
    })
  })

  it('rotateWebhook replaces the one-time secret', async () => {
    H.command = vi.fn(async () => ({ ok: true, value: { webhook, secret: 'whsec_rotated' } }))

    const store = useWorkflowRunStore()
    const result = await store.rotateWebhook('wf-1')

    expect(result).toBe(true)
    expect(store.webhookSecret).toBe('whsec_rotated')
  })

  it('loadWebhook treats workflowWebhookNotFound as "not configured"', async () => {
    H.command = vi.fn(async () => ({
      ok: false,
      error: { code: 'workflowWebhookNotFound', i18nKey: 'team.errors.workflowWebhookNotFound', params: {} },
    }))

    const store = useWorkflowRunStore()
    await store.loadWebhook('wf-1')

    expect(store.webhook).toBeNull()
    expect(store.webhookError).toBeNull()
  })

  it('removeWebhook clears the route and any pending secret', async () => {
    H.command = vi.fn(async () => ({ ok: true, value: { revoked: true } }))

    const store = useWorkflowRunStore()
    store.webhook = webhook
    store.webhookSecret = 'whsec_old'
    const result = await store.removeWebhook('wf-1')

    expect(result).toBe(true)
    expect(store.webhook).toBeNull()
    expect(store.webhookSecret).toBeNull()
  })

  it('rotateWebhook surfaces a domain error', async () => {
    H.command = vi.fn(async () => ({
      ok: false,
      error: { code: 'unavailable', i18nKey: 'team.errors.unavailable', params: {} },
    }))

    const store = useWorkflowRunStore()
    const result = await store.rotateWebhook('wf-1')

    expect(result).toBe(false)
    expect(store.webhookError?.code).toBe('unavailable')
  })
})
