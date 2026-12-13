// @vitest-environment node
/**
 * 本地脚本 API 的 SQLite 仓储（#168）：
 * - 每队友开关与配额（默认关闭）
 * - 投递的 24h 幂等（同一 clientMessageId 重放只落一行）
 * - 待处理提问 / 审批的挂起与删除
 *
 * ADR 0022：SQLite 是唯一真相源，主进程单写者。测试直接开真实库，
 * 断言的是仓储行为，不是手抄实现。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import { openTeamDatabase, type TeamDatabase } from '../../team/database'
import {
  deleteAutomationPending,
  deleteAutomationPendingForDelivery,
  findAutomationDelivery,
  findAutomationPending,
  insertAutomationDelivery,
  insertAutomationPending,
  listAutomationPending,
  listEnabledAutomationTeammateIds,
  readAutomationAgentStates,
  recoverAutomationDeliveries,
  resolveAutomationPending,
  updateAutomationDelivery,
  upsertAutomationAgentState,
} from '../store'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-automation-store-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return db
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const AT = '2026-01-01T00:00:00.000Z'

describe('automation settings 仓储', () => {
  it('未配置的队友没有条目；upsert 后读得到，enable 列表只含开启的队友', () => {
    const db = makeDatabase()
    expect(readAutomationAgentStates(db.connection)).toEqual({})

    upsertAutomationAgentState(db.connection, {
      teammateId: 'agent-a',
      enabled: true,
      runsPerHour: 5,
      at: AT,
    })
    upsertAutomationAgentState(db.connection, {
      teammateId: 'agent-b',
      enabled: false,
      at: AT,
    })

    expect(readAutomationAgentStates(db.connection)).toEqual({
      'agent-a': { enabled: true, runsPerHour: 5 },
      'agent-b': { enabled: false, runsPerHour: 30 },
    })
    expect(listEnabledAutomationTeammateIds(db.connection)).toEqual(['agent-a'])
  })
})

describe('automation deliveries 仓储', () => {
  it('同一 clientMessageId 重放返回同一行（created=false），不产生第二条投递', () => {
    const db = makeDatabase()
    const first = insertAutomationDelivery(db.connection, {
      id: 'd-1',
      teamId: 'team',
      teammateId: 'agent-a',
      kind: 'message',
      clientMessageId: 'm-1',
      payload: { content: 'hello' },
      at: AT,
    })
    expect(first.created).toBe(true)

    const replay = insertAutomationDelivery(db.connection, {
      id: 'd-2',
      teamId: 'team',
      teammateId: 'agent-a',
      kind: 'message',
      clientMessageId: 'm-1',
      payload: { content: 'hello again' },
      at: '2026-01-01T00:10:00.000Z',
    })
    expect(replay.created).toBe(false)
    expect(replay.delivery.id).toBe('d-1')
  })

  it('幂等作用域按队友：同一 clientMessageId 给不同队友各记一条', () => {
    const db = makeDatabase()
    const first = insertAutomationDelivery(db.connection, {
      id: 'd-a',
      teamId: 'team',
      teammateId: 'agent-a',
      kind: 'message',
      clientMessageId: 'm-1',
      payload: { content: 'to A' },
      at: AT,
    })
    const second = insertAutomationDelivery(db.connection, {
      id: 'd-b',
      teamId: 'team',
      teammateId: 'agent-b',
      kind: 'message',
      clientMessageId: 'm-1',
      payload: { content: 'to B' },
      at: AT,
    })
    expect(first.created).toBe(true)
    expect(second.created).toBe(true)
    expect(second.delivery.id).toBe('d-b')
  })

  it('超过 24h 的幂等键不再复用（旧行让位给新投递）', () => {
    const db = makeDatabase()
    insertAutomationDelivery(db.connection, {
      id: 'd-old',
      teamId: 'team',
      teammateId: 'agent-a',
      kind: 'message',
      clientMessageId: 'm-1',
      payload: { content: 'old' },
      at: '2026-01-01T00:00:00.000Z',
    })
    const fresh = insertAutomationDelivery(db.connection, {
      id: 'd-new',
      teamId: 'team',
      teammateId: 'agent-a',
      kind: 'message',
      clientMessageId: 'm-1',
      payload: { content: 'new' },
      at: '2026-01-02T00:00:01.000Z',
    })
    expect(fresh.created).toBe(true)
    expect(fresh.delivery.id).toBe('d-new')
    expect(findAutomationDelivery(db.connection, {
      teamId: 'team',
      teammateId: 'agent-a',
      id: 'd-old',
    })).toBeNull()
  })

  it('状态推进写回答案 / 错误 / runId，并按队友作用域查询', () => {
    const db = makeDatabase()
    insertAutomationDelivery(db.connection, {
      id: 'd-1',
      teamId: 'team',
      teammateId: 'agent-a',
      kind: 'message',
      clientMessageId: 'm-1',
      payload: { content: 'hello' },
      at: AT,
    })
    const updated = updateAutomationDelivery(db.connection, {
      id: 'd-1',
      status: 'completed',
      answer: 'world',
      at: '2026-01-01T00:01:00.000Z',
    })
    expect(updated?.status).toBe('completed')
    expect(updated?.answer).toBe('world')

    expect(findAutomationDelivery(db.connection, {
      teamId: 'team',
      teammateId: 'agent-a',
      id: 'd-1',
    })?.answer).toBe('world')
    expect(findAutomationDelivery(db.connection, {
      teamId: 'team',
      teammateId: 'agent-b',
      id: 'd-1',
    })).toBeNull()
  })
})

describe('automation pending 仓储', () => {
  it('挂起 / 列出 / 按 requestId 查 / 按投递批量删除', () => {
    const db = makeDatabase()
    insertAutomationPending(db.connection, {
      requestId: 'r-1',
      teamId: 'team',
      teammateId: 'agent-a',
      deliveryId: 'd-1',
      kind: 'approval',
      toolName: 'Bash',
      input: { command: 'ls' },
      ownerOnly: false,
      at: AT,
    })
    insertAutomationPending(db.connection, {
      requestId: 'r-2',
      teamId: 'team',
      teammateId: 'agent-b',
      deliveryId: 'd-2',
      kind: 'prompt',
      toolName: 'AskUserQuestion',
      input: { question: 'which?' },
      ownerOnly: true,
      at: AT,
    })

    expect(listAutomationPending(db.connection, 'agent-a').map(p => p.requestId)).toEqual(['r-1'])
    expect(findAutomationPending(db.connection, 'r-2')?.ownerOnly).toBe(true)
    expect(findAutomationPending(db.connection, 'r-2')?.input).toEqual({ question: 'which?' })

    deleteAutomationPending(db.connection, 'r-1')
    expect(findAutomationPending(db.connection, 'r-1')).toBeNull()

    expect(deleteAutomationPendingForDelivery(db.connection, 'd-2')).toBe(1)
    expect(findAutomationPending(db.connection, 'r-2')).toBeNull()
  })

  it('应答后保留审计行：写 responded_by / resolved_at，列表不再返回', () => {
    const db = makeDatabase()
    insertAutomationPending(db.connection, {
      requestId: 'r-1',
      teamId: 'team',
      teammateId: 'agent-a',
      deliveryId: 'd-1',
      kind: 'approval',
      toolName: 'Bash',
      input: { command: 'ls' },
      ownerOnly: false,
      at: AT,
    })
    resolveAutomationPending(db.connection, {
      requestId: 'r-1',
      respondedBy: 'automation',
      at: '2026-01-01T00:02:00.000Z',
    })

    expect(listAutomationPending(db.connection, 'agent-a')).toEqual([])
    expect(findAutomationPending(db.connection, 'r-1')).toBeNull()
    const row = db.connection
      .prepare('SELECT responded_by, resolved_at FROM automation_pending WHERE request_id = ?')
      .get('r-1') as { responded_by: string | null; resolved_at: string | null }
    expect(row).toEqual({
      responded_by: 'automation',
      resolved_at: '2026-01-01T00:02:00.000Z',
    })
  })
})

describe('崩溃对账', () => {
  it('启动时把 queued/running/waiting 投递收口为 failed，并清掉挂起项', () => {
    const db = makeDatabase()
    insertAutomationDelivery(db.connection, {
      id: 'd-run',
      teamId: 'team',
      teammateId: 'agent-a',
      kind: 'message',
      clientMessageId: 'm-1',
      payload: { content: 'hi' },
      at: AT,
    })
    updateAutomationDelivery(db.connection, {
      id: 'd-run',
      status: 'running',
      sessionId: 'automation-d-run',
      at: AT,
    })
    insertAutomationDelivery(db.connection, {
      id: 'd-done',
      teamId: 'team',
      teammateId: 'agent-a',
      kind: 'message',
      clientMessageId: 'm-2',
      payload: { content: 'done' },
      at: AT,
    })
    updateAutomationDelivery(db.connection, {
      id: 'd-done',
      status: 'completed',
      answer: 'ok',
      at: AT,
    })
    insertAutomationPending(db.connection, {
      requestId: 'r-1',
      teamId: 'team',
      teammateId: 'agent-a',
      deliveryId: 'd-run',
      kind: 'approval',
      toolName: 'Bash',
      input: {},
      ownerOnly: false,
      at: AT,
    })

    expect(recoverAutomationDeliveries(db.connection, '2026-01-02T00:00:00.000Z')).toBe(1)

    expect(findAutomationDelivery(db.connection, {
      teamId: 'team',
      teammateId: 'agent-a',
      id: 'd-run',
    })).toMatchObject({ status: 'failed', error: 'interrupted' })
    expect(findAutomationDelivery(db.connection, {
      teamId: 'team',
      teammateId: 'agent-a',
      id: 'd-done',
    })?.status).toBe('completed')
    expect(listAutomationPending(db.connection, 'agent-a')).toEqual([])
  })
})
