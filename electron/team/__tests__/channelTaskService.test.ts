// @vitest-environment node
/**
 * 频道任务 service 层测试（PA-20 #149）。
 *
 * 验收标准：
 * - 在频道指派任务后，目标队友开始处理且产生任务卡
 * - 人在场的指派不创建 Ticket（path='lightweight', ticketId=null）
 * - 需要后台推进时升级 Router 并创建 Ticket，任务卡可跳转（path='escalate'）
 * - 任务状态变化可通过 updateTaskStatus 更新
 * - 测试覆盖两种授权路径
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService } from '../service'
import { TeamDomainError, type TeamErrorCode } from '../errors'
import type {
  ChannelSummary,
  ChannelTaskSummary,
  TeammateSummary,
} from '@/shared/channels/team'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-task-svc-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return db
}

function expectTeamError(run: () => unknown, code: TeamErrorCode): TeamDomainError {
  try {
    run()
  } catch (err) {
    expect(err).toBeInstanceOf(TeamDomainError)
    const teamError = err as TeamDomainError
    expect(teamError.code).toBe(code)
    return teamError
  }
  throw new Error(`expected TeamDomainError(${code})`)
}

let taskIdCounter = 0
function makeService(db: TeamDatabase) {
  return createTeamService({
    db,
    now: () => new Date('2026-12-05T10:00:00.000Z'),
    newChannelId: () => 'ch-1',
    newChannelTaskId: () => `task-${++taskIdCounter}`,
  })
}

function createTeammate(
  service: ReturnType<typeof makeService>,
  name: string = 'Alice',
): TeammateSummary {
  return service.execute({
    type: 'team.teammate.create',
    teammate: {
      name,
      model: 'claude-sonnet-4-20250514',
    },
  }) as TeammateSummary
}

function createChannel(
  service: ReturnType<typeof makeService>,
): ChannelSummary {
  return service.execute({
    type: 'team.channel.create',
    name: 'general',
  }) as ChannelSummary
}

describe('assignChannelTask (lightweight path)', () => {
  it('creates a lightweight task with no ticket when teammate is present', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const tm = createTeammate(service)
    const ch = createChannel(service)
    // Add teammate as channel member
    service.execute({
      type: 'team.channel.addMember',
      channelId: ch.id,
      memberId: tm.id,
      role: 'agent',
    })

    const result = service.execute({
      type: 'team.channel.assignTask',
      channelId: ch.id,
      title: 'Review auth',
      body: 'Please review the auth module',
      assignerId: 'local-user',
      assigneeId: tm.id,
      escalateToRouter: false,
    }) as ChannelTaskSummary

    expect(result.channelId).toBe(ch.id)
    expect(result.title).toBe('Review auth')
    expect(result.assigneeId).toBe(tm.id)
    expect(result.path).toBe('lightweight')
    expect(result.ticketId).toBeNull()
    expect(result.status).toBe('assigned')
  })

  it('does not create a ticket for lightweight path', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const tm = createTeammate(service)
    const ch = createChannel(service)
    service.execute({
      type: 'team.channel.addMember',
      channelId: ch.id,
      memberId: tm.id,
      role: 'agent',
    })

    const task = service.execute({
      type: 'team.channel.assignTask',
      channelId: ch.id,
      title: 'Quick fix',
      body: 'Fix the typo',
      assignerId: 'local-user',
      assigneeId: tm.id,
    }) as ChannelTaskSummary

    expect(task.ticketId).toBeNull()
    expect(task.path).toBe('lightweight')
  })
})

describe('assignChannelTask (escalate path)', () => {
  it('creates an escalate task when escalateToRouter is true', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const tm = createTeammate(service)
    const ch = createChannel(service)
    service.execute({
      type: 'team.channel.addMember',
      channelId: ch.id,
      memberId: tm.id,
      role: 'agent',
    })

    const result = service.execute({
      type: 'team.channel.assignTask',
      channelId: ch.id,
      title: 'Fix deployment',
      body: 'The deployment pipeline is broken',
      assignerId: 'local-user',
      assigneeId: tm.id,
      escalateToRouter: true,
    }) as ChannelTaskSummary

    expect(result.path).toBe('escalate')
    expect(result.status).toBe('pending')
    expect(result.ticketId).toBeNull() // ticketId is null initially
  })

  it('allows assigning to Router directly', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const ch = createChannel(service)

    const result = service.execute({
      type: 'team.channel.assignTask',
      channelId: ch.id,
      title: 'Route this',
      body: 'Please route this to the right person',
      assignerId: 'local-user',
      assigneeId: 'router',
      escalateToRouter: true,
    }) as ChannelTaskSummary

    expect(result.assigneeId).toBe('router')
    expect(result.path).toBe('escalate')
  })
})

describe('listChannelTasks', () => {
  it('lists tasks in a channel', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const tm = createTeammate(service)
    const ch = createChannel(service)
    service.execute({
      type: 'team.channel.addMember',
      channelId: ch.id,
      memberId: tm.id,
      role: 'agent',
    })

    service.execute({
      type: 'team.channel.assignTask',
      channelId: ch.id,
      title: 'Task A',
      body: 'Body A',
      assignerId: 'local-user',
      assigneeId: tm.id,
    })
    service.execute({
      type: 'team.channel.assignTask',
      channelId: ch.id,
      title: 'Task B',
      body: 'Body B',
      assignerId: 'local-user',
      assigneeId: tm.id,
      escalateToRouter: true,
    })

    const tasks = service.execute({
      type: 'team.channel.listTasks',
      channelId: ch.id,
    }) as ChannelTaskSummary[]

    expect(tasks).toHaveLength(2)
  })

  it('filters by status', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const tm = createTeammate(service)
    const ch = createChannel(service)
    service.execute({
      type: 'team.channel.addMember',
      channelId: ch.id,
      memberId: tm.id,
      role: 'agent',
    })

    service.execute({
      type: 'team.channel.assignTask',
      channelId: ch.id,
      title: 'Light task',
      body: 'Body',
      assignerId: 'local-user',
      assigneeId: tm.id,
    })
    service.execute({
      type: 'team.channel.assignTask',
      channelId: ch.id,
      title: 'Escalated task',
      body: 'Body',
      assignerId: 'local-user',
      assigneeId: tm.id,
      escalateToRouter: true,
    })

    const pending = service.execute({
      type: 'team.channel.listTasks',
      channelId: ch.id,
      status: 'pending',
    }) as ChannelTaskSummary[]

    expect(pending).toHaveLength(1)
    expect(pending[0].title).toBe('Escalated task')

    const assigned = service.execute({
      type: 'team.channel.listTasks',
      channelId: ch.id,
      status: 'assigned',
    }) as ChannelTaskSummary[]

    expect(assigned).toHaveLength(1)
    expect(assigned[0].title).toBe('Light task')
  })
})

describe('updateChannelTaskStatus', () => {
  it('updates task status and ticketId', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const tm = createTeammate(service)
    const ch = createChannel(service)
    service.execute({
      type: 'team.channel.addMember',
      channelId: ch.id,
      memberId: tm.id,
      role: 'agent',
    })

    const task = service.execute({
      type: 'team.channel.assignTask',
      channelId: ch.id,
      title: 'Escalated',
      body: 'Body',
      assignerId: 'local-user',
      assigneeId: tm.id,
      escalateToRouter: true,
    }) as ChannelTaskSummary

    const updated = service.execute({
      type: 'team.channel.updateTaskStatus',
      channelId: ch.id,
      taskId: task.id,
      status: 'running',
      ticketId: 'ticket-xyz',
    }) as ChannelTaskSummary

    expect(updated.status).toBe('running')
    expect(updated.ticketId).toBe('ticket-xyz')
  })

  it('updates status without changing ticketId', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const tm = createTeammate(service)
    const ch = createChannel(service)
    service.execute({
      type: 'team.channel.addMember',
      channelId: ch.id,
      memberId: tm.id,
      role: 'agent',
    })

    const task = service.execute({
      type: 'team.channel.assignTask',
      channelId: ch.id,
      title: 'Light',
      body: 'Body',
      assignerId: 'local-user',
      assigneeId: tm.id,
    }) as ChannelTaskSummary

    const updated = service.execute({
      type: 'team.channel.updateTaskStatus',
      channelId: ch.id,
      taskId: task.id,
      status: 'completed',
    }) as ChannelTaskSummary

    expect(updated.status).toBe('completed')
    expect(updated.ticketId).toBeNull()
  })
})

describe('assignChannelTask (validation)', () => {
  it('rejects assignment to non-existent teammate', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const ch = createChannel(service)

    expectTeamError(
      () =>
        service.execute({
          type: 'team.channel.assignTask',
          channelId: ch.id,
          title: 'Task',
          body: 'Body',
          assignerId: 'local-user',
          assigneeId: 'non-existent-tm',
        }),
      'teammateNotFound',
    )
  })

  it('rejects empty title', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const tm = createTeammate(service)
    const ch = createChannel(service)
    service.execute({
      type: 'team.channel.addMember',
      channelId: ch.id,
      memberId: tm.id,
      role: 'agent',
    })

    expectTeamError(
      () =>
        service.execute({
          type: 'team.channel.assignTask',
          channelId: ch.id,
          title: '',
          body: 'Body',
          assignerId: 'local-user',
          assigneeId: tm.id,
        }),
      'invalidChannelInput',
    )
  })
})
