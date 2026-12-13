// @vitest-environment node
/**
 * 频道任务仓储测试（PA-20 #149 / #164）。
 *
 * 验收标准：
 * - 任务带根请求、revision、assignmentCount 落库；
 * - 状态是 queued|running|waiting|paused|completed|failed|cancelled；
 * - 列任务时 queued 任务带排队位置；
 * - v18 迁移把旧的 pending/assigned 折叠进 queued。
 */
import { describe, expect, it, beforeEach } from 'vitest'
import type Database from 'better-sqlite3'
import DatabaseConstructor from 'better-sqlite3'
import {
  countRootRequestAssignments,
  createChannelTaskRow,
  listChannelTaskRows,
  updateChannelTaskStatusRow,
  findChannelTaskRow,
  normalizeTaskTitle,
  normalizeTaskBody,
  normalizeTaskState,
} from '../channelTasks'
import { TEAM_MIGRATIONS } from '../schema'
import { createChannelRow } from '../channels'

let db: Database.Database

beforeEach(() => {
  db = new DatabaseConstructor(':memory:')
  for (const migration of TEAM_MIGRATIONS) {
    migration.up(db)
  }
  db.prepare(
    'INSERT INTO teams(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)',
  ).run('team-1', 'Test Team', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
  createChannelRow(db, {
    id: 'ch-1',
    teamId: 'team-1',
    name: 'general',
    purpose: '',
    directories: [],
    at: '2026-12-01T00:00:00.000Z',
  })
})

function createTask(id: string, state: 'queued' | 'running' | 'completed', createdAt: string) {
  return createChannelTaskRow(db, {
    id,
    channelId: 'ch-1',
    title: `Task ${id}`,
    body: 'Body',
    assignerId: 'local-user',
    assigneeId: 'tm-1',
    state,
    path: 'lightweight',
    ticketId: null,
    requestMessageId: null,
    at: createdAt,
  })
}

describe('createChannelTaskRow', () => {
  it('creates a task with root request metadata', () => {
    const task = createTask('task-1', 'running', '2026-12-05T10:00:00.000Z')

    expect(task.id).toBe('task-1')
    expect(task.state).toBe('running')
    expect(task.rootTaskId).toBe('task-1')
    expect(task.parentTaskId).toBeNull()
    expect(task.revision).toBe(0)
    expect(task.assignmentCount).toBe(1)
    expect(task.archivedAt).toBeNull()
  })
})

describe('listChannelTaskRows', () => {
  it('numbers queued tasks and keeps others without a position', () => {
    createTask('task-2', 'queued', '2026-12-05T10:02:00.000Z')
    createTask('task-1', 'queued', '2026-12-05T10:01:00.000Z')
    createTask('task-3', 'running', '2026-12-05T10:03:00.000Z')

    const tasks = listChannelTaskRows(db, 'ch-1')
    expect(tasks).toHaveLength(3)
    expect(tasks.find((task) => task.id === 'task-1')!.queuedPosition).toBe(1)
    expect(tasks.find((task) => task.id === 'task-2')!.queuedPosition).toBe(2)
    expect(tasks.find((task) => task.id === 'task-3')!.queuedPosition).toBeNull()
  })

  it('filters by state', () => {
    createTask('task-1', 'queued', '2026-12-05T10:00:00.000Z')
    createTask('task-2', 'running', '2026-12-05T10:01:00.000Z')

    expect(listChannelTaskRows(db, 'ch-1', 'queued').map((task) => task.id)).toEqual(['task-1'])
    expect(listChannelTaskRows(db, 'ch-1', 'running').map((task) => task.id)).toEqual(['task-2'])
  })
})

describe('updateChannelTaskStatusRow', () => {
  it('updates state and ticketId', () => {
    createTask('task-1', 'running', '2026-12-05T10:00:00.000Z')

    const updated = updateChannelTaskStatusRow(db, {
      channelId: 'ch-1',
      taskId: 'task-1',
      state: 'completed',
      ticketId: 'ticket-1',
      at: '2026-12-05T12:00:00.000Z',
    })

    expect(updated.state).toBe('completed')
    expect(updated.ticketId).toBe('ticket-1')
    expect(updated.updatedAt).toBe('2026-12-05T12:00:00.000Z')
  })
})

describe('countRootRequestAssignments', () => {
  it('sums assignment counts across the whole root request', () => {
    createChannelTaskRow(db, {
      id: 'task-1',
      channelId: 'ch-1',
      title: 'Root',
      body: 'Body',
      assignerId: 'local-user',
      assigneeId: 'tm-1',
      state: 'queued',
      path: 'lightweight',
      ticketId: null,
      requestMessageId: 'msg-1',
      at: '2026-12-05T10:00:00.000Z',
    })
    createChannelTaskRow(db, {
      id: 'task-2',
      channelId: 'ch-1',
      title: 'Sibling',
      body: 'Body',
      assignerId: 'local-user',
      assigneeId: 'tm-2',
      state: 'queued',
      path: 'lightweight',
      ticketId: null,
      requestMessageId: 'msg-1',
      rootTaskId: 'task-1',
      assignmentCount: 2,
      at: '2026-12-05T10:01:00.000Z',
    })

    expect(countRootRequestAssignments(db, 'task-1')).toBe(3)
  })
})

describe('findChannelTaskRow', () => {
  it('finds an existing task', () => {
    createTask('task-1', 'queued', '2026-12-05T10:00:00.000Z')
    expect(findChannelTaskRow(db, 'ch-1', 'task-1')!.id).toBe('task-1')
    expect(findChannelTaskRow(db, 'ch-1', 'missing')).toBeUndefined()
  })
})

describe('normalize functions', () => {
  it('validates titles and bodies', () => {
    expect(normalizeTaskTitle('Review code')).toBe('Review code')
    expect(() => normalizeTaskTitle('   ')).toThrow()
    expect(() => normalizeTaskTitle('x'.repeat(201))).toThrow()
    expect(normalizeTaskBody('Please review the code')).toBe('Please review the code')
    expect(() => normalizeTaskBody('')).toThrow()
  })

  it('validates states', () => {
    expect(normalizeTaskState('queued')).toBe('queued')
    expect(normalizeTaskState('waiting')).toBe('waiting')
    expect(() => normalizeTaskState('pending')).toThrow()
    expect(() => normalizeTaskState('unknown')).toThrow()
  })
})

describe('migration v18', () => {
  it('folds legacy pending/assigned rows into queued', () => {
    const legacy = new DatabaseConstructor(':memory:')
    for (const migration of TEAM_MIGRATIONS.filter((item) => item.version <= 17)) {
      migration.up(legacy)
    }
    legacy.prepare(
      'INSERT INTO teams(id, name, created_at, updated_at) VALUES (?, ?, ?, ?)',
    ).run('team-1', 'Test Team', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
    createChannelRow(legacy, {
      id: 'ch-1',
      teamId: 'team-1',
      name: 'general',
      purpose: '',
      directories: [],
      at: '2026-12-01T00:00:00.000Z',
    })
    const insert = legacy.prepare(
      `INSERT INTO channel_tasks(id, channel_id, title, body, assigner_id, assignee_id, status, path, ticket_id, source_message_id, created_at, updated_at)
       VALUES (?, 'ch-1', 'title', 'body', 'local-user', 'tm-1', ?, 'lightweight', NULL, 'msg-1', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
    )
    insert.run('task-pending', 'pending')
    insert.run('task-assigned', 'assigned')
    insert.run('task-running', 'running')

    const v18 = TEAM_MIGRATIONS.find((item) => item.version === 18)!
    v18.up(legacy)

    const states = legacy
      .prepare('SELECT id, state, request_message_id, root_task_id FROM channel_tasks ORDER BY id')
      .all() as { id: string; state: string; request_message_id: string; root_task_id: string }[]

    expect(states).toEqual([
      { id: 'task-assigned', state: 'queued', request_message_id: 'msg-1', root_task_id: 'task-assigned' },
      { id: 'task-pending', state: 'queued', request_message_id: 'msg-1', root_task_id: 'task-pending' },
      { id: 'task-running', state: 'running', request_message_id: 'msg-1', root_task_id: 'task-running' },
    ])
    legacy.close()
  })
})
