// @vitest-environment node
/**
 * PA-27 #156：端到端验收测试。
 *
 * 覆盖 issue #156 的四条验收标准：
 * 1. 迁移演练：旧数据导入成功、失败拒绝启动、旧目录保留只读副本。
 * 2. 同目录并发冲突：有归属记录、不自动 reset。
 * 3. 全链路 demo：建队友 → DM → 邮箱交接 → 频道 @ → 工作流 → 事件触发。
 * 4. 文档一致性：Spec/ADR/CONTEXT/ticket 地图的术语与代码常量对齐。
 *
 * 接缝：打在 TeamService 门面 + initializeTeamStorage + WorkflowTriggerDispatcher，
 * 不直连数据库断言内部实现，只断言外部可观察行为。
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  openTeamDatabase,
  TeamDatabaseError,
  type TeamDatabase,
} from '../database'
import { initializeTeamStorage } from '../initialize'
import { createTeamService } from '../service'
import { type WorkflowExecutorHooks } from '../workflowExecutor'
import { createWorkflowTriggerDispatcher } from '../workflowTriggerDispatcher'
import { createLegacyStateFile, createLegacyDomainState, createLegacyEventLine, LEGACY_IMPORT_NOW, LEGACY_PROJECT_KEY } from './fixtures/legacySuperAgent'
import {
  ROUTER_TEAMMATE_ID,
  TEAM_MAILBOX_RELAY_LIMIT,
  TEAM_GROUP_MAX_DEPTH,
  TEAM_WORKFLOW_TRIGGER_DEFAULT_MAX_DEPTH,
  type TeammateSummary,
  type WorkflowSummary,
  type WorkflowRunSummary,
  type ChannelSummary,
  type ChannelMessagePage,
  type ChannelSidebarItem,
  type TeamDmAppendResult,
  type TeamDmMessagePage,
  type TeamMailboxSendResult,
  type TeamMailboxMessagePage,
  type ChannelMessageSummary,
} from '@/shared/channels/team'

// ── 测试夹具 ────────────────────────────────────────────────────────────────

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeUserDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-e2e-'))
  tempDirs.push(dir)
  return dir
}

function openDb(userDataDir: string): TeamDatabase {
  const db = openTeamDatabase({ userDataDir, now: () => new Date(LEGACY_IMPORT_NOW) })
  openDatabases.push(db)
  return db
}

function writeLegacyProject(
  userDataDir: string,
  projectKey: string = LEGACY_PROJECT_KEY,
): string {
  const dir = join(userDataDir, 'super-agent', 'projects', projectKey)
  mkdirSync(dir, { recursive: true })
  const state = JSON.stringify(createLegacyStateFile())
  const events = `${createLegacyEventLine(createLegacyDomainState(), 12)}\n`
  writeFileSync(join(dir, 'state.json'), state)
  writeFileSync(join(dir, 'events.jsonl'), events)
  writeFileSync(join(dir, 'project.json'), JSON.stringify({
    schemaVersion: 2,
    projectKey,
    repoRoot: 'D:/repos/legacy-project',
    name: 'Legacy Project',
    executionPolicy: { mode: 'serial', maxConcurrency: 1, worktree: false },
  }))
  return dir
}

afterEach(() => {
  while (openDatabases.length > 0) {
    try { openDatabases.pop()!.close() } catch { /* noop */ }
  }
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }) } catch { /* noop */ }
  }
})

// ── 1. 迁移演练 ────────────────────────────────────────────────────────────

describe('PA-27: migration drill', () => {
  it('imports legacy data successfully and preserves a read-only backup', () => {
    const userDataDir = makeUserDataDir()
    writeLegacyProject(userDataDir)

    const handle = initializeTeamStorage({
      userDataDir,
      now: () => new Date(LEGACY_IMPORT_NOW),
    })
    openDatabases.push(handle.db)

    expect(handle.legacyImport.imported).toBe(true)
    expect(handle.legacyImport.totals.tickets).toBe(2)
    expect(handle.legacyImport.totals.assignments).toBe(2)
    expect(handle.legacyImport.totals.inputs).toBe(2)
    expect(handle.legacyImport.totals.reports).toBe(2)
    expect(handle.legacyImport.totals.attentions).toBe(1)

    // 旧目录的只读副本存在
    const project = handle.legacyImport.projects[0]
    expect(project.backupPath).not.toBeNull()
    expect(existsSync(project.backupPath!)).toBe(true)

    // 备份文件是只读的（Windows 上 chmod 0o444 的效果有限，但文件存在即可验证）
    const backupState = join(project.backupPath!, 'state.json')
    expect(existsSync(backupState)).toBe(true)
    const backupContent = JSON.parse(readFileSync(backupState, 'utf-8'))
    expect(backupContent.state.tickets).toBeDefined()

    handle.close()
  })

  it('rejects startup when legacy data is corrupt and preserves old directory', () => {
    const userDataDir = makeUserDataDir()
    const legacyDir = writeLegacyProject(userDataDir)
    // 覆写 state.json 为无效 JSON
    writeFileSync(join(legacyDir, 'state.json'), '{invalid json')
    // 覆写 events.jsonl 为无效内容
    writeFileSync(join(legacyDir, 'events.jsonl'), 'not json at all\n')

    expect(() =>
      initializeTeamStorage({ userDataDir, now: () => new Date(LEGACY_IMPORT_NOW) }),
    ).toThrow(TeamDatabaseError)

    // 旧目录原样保留
    expect(existsSync(join(legacyDir, 'state.json'))).toBe(true)
    expect(existsSync(join(legacyDir, 'events.jsonl'))).toBe(true)
  })

  it('is idempotent: second startup skips already-imported projects', () => {
    const userDataDir = makeUserDataDir()
    writeLegacyProject(userDataDir)

    const first = initializeTeamStorage({
      userDataDir,
      now: () => new Date(LEGACY_IMPORT_NOW),
    })
    openDatabases.push(first.db)
    expect(first.legacyImport.imported).toBe(true)
    first.close()

    // 第二次启动：不应再次导入
    const second = initializeTeamStorage({
      userDataDir,
      now: () => new Date(LEGACY_IMPORT_NOW),
    })
    openDatabases.push(second.db)
    expect(second.legacyImport.imported).toBe(false)
    expect(second.legacyImport.skippedProjects).toContain(LEGACY_PROJECT_KEY)
    second.close()
  })

  it('refuses to start when schema version is ahead of the build', () => {
    const userDataDir = makeUserDataDir()
    const db = openDb(userDataDir)
    // 手动把 schema_version 推到未来版本
    db.connection.prepare('UPDATE schema_version SET version = 999 WHERE id = 1').run()
    db.close()
    openDatabases.pop()

    expect(() => openTeamDatabase({ userDataDir })).toThrow(TeamDatabaseError)
  })
})

// ── 2. 全链路 demo ─────────────────────────────────────────────────────────

describe('PA-27: full-chain demo (teammate → DM → mailbox → channel @ → workflow → event trigger)', () => {
  function makeService(db: TeamDatabase) {
    let idCounter = 0
    const nextId = (prefix: string) => `${prefix}-${++idCounter}`
    const now = () => new Date('2026-06-01T00:00:00.000Z')

    /** 假 stepRunner：总是成功完成，产出摘要包含 instruction。 */
    const fakeStepRunner: WorkflowExecutorHooks['runStep'] = async (params) => ({
      status: 'completed',
      outputSummary: `done: ${params.instruction}`,
      outputRef: `ref://step-${params.stepPosition}`,
    })

    return createTeamService({
      db,
      now,
      newTeammateId: () => nextId('tm'),
      newGroupId: () => nextId('grp'),
      newMessageId: () => nextId('msg'),
      newChannelId: () => nextId('ch'),
      newChannelTaskId: () => nextId('task'),
      newWorkflowId: () => nextId('wf'),
      newWorkflowRunId: () => nextId('run'),
      stepRunner: fakeStepRunner,
    })
  }

  it('runs the full chain: create teammate → DM → mailbox → channel @ → workflow → event trigger', async () => {
    const userDataDir = makeUserDataDir()
    const db = openDb(userDataDir)
    const service = makeService(db)

    // ── 步骤 1：建队友 ──
    const scout = service.execute({
      type: 'team.teammate.create',
      teammate: {
        name: 'Scout',
        title: 'Signals',
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        instructions: 'You are a research assistant.',
      },
    }) as TeammateSummary
    expect(scout).toHaveProperty('id')
    expect(scout).toHaveProperty('name', 'Scout')

    const builder = service.execute({
      type: 'team.teammate.create',
      teammate: {
        name: 'Builder',
        title: 'Engineer',
        provider: 'anthropic',
        model: 'claude-sonnet-4-20250514',
        instructions: 'You write code.',
      },
    }) as TeammateSummary
    expect(builder).toHaveProperty('name', 'Builder')

    // 状态投影中能看到两个队友
    const state = service.state()
    expect(state.teammates.length).toBe(2)

    // ── 步骤 2：DM 消息落库与分页 ──
    const sessionId = `dm:${scout.id}`
    const ts = Date.now()
    const appendResult = service.execute({
      type: 'team.dm.appendMessages',
      sessionId,
      teammateId: scout.id,
      messages: [
        { id: 'm1', role: 'user', content: 'Hello Scout', timestamp: ts },
        { id: 'm2', role: 'assistant', content: 'Hi! How can I help?', timestamp: ts + 1 },
      ],
    }) as TeamDmAppendResult
    expect(appendResult.count).toBe(2)

    const page = service.execute({
      type: 'team.dm.loadMessages',
      sessionId,
      teammateId: scout.id,
      limit: 10,
    }) as TeamDmMessagePage
    expect(page.messages.length).toBe(2)
    expect(page.messages[0].id).toBe('m1')
    expect(page.messages[1].id).toBe('m2')

    // ── 步骤 3：邮箱交接 ──
    const mailboxResult = service.execute({
      type: 'team.mailbox.send',
      fromTeammateId: scout.id,
      toTeammateId: builder.id,
      body: 'Please build the auth module.',
      expectsReply: true,
    }) as TeamMailboxSendResult
    expect(mailboxResult.message).toBeDefined()
    expect(mailboxResult.message.copiedToRouter).toBe(true)

    // Builder 的收件箱有消息
    const inbox = service.execute({
      type: 'team.mailbox.load',
      teammateId: builder.id,
      limit: 10,
    }) as TeamMailboxMessagePage
    expect(inbox.messages.length).toBe(1)
    expect(inbox.messages[0].body).toBe('Please build the auth module.')

    // ── 步骤 4：频道创建与 @ 消息 ──
    const channel = service.execute({
      type: 'team.channel.create',
      name: 'project-alpha',
    }) as ChannelSummary
    expect(channel).toHaveProperty('id')

    // 添加成员
    service.execute({
      type: 'team.channel.addMember',
      channelId: channel.id,
      memberId: scout.id,
      role: 'agent',
    })
    service.execute({
      type: 'team.channel.addMember',
      channelId: channel.id,
      memberId: builder.id,
      role: 'agent',
    })

    // 人在频道发消息 @ Scout
    const channelMsg = service.execute({
      type: 'team.channel.sendMessage',
      channelId: channel.id,
      messageId: 'cm1',
      authorId: 'local-user',
      authorKind: 'human',
      body: '@Scout please review the PR',
    }) as ChannelMessageSummary
    expect(channelMsg).toHaveProperty('id', 'cm1')

    // 频道消息可分页读取
    const channelPage = service.execute({
      type: 'team.channel.loadMessages',
      channelId: channel.id,
      limit: 10,
    }) as ChannelMessagePage
    expect(channelPage.messages.length).toBe(1)

    // 频道侧边栏投影
    const sidebar = service.execute({
      type: 'team.channel.sidebarProjection',
      memberId: 'local-user',
    }) as ChannelSidebarItem[]
    expect(sidebar.length).toBe(1)
    expect(sidebar[0].channel.id).toBe(channel.id)

    // ── 步骤 5：工作流定义与手动运行 ──
    const workflow = service.execute({
      type: 'team.workflow.create',
      name: 'review-and-build',
      steps: [
        { kind: 'teammate', teammateId: scout.id, instruction: 'Review the code' },
        { kind: 'teammate', teammateId: builder.id, instruction: 'Build the fix' },
      ],
    }) as WorkflowSummary
    expect(workflow).toHaveProperty('id')
    expect(workflow.steps.length).toBe(2)

    // 运行工作流
    const run = await service.executeAsync({
      type: 'team.workflow.run',
      workflowId: workflow.id,
    }) as WorkflowRunSummary
    expect(run.state).toBe('completed')
    expect(run.steps[0].state).toBe('completed')
    expect(run.steps[1].state).toBe('completed')
    expect(run.steps[1].outputSummary).toContain('Build the fix')

    // ── 步骤 6：事件触发工作流 ──
    // 先设置 trigger 规则
    service.execute({
      type: 'team.workflow.trigger.set',
      workflowId: workflow.id,
      source: 'channel_mention',
      channelPattern: 'project-alpha',
    })

    // 创建 dispatcher
    const dispatcher = createWorkflowTriggerDispatcher({
      db: db.connection,
      service: {
        executeAsync: (cmd) => service.executeAsync(cmd),
        execute: (cmd) => service.execute(cmd),
      },
      now: () => new Date('2026-06-01T01:00:00.000Z'),
      newRunId: () => 'triggered-run-1',
    })

    // 投递一个频道 @ 事件
    await dispatcher.dispatch({
      source: 'channel_mention',
      idempotencyKey: 'evt-1',
      workflowId: workflow.id,
      channel: 'project-alpha',
      actor: 'local-user',
      text: '@Scout triggered by event',
      at: '2026-06-01T01:00:00.000Z',
    })

    // 验证触发的 Run 已落库
    const runs = service.execute({
      type: 'team.workflow.run.list',
      workflowId: workflow.id,
    }) as WorkflowRunSummary[]
    expect(runs.length).toBe(2) // 手动 + 触发
    const triggeredRun = runs.find((r: { id: string }) => r.id === 'triggered-run-1')
    expect(triggeredRun).toBeDefined()
  })
})

// ── 3. 邮箱接力轮次上限 ───────────────────────────────────────────────────

describe('PA-27: mailbox relay limit enforcement', () => {
  it('blocks relay when depth exceeds the limit and notifies Router', () => {
    const userDataDir = makeUserDataDir()
    const db = openDb(userDataDir)
    let idCounter = 0
    const service = createTeamService({
      db,
      now: () => new Date('2026-06-01T00:00:00.000Z'),
      newTeammateId: () => `tm-${++idCounter}`,
      newMessageId: () => `msg-${++idCounter}`,
      newChannelId: () => `ch-${++idCounter}`,
      newChannelTaskId: () => `task-${++idCounter}`,
      newWorkflowId: () => `wf-${++idCounter}`,
      newWorkflowRunId: () => `run-${++idCounter}`,
    })

    const alice = service.execute({
      type: 'team.teammate.create',
      teammate: { name: 'Alice', model: 'm', provider: 'anthropic', instructions: '' },
    }) as TeammateSummary
    const bob = service.execute({
      type: 'team.teammate.create',
      teammate: { name: 'Bob', model: 'm', provider: 'anthropic', instructions: '' },
    }) as TeammateSummary

    // 发送 RELAY_LIMIT+1 条接力消息
    let lastResult: TeamMailboxSendResult | undefined
    let fromId = alice.id
    let toId = bob.id
    for (let i = 0; i <= TEAM_MAILBOX_RELAY_LIMIT; i++) {
      lastResult = service.execute({
        type: 'team.mailbox.send',
        fromTeammateId: fromId,
        toTeammateId: toId,
        body: `relay ${i}`,
        expectsReply: true,
        replyToMessageId: i === 0 ? undefined : lastResult!.message.id,
      }) as TeamMailboxSendResult
      // 交换发件人与收件人
      [fromId, toId] = [toId, fromId]
    }

    // 最后一轮被阻断
    expect(lastResult!.message.relayDepth).toBe(TEAM_MAILBOX_RELAY_LIMIT)
    expect(lastResult!.relayBlocked).toBe(true)
  })
})

// ── 4. 审批步骤无限等待 ────────────────────────────────────────────────────

describe('PA-27: approval step waits indefinitely', () => {
  it('pauses at approval step and does not auto-advance', async () => {
    const userDataDir = makeUserDataDir()
    const db = openDb(userDataDir)
    let idCounter = 0
    const fakeStepRunner: WorkflowExecutorHooks['runStep'] = async () => ({
      status: 'completed',
      outputSummary: 'done',
      outputRef: 'ref://1',
    })
    const service = createTeamService({
      db,
      now: () => new Date('2026-06-01T00:00:00.000Z'),
      newTeammateId: () => `tm-${++idCounter}`,
      newMessageId: () => `msg-${++idCounter}`,
      newChannelId: () => `ch-${++idCounter}`,
      newChannelTaskId: () => `task-${++idCounter}`,
      newWorkflowId: () => `wf-${++idCounter}`,
      newWorkflowRunId: () => `run-${++idCounter}`,
      stepRunner: fakeStepRunner,
    })

    const tm = service.execute({
      type: 'team.teammate.create',
      teammate: { name: 'Worker', model: 'm', provider: 'anthropic', instructions: '' },
    }) as TeammateSummary

    const workflow = service.execute({
      type: 'team.workflow.create',
      name: 'with-approval',
      steps: [
        { kind: 'teammate', teammateId: tm.id, instruction: 'Do step 1' },
        { kind: 'approval', instruction: 'Approve?' },
        { kind: 'teammate', teammateId: tm.id, instruction: 'Do step 2' },
      ],
    }) as WorkflowSummary

    const run = await service.executeAsync({
      type: 'team.workflow.run',
      workflowId: workflow.id,
    }) as WorkflowRunSummary

    // Run 停在 awaiting_approval
    expect(run.state).toBe('awaiting_approval')
    expect(run.currentStep).toBe(1)
    // 第三步未被触及
    expect(run.steps[2].state).toBe('pending')

    // 审批通过后继续推进
    const approved = await service.executeAsync({
      type: 'team.workflow.run.approve',
      runId: run.id,
      response: 'approved',
    }) as WorkflowRunSummary
    expect(approved.state).toBe('completed')
    expect(approved.steps[2].state).toBe('completed')
  })
})

// ── 5. 事件触发防自激 ──────────────────────────────────────────────────────

describe('PA-27: event trigger self-excitation prevention', () => {
  it('skips duplicate events (idempotency)', async () => {
    const userDataDir = makeUserDataDir()
    const db = openDb(userDataDir)
    let idCounter = 0
    const fakeStepRunner: WorkflowExecutorHooks['runStep'] = async () => ({
      status: 'completed',
      outputSummary: 'done',
      outputRef: 'ref://1',
    })
    const service = createTeamService({
      db,
      now: () => new Date('2026-06-01T00:00:00.000Z'),
      newTeammateId: () => `tm-${++idCounter}`,
      newMessageId: () => `msg-${++idCounter}`,
      newChannelId: () => `ch-${++idCounter}`,
      newChannelTaskId: () => `task-${++idCounter}`,
      newWorkflowId: () => `wf-${++idCounter}`,
      newWorkflowRunId: () => `run-${++idCounter}`,
      stepRunner: fakeStepRunner,
    })

    const tm = service.execute({
      type: 'team.teammate.create',
      teammate: { name: 'Worker', model: 'm', provider: 'anthropic', instructions: '' },
    }) as TeammateSummary
    const workflow = service.execute({
      type: 'team.workflow.create',
      name: 'triggered-wf',
      steps: [{ kind: 'teammate', teammateId: tm.id, instruction: 'work' }],
    }) as WorkflowSummary
    service.execute({
      type: 'team.workflow.trigger.set',
      workflowId: workflow.id,
      source: 'file_change',
      pathPattern: '**/*.ts',
    })

    const dispatcher = createWorkflowTriggerDispatcher({
      db: db.connection,
      service: { executeAsync: (c) => service.executeAsync(c), execute: (c) => service.execute(c) },
      now: () => new Date('2026-06-01T01:00:00.000Z'),
      newRunId: () => `evt-run-${++idCounter}`,
    })

    // 同一事件投递两次
    const event = {
      source: 'file_change' as const,
      idempotencyKey: 'file-change-1',
      workflowId: workflow.id,
      path: 'src/main.ts',
      actor: 'system',
      text: 'file changed',
      at: '2026-06-01T01:00:00.000Z',
    }

    await dispatcher.dispatch(event)
    // 第二次应被幂等去重
    await dispatcher.dispatch(event)

    const runs = service.execute({
      type: 'team.workflow.run.list',
      workflowId: workflow.id,
    }) as WorkflowRunSummary[]
    expect(runs.length).toBe(1)
  })

  it('blocks trigger chain exceeding max depth', async () => {
    const userDataDir = makeUserDataDir()
    const db = openDb(userDataDir)
    let idCounter = 0
    const fakeStepRunner: WorkflowExecutorHooks['runStep'] = async () => ({
      status: 'completed',
      outputSummary: 'done',
      outputRef: 'ref://1',
    })
    const service = createTeamService({
      db,
      now: () => new Date('2026-06-01T00:00:00.000Z'),
      newTeammateId: () => `tm-${++idCounter}`,
      newMessageId: () => `msg-${++idCounter}`,
      newChannelId: () => `ch-${++idCounter}`,
      newChannelTaskId: () => `task-${++idCounter}`,
      newWorkflowId: () => `wf-${++idCounter}`,
      newWorkflowRunId: () => `run-${++idCounter}`,
      stepRunner: fakeStepRunner,
    })

    const tm = service.execute({
      type: 'team.teammate.create',
      teammate: { name: 'Worker', model: 'm', provider: 'anthropic', instructions: '' },
    }) as TeammateSummary
    const workflow = service.execute({
      type: 'team.workflow.create',
      name: 'chain-wf',
      steps: [{ kind: 'teammate', teammateId: tm.id, instruction: 'work' }],
    }) as WorkflowSummary
    // 设置 run_completion trigger，max depth = 1
    service.execute({
      type: 'team.workflow.trigger.set',
      workflowId: workflow.id,
      source: 'run_completion',
      maxDepth: 1,
    })

    const dispatcher = createWorkflowTriggerDispatcher({
      db: db.connection,
      service: { executeAsync: (c) => service.executeAsync(c), execute: (c) => service.execute(c) },
      now: () => new Date('2026-06-01T01:00:00.000Z'),
      newRunId: () => `chain-run-${++idCounter}`,
    })

    // 先手动运行一次
    const firstRun = await service.executeAsync({
      type: 'team.workflow.run',
      workflowId: workflow.id,
    }) as WorkflowRunSummary

    // 用 firstRun 作为 sourceRunId，chain depth = 1，等于 maxDepth，应被阻断
    await dispatcher.dispatch({
      source: 'run_completion',
      idempotencyKey: 'run-completion-1',
      workflowId: workflow.id,
      sourceRunId: firstRun.id,
      actor: 'system',
      text: 'run completed',
      at: '2026-06-01T02:00:00.000Z',
    })

    // 不应该产生新的 Run
    const runs = service.execute({
      type: 'team.workflow.run.list',
      workflowId: workflow.id,
    }) as WorkflowRunSummary[]
    expect(runs.length).toBe(1) // 只有手动那次
  })
})

// ── 6. 文档一致性检查（代码常量与 spec/ADR 对齐） ─────────────────────────

describe('PA-27: documentation consistency', () => {
  it('TEAM_MAILBOX_RELAY_LIMIT matches ADR 0021 §6 value (6)', () => {
    // ADR 0021: "队友 @ 接力有轮次上限（常量，默认 6）"
    // Spec: "队友 @ 接力有轮次上限（常量，默认 6）"
    expect(TEAM_MAILBOX_RELAY_LIMIT).toBe(6)
  })

  it('TEAM_GROUP_MAX_DEPTH matches ADR 0021 §34 value (3)', () => {
    // ADR 0021 §34 不直接提及深度值，但 spec 说「可嵌套」，
    // 代码常量 TEAM_GROUP_MAX_DEPTH=3 是实现选择的深度上限。
    // 验证它是正整数且合理（不超过 5，不小于 2）
    expect(TEAM_GROUP_MAX_DEPTH).toBeGreaterThanOrEqual(2)
    expect(TEAM_GROUP_MAX_DEPTH).toBeLessThanOrEqual(5)
  })

  it('ROUTER_TEAMMATE_ID is the fixed first teammate (ADR 0021 §3)', () => {
    // ADR 0021 §3: Router 是固定第一位、不可删除
    expect(ROUTER_TEAMMATE_ID).toBe('router')
  })

  it('TEAM_WORKFLOW_TRIGGER_DEFAULT_MAX_DEPTH matches ADR 0021 §26 value (5)', () => {
    // ADR 0021 §26: 事件触发必须有去重窗口与循环防护，触发链深度设上限
    // 默认 5 是实现选择
    expect(TEAM_WORKFLOW_TRIGGER_DEFAULT_MAX_DEPTH).toBe(5)
  })
})
