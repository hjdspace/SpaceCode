// @vitest-environment node
/**
 * 队友状态主进程写入 + DM 未读读位（#161）。
 *
 * 接缝打在 TeamService 门面：状态只经 observeTeammateStatus 写入（renderer 无命令），
 * 未读从 conversations + conversation_reads 推导，append 后自动广播。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Message } from '@/types'
import type { TeammateSummary, TeamProjectionEvent } from '@/shared/channels/team'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService, type TeamService } from '../service'
import { resetTransientTeammateStatuses } from '../teammates'
import { createTeammateStatusTracker } from '../teammateStatusTracker'
import type { TeammateRouteEvent } from '../teammateStatusTracker'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-status-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return db
}

function makeService(db: TeamDatabase = makeDatabase()): TeamService {
  return createTeamService({
    db,
    now: () => new Date('2026-12-10T10:00:00.000Z'),
  })
}

let messageSeq = 0
function message(role: Message['role'], overrides: Partial<Message> = {}): Message {
  messageSeq += 1
  return {
    id: `m-${messageSeq}`,
    role,
    content: `消息 ${messageSeq}`,
    timestamp: Date.parse('2026-12-10T10:00:00.000Z') + messageSeq,
    ...overrides,
  }
}

const SESSION_ID = '11111111-2222-5333-8444-555555555555'
const SECOND_SESSION_ID = '66666666-7777-5888-8999-aaaaaaaaaaaa'

function createTeammate(service: TeamService, name = 'Scout'): TeammateSummary {
  return service.execute({
    type: 'team.teammate.create',
    teammate: { name, model: 'sonnet' },
  }) as TeammateSummary
}

function appendMessages(
  service: TeamService,
  teammateId: string,
  messages: Message[],
  sessionId = SESSION_ID,
): void {
  service.execute({
    type: 'team.dm.appendMessages',
    sessionId,
    teammateId,
    messages,
  })
}

function statusRow(db: TeamDatabase, teammateId: string): string {
  const row = db.connection
    .prepare('SELECT status FROM teammates WHERE id = ?')
    .get(teammateId) as { status: string } | undefined
  return row?.status ?? 'missing'
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('TeamService.observeTeammateStatus', () => {
  it('attention 进入 waiting，turn-start 进入 working，turn-settled 回到 idle', () => {
    const service = makeService()
    const teammate = createTeammate(service)
    const events: TeamProjectionEvent[] = []
    service.subscribe((event) => events.push(event))
    events.length = 0

    expect(service.observeTeammateStatus({ teammateId: teammate.id, cause: 'attention' })).toBe(true)
    expect(service.state().teammates[0].status).toBe('waiting')
    expect(events).toHaveLength(1)

    // 重复 attention：状态不变，不重复广播
    expect(service.observeTeammateStatus({ teammateId: teammate.id, cause: 'attention' })).toBe(false)
    expect(events).toHaveLength(1)

    expect(service.observeTeammateStatus({ teammateId: teammate.id, cause: 'turn-start' })).toBe(true)
    expect(service.state().teammates[0].status).toBe('working')

    expect(service.observeTeammateStatus({ teammateId: teammate.id, cause: 'turn-settled' })).toBe(true)
    expect(service.state().teammates[0].status).toBe('idle')
  })

  it('失败不会被普通收口抹掉，只有新回合才恢复', () => {
    const service = makeService()
    const teammate = createTeammate(service)

    service.observeTeammateStatus({ teammateId: teammate.id, cause: 'turn-start' })
    service.observeTeammateStatus({ teammateId: teammate.id, cause: 'error' })
    expect(service.state().teammates[0].status).toBe('failed')

    expect(service.observeTeammateStatus({ teammateId: teammate.id, cause: 'turn-settled' })).toBe(false)
    expect(service.state().teammates[0].status).toBe('failed')

    expect(service.observeTeammateStatus({ teammateId: teammate.id, cause: 'turn-start' })).toBe(true)
    expect(service.state().teammates[0].status).toBe('working')
  })

  it('挂起落在残留的工作态上会收敛到 asleep（不会卡在 working）', () => {
    const service = makeService()
    const teammate = createTeammate(service)
    service.observeTeammateStatus({ teammateId: teammate.id, cause: 'turn-start' })

    expect(service.observeTeammateStatus({ teammateId: teammate.id, cause: 'suspended' })).toBe(true)
    expect(service.state().teammates[0].status).toBe('asleep')
  })

  it('归档队友与未知队友不接受状态写入', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const teammate = createTeammate(service)
    service.execute({ type: 'team.teammate.archive', teammateId: teammate.id })

    expect(service.observeTeammateStatus({ teammateId: teammate.id, cause: 'attention' })).toBe(false)
    expect(statusRow(db, teammate.id)).toBe('idle')

    expect(service.observeTeammateStatus({ teammateId: 'tm-missing', cause: 'attention' })).toBe(false)
    expect(service.observeTeammateStatus({ teammateId: '', cause: 'attention' })).toBe(false)
  })

  it('从 DM 会话解析队友归属', () => {
    const service = makeService()
    const teammate = createTeammate(service)

    expect(service.resolveDmTeammate(SESSION_ID)).toBeNull()
    appendMessages(service, teammate.id, [message('user')])
    expect(service.resolveDmTeammate(SESSION_ID)).toBe(teammate.id)
    expect(service.resolveDmTeammate('unknown-session')).toBeNull()
    expect(service.resolveDmTeammate('')).toBeNull()
  })
})

describe('DM 未读读位', () => {
  it('只统计读位之后的 assistant 消息，upsert 不重复计数', () => {
    const service = makeService()
    const teammate = createTeammate(service)
    const user = message('user')
    const first = message('assistant')

    appendMessages(service, teammate.id, [user, first])
    expect(service.state().dmUnread[teammate.id]).toBe(1)

    const second = message('assistant')
    appendMessages(service, teammate.id, [second])
    expect(service.state().dmUnread[teammate.id]).toBe(2)

    // 流式收尾重写同一条消息：仍是 2 条未读
    appendMessages(service, teammate.id, [{ ...second, content: '最终内容' }])
    expect(service.state().dmUnread[teammate.id]).toBe(2)
  })

  it('markRead 清零，markUnread 至少恢复一条未读', () => {
    const service = makeService()
    const teammate = createTeammate(service)
    appendMessages(service, teammate.id, [message('assistant'), message('assistant')])
    expect(service.state().dmUnread[teammate.id]).toBe(2)

    expect(service.execute({ type: 'team.dm.markRead', teammateId: teammate.id }))
      .toEqual({ marked: 1 })
    expect(service.state().dmUnread[teammate.id]).toBeUndefined()

    expect(service.execute({ type: 'team.dm.markUnread', teammateId: teammate.id }))
      .toEqual({ marked: 1 })
    expect(service.state().dmUnread[teammate.id]).toBe(1)

    service.execute({ type: 'team.dm.markRead', teammateId: teammate.id })
    expect(service.state().dmUnread[teammate.id]).toBeUndefined()
  })

  it('新 assistant 消息落库后广播新的未读投影', () => {
    const service = makeService()
    const teammate = createTeammate(service)
    const events: TeamProjectionEvent[] = []
    service.subscribe((event) => events.push(event))
    events.length = 0

    appendMessages(service, teammate.id, [message('assistant')])

    expect(events).toHaveLength(1)
    expect(events[0].dmUnread[teammate.id]).toBe(1)
  })

  it('user 消息不贡献未读；无消息的会话 markRead 是安全空操作', () => {
    const service = makeService()
    const teammate = createTeammate(service)

    expect(service.execute({ type: 'team.dm.markRead', teammateId: teammate.id }))
      .toEqual({ marked: 0 })

    appendMessages(service, teammate.id, [message('user')])
    expect(service.state().dmUnread[teammate.id]).toBeUndefined()
  })

  it('已有未读时 markUnread 不回退读位（避免把多条未读压成一条）', () => {
    const service = makeService()
    const teammate = createTeammate(service)
    appendMessages(service, teammate.id, [message('assistant'), message('assistant')])

    expect(service.execute({ type: 'team.dm.markUnread', teammateId: teammate.id }))
      .toEqual({ marked: 0 })
    expect(service.state().dmUnread[teammate.id]).toBe(2)
  })

  it('同一队友多会话的未读累加，markRead 一次清空全部会话', () => {
    const service = makeService()
    const teammate = createTeammate(service)
    appendMessages(service, teammate.id, [message('assistant')])
    appendMessages(service, teammate.id, [message('assistant'), message('assistant')], SECOND_SESSION_ID)

    expect(service.state().dmUnread[teammate.id]).toBe(3)

    service.execute({ type: 'team.dm.markRead', teammateId: teammate.id })
    expect(service.state().dmUnread[teammate.id]).toBeUndefined()
  })
})

describe('启动期状态重置', () => {
  it('清理上次进程遗留的在飞状态，failed 保留给用户处理', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const working = createTeammate(service, 'Working')
    const failed = createTeammate(service, 'Failed')
    service.observeTeammateStatus({ teammateId: working.id, cause: 'turn-start' })
    service.observeTeammateStatus({ teammateId: failed.id, cause: 'error' })
    expect(statusRow(db, working.id)).toBe('working')
    expect(statusRow(db, failed.id)).toBe('failed')

    resetTransientTeammateStatuses(db.connection)

    expect(statusRow(db, working.id)).toBe('idle')
    expect(statusRow(db, failed.id)).toBe('failed')
  })
})

describe('tracker → service 集成', () => {
  it('整条链路：message_start → working，审批 → waiting，回答 → working，result → idle', () => {
    const service = makeService()
    const teammate = createTeammate(service)
    appendMessages(service, teammate.id, [message('user')])

    let emit: TeammateRouteEvent = () => {}
    createTeammateStatusTracker({
      subscribe: (listener) => {
        emit = listener
        return () => {
          emit = () => {}
        }
      },
      resolveTeammateId: (sessionId) => service.resolveDmTeammate(sessionId),
      applyStatus: (signal) => {
        service.observeTeammateStatus(signal)
      },
    })

    const status = () => service.state().teammates[0].status

    emit(SESSION_ID, 'stream_event', { event: { type: 'message_start' } })
    expect(status()).toBe('working')

    emit(SESSION_ID, 'permission_request', {
      requestId: 'req-1',
      toolUseId: 'tool-1',
      toolName: 'Bash',
    })
    expect(status()).toBe('waiting')

    emit(SESSION_ID, 'tool_result', { tool_use_id: 'tool-1' })
    expect(status()).toBe('working')

    emit(SESSION_ID, 'result', { is_error: false })
    expect(status()).toBe('idle')
  })
})
