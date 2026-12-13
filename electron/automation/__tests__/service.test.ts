// @vitest-environment node
/**
 * 本地脚本 API 编排（#168）：
 *  - 没有队友开启时不持有服务器、不留凭据；
 *  - 开启后起 loopback 服务并落凭据，关闭最后一个开关后停止并删除；
 *  - 未开启的队友一律 404；
 *  - wait=true 走 runner.waitForDelivery，, 返回 200；否则 202；
 *  - 写路由按队友配额 429，读路由不消费；
 *  - 设置路由只允许 model / provider。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { openTeamDatabase, type TeamDatabase } from '../../team/database'
import { upsertAutomationAgentState } from '../store'
import { createAutomationService, type AutomationService } from '../service'
import type { AutomationRunner } from '../runner'
import { readAutomationCredentials } from '../credentials'
import type { TeammateSummary } from '@/shared/channels/team'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-automation-service-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return db
}

function makeUserData(): string {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-automation-userdata-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const AT = '2026-01-01T00:00:00.000Z'

function teammate(id: string, overrides: Partial<TeammateSummary> = {}): TeammateSummary {
  return {
    id,
    teamId: 'team',
    name: id,
    title: '',
    instructions: 'do things',
    provider: 'anthropic',
    model: 'claude',
    reasoningEffort: 'medium',
    avatarSeed: 'seed',
    avatarHue: null,
    avatarColor: null,
    avatarUrl: null,
    avatarShape: null,
    avatarFace: null,
    directoryBindings: ['C:/work'],
    skills: [],
    mcpServers: [],
    permissionProfile: 'default',
    status: 'idle',
    archivedAt: null,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  }
}

function makeRunner(): AutomationRunner {
  return {
    sendMessage: vi.fn(() => ({
      delivery: {
        id: 'd-1',
        teammateId: 'agent-a',
        kind: 'message' as const,
        status: 'running' as const,
        clientMessageId: 'm-1',
        answer: null,
        error: null,
        runId: null,
        createdAt: AT,
        updatedAt: AT,
      },
      created: true,
    })),
    runRoutine: vi.fn(() => ({
      delivery: {
        id: 'r-1',
        teammateId: 'agent-a',
        kind: 'routine' as const,
        status: 'running' as const,
        clientMessageId: null,
        answer: null,
        error: null,
        runId: 'run-1',
        createdAt: AT,
        updatedAt: AT,
      },
      created: true,
    })),
    waitForDelivery: vi.fn(async () => ({
      delivery: {
        id: 'd-1',
        teammateId: 'agent-a',
        kind: 'message' as const,
        status: 'completed' as const,
        clientMessageId: 'm-1',
        answer: 'done',
        error: null,
        runId: null,
        createdAt: AT,
        updatedAt: AT,
      },
      pending: [],
    })),
    getDelivery: vi.fn(() => null),
    listPending: vi.fn(() => []),
    respondApproval: vi.fn(async () => {}),
    answerPrompt: vi.fn(async () => {}),
    dispose: vi.fn(),
  }
}

interface Harness {
  db: TeamDatabase
  userDataDir: string
  runner: AutomationRunner
  updateTeammate: ReturnType<
    typeof vi.fn<(input: {
      teammateId: string
      teamId: string
      patch: { model?: string; provider?: string }
    }) => void>
  >
  service: AutomationService
  agents: TeammateSummary[]
}

function makeHarness(options: { runsPerHour?: number } = {}): Harness {
  const db = makeDatabase()
  const userDataDir = makeUserData()
  const runner = makeRunner()
  const updateTeammate = vi.fn((
    _input: { teammateId: string; teamId: string; patch: { model?: string; provider?: string } },
  ) => {})
  const agents = [teammate('agent-a'), teammate('agent-b')]
  upsertAutomationAgentState(db.connection, {
    teammateId: 'agent-a',
    enabled: true,
    runsPerHour: options.runsPerHour ?? 30,
    at: AT,
  })
  const service = createAutomationService({
    db: db.connection,
    userDataDir,
    runner,
    loadTeammates: () => agents,
    updateTeammate,
    now: () => new Date(AT),
    newToken: () => 'tok-1',
  })
  return { db, userDataDir, runner, updateTeammate, service, agents }
}

async function call(
  base: string,
  token: string,
  method: string,
  path: string,
  body?: Record<string, unknown>,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  const json = (await response.json().catch(() => ({}))) as Record<string, unknown>
  return { status: response.status, json }
}

describe('automation service', () => {
  it('没有队友开启时不启动服务器、不落凭据', async () => {
    const db = makeDatabase()
    const userDataDir = makeUserData()
    const service = createAutomationService({
      db: db.connection,
      userDataDir,
      runner: makeRunner(),
      loadTeammates: () => [teammate('agent-a')],
      updateTeammate: vi.fn(),
    })
    await service.reload()
    expect(service.server()).toBeNull()
    expect(service.credentials()).toBeNull()
    expect(readAutomationCredentials(userDataDir)).toBeNull()
  })

  it('开启后起服务、落凭据；未开启的队友 404；重复 reload 不换 token', async () => {
    const harness = makeHarness()
    await harness.service.reload()
    const credentials = harness.service.credentials()
    expect(credentials?.token).toBe('tok-1')
    expect(credentials?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(readAutomationCredentials(harness.userDataDir)?.token).toBe('tok-1')

    const base = credentials!.url
    const agents = await call(base, 'tok-1', 'GET', '/v1/agents')
    expect(agents.status).toBe(200)
    expect((agents.json.agents as Array<{ id: string }>).map((a) => a.id)).toEqual(['agent-a'])

    const disabled = await call(base, 'tok-1', 'POST', '/v1/agents/agent-b/messages', {
      clientMessageId: 'm-1',
      content: 'hi',
    })
    expect(disabled.status).toBe(404)

    await harness.service.reload()
    expect(harness.service.credentials()?.token).toBe('tok-1')
  })

  it('发消息：默认 202；wait=true 时等待并返回 200 的答案与待处理项', async () => {
    const harness = makeHarness()
    await harness.service.reload()
    const base = harness.service.credentials()!.url

    const accepted = await call(base, 'tok-1', 'POST', '/v1/agents/agent-a/messages', {
      clientMessageId: 'm-1',
      content: 'hello',
    })
    expect(accepted.status).toBe(202)
    expect(harness.runner.sendMessage).toHaveBeenCalledWith({
      teamId: 'team',
      teammateId: 'agent-a',
      clientMessageId: 'm-1',
      content: 'hello',
    })

    const waited = await call(base, 'tok-1', 'POST', '/v1/agents/agent-a/messages', {
      clientMessageId: 'm-2',
      content: 'hello',
      wait: true,
      timeoutMs: 1000,
    })
    expect(waited.status).toBe(200)
    expect((waited.json.delivery as { answer: string }).answer).toBe('done')
    expect(harness.runner.waitForDelivery).toHaveBeenCalledWith({
      deliveryId: 'd-1',
      timeoutMs: 1000,
    })
  })

  it('写路由超配额 429，读路由不消费', async () => {
    const harness = makeHarness({ runsPerHour: 1 })
    await harness.service.reload()
    const base = harness.service.credentials()!.url

    expect((await call(base, 'tok-1', 'POST', '/v1/agents/agent-a/messages', {
      clientMessageId: 'm-1',
      content: 'one',
    })).status).toBe(202)

    expect((await call(base, 'tok-1', 'POST', '/v1/agents/agent-a/messages', {
      clientMessageId: 'm-2',
      content: 'two',
    })).status).toBe(429)

    expect((await call(base, 'tok-1', 'GET', '/v1/agents/agent-a/pending')).status).toBe(200)
    expect((await call(base, 'tok-1', 'GET', '/v1/agents/agent-a/pending')).status).toBe(200)
  })

  it('设置路由只允许 model / provider，其它字段 400', async () => {
    const harness = makeHarness()
    await harness.service.reload()
    const base = harness.service.credentials()!.url

    const ok = await call(base, 'tok-1', 'POST', '/v1/agents/agent-a/settings', {
      model: 'gpt-5',
      provider: 'openai',
    })
    expect(ok.status).toBe(200)
    expect(harness.updateTeammate).toHaveBeenCalledWith({
      teammateId: 'agent-a',
      teamId: 'team',
      patch: { model: 'gpt-5', provider: 'openai' },
    })

    const rejected = await call(base, 'tok-1', 'POST', '/v1/agents/agent-a/settings', {
      instructions: 'hijack',
    })
    expect(rejected.status).toBe(400)
    expect(harness.updateTeammate).toHaveBeenCalledTimes(1)
  })

  it('消息正文超过 4,000 字符返回 413（与 payload 上限同码）', async () => {
    const harness = makeHarness()
    await harness.service.reload()
    const base = harness.service.credentials()!.url

    const tooLong = await call(base, 'tok-1', 'POST', '/v1/agents/agent-a/messages', {
      clientMessageId: 'm-long',
      content: 'x'.repeat(4001),
    })
    expect(tooLong.status).toBe(413)
    expect(harness.runner.sendMessage).not.toHaveBeenCalled()
  })

  it('routine 必须至少有一个属于该队友的步骤，否则 404', async () => {
    const db = makeDatabase()
    const userDataDir = makeUserData()
    const runner = makeRunner()
    upsertAutomationAgentState(db.connection, {
      teammateId: 'agent-a',
      enabled: true,
      at: AT,
    })
    const service = createAutomationService({
      db: db.connection,
      userDataDir,
      runner,
      loadTeammates: () => [teammate('agent-a')],
      updateTeammate: vi.fn(),
      canRunRoutine: (workflowId) => workflowId === 'wf-owned',
      now: () => new Date(AT),
      newToken: () => 'tok-1',
    })
    await service.reload()
    const base = service.credentials()!.url

    const denied = await call(base, 'tok-1', 'POST', '/v1/agents/agent-a/routines/wf-other/run', {})
    expect(denied.status).toBe(404)

    const allowed = await call(base, 'tok-1', 'POST', '/v1/agents/agent-a/routines/wf-owned/run', {
      payload: 'go',
    })
    expect(allowed.status).toBe(202)
    expect(runner.runRoutine).toHaveBeenCalledWith({
      teamId: 'team',
      teammateId: 'agent-a',
      routineId: 'wf-owned',
      payload: 'go',
    })
  })

  it('关闭最后一个开关后停止服务器并删除凭据；再次开启换新 token', async () => {
    const harness = makeHarness()
    await harness.service.reload()
    const base = harness.service.credentials()!.url

    upsertAutomationAgentState(harness.db.connection, {
      teammateId: 'agent-a',
      enabled: false,
      at: AT,
    })
    await harness.service.reload()
    expect(harness.service.server()).toBeNull()
    expect(harness.service.credentials()).toBeNull()
    expect(readAutomationCredentials(harness.userDataDir)).toBeNull()
    await expect(fetch(`${base}/v1/agents`)).rejects.toBeTruthy()

    upsertAutomationAgentState(harness.db.connection, {
      teammateId: 'agent-a',
      enabled: true,
      at: AT,
    })
    harness.service = createAutomationService({
      db: harness.db.connection,
      userDataDir: harness.userDataDir,
      runner: harness.runner,
      loadTeammates: () => harness.agents,
      updateTeammate: harness.updateTeammate,
      now: () => new Date(AT),
      newToken: () => 'tok-2',
    })
    await harness.service.reload()
    expect(harness.service.credentials()?.token).toBe('tok-2')
  })
})
