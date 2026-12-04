// @vitest-environment node
/**
 * 频道任务仓储测试（PA-20 #149）。
 *
 * 验收标准：
 * - 在频道指派任务后，目标队友开始处理且产生任务卡
 * - 人在场的指派不创建 Ticket（path='lightweight', ticketId=null）
 * - 升级 Router 的任务关联 Ticket（path='escalate', ticketId 非 null）
 * - 任务状态变化可通过 updateTaskStatus 更新
 * - listTasks 返回频道内的任务列表
 */
import { describe, expect, it, beforeEach } from 'vitest'
import type Database from 'better-sqlite3'
import DatabaseConstructor from 'better-sqlite3'
import {
  createChannelTaskRow,
  listChannelTaskRows,
  updateChannelTaskStatusRow,
  findChannelTaskRow,
  normalizeTaskTitle,
  normalizeTaskBody,
  normalizeTaskStatus,
} from '../channelTasks'
import { TEAM_MIGRATIONS } from '../schema'
import { createChannelRow } from '../channels'

let db: Database.Database

beforeEach(() => {
  db = new DatabaseConstructor(':memory:')
  for (const migration of TEAM_MIGRATIONS) {
    migration.up(db)
  }
  // Create a default team and channel for tests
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

describe('createChannelTaskRow', () => {
  it('creates a lightweight task with no ticket', () => {
    const task = createChannelTaskRow(db, {
      id: 'task-1',
      channelId: 'ch-1',
      title: 'Review auth module',
      body: 'Please review the auth module for security issues.',
      assignerId: 'local-user',
      assigneeId: 'tm-1',
      status: 'assigned',
      path: 'lightweight',
      ticketId: null,
      sourceMessageId: null,
      at: '2026-12-05T10:00:00.000Z',
    })

    expect(task.id).toBe('task-1')
    expect(task.channelId).toBe('ch-1')
    expect(task.title).toBe('Review auth module')
    expect(task.assigneeId).toBe('tm-1')
    expect(task.status).toBe('assigned')
    expect(task.path).toBe('lightweight')
    expect(task.ticketId).toBeNull()
  })

  it('creates an escalate task with ticketId', () => {
    const task = createChannelTaskRow(db, {
      id: 'task-2',
      channelId: 'ch-1',
      title: 'Fix deployment pipeline',
      body: 'The deployment is broken, needs unattended fix.',
      assignerId: 'local-user',
      assigneeId: 'tm-2',
      status: 'pending',
      path: 'escalate',
      ticketId: 'ticket-abc',
      sourceMessageId: 'msg-5',
      at: '2026-12-05T11:00:00.000Z',
    })

    expect(task.path).toBe('escalate')
    expect(task.ticketId).toBe('ticket-abc')
    expect(task.sourceMessageId).toBe('msg-5')
  })
})

describe('listChannelTaskRows', () => {
  it('lists all tasks in a channel', () => {
    createChannelTaskRow(db, {
      id: 'task-1',
      channelId: 'ch-1',
      title: 'Task 1',
      body: 'Body 1',
      assignerId: 'local-user',
      assigneeId: 'tm-1',
      status: 'assigned',
      path: 'lightweight',
      ticketId: null,
      sourceMessageId: null,
      at: '2026-12-05T10:00:00.000Z',
    })
    createChannelTaskRow(db, {
      id: 'task-2',
      channelId: 'ch-1',
      title: 'Task 2',
      body: 'Body 2',
      assignerId: 'local-user',
      assigneeId: 'tm-2',
      status: 'pending',
      path: 'escalate',
      ticketId: 'ticket-1',
      sourceMessageId: null,
      at: '2026-12-05T11:00:00.000Z',
    })

    const tasks = listChannelTaskRows(db, 'ch-1')
    expect(tasks).toHaveLength(2)
    expect(tasks[0].id).toBe('task-1') // ordered by created_at ASC
    expect(tasks[1].id).toBe('task-2')
  })

  it('filters by status when provided', () => {
    createChannelTaskRow(db, {
      id: 'task-1',
      channelId: 'ch-1',
      title: 'Task 1',
      body: 'Body 1',
      assignerId: 'local-user',
      assigneeId: 'tm-1',
      status: 'assigned',
      path: 'lightweight',
      ticketId: null,
      sourceMessageId: null,
      at: '2026-12-05T10:00:00.000Z',
    })
    createChannelTaskRow(db, {
      id: 'task-2',
      channelId: 'ch-1',
      title: 'Task 2',
      body: 'Body 2',
      assignerId: 'local-user',
      assigneeId: 'tm-2',
      status: 'pending',
      path: 'escalate',
      ticketId: 'ticket-1',
      sourceMessageId: null,
      at: '2026-12-05T11:00:00.000Z',
    })

    const pending = listChannelTaskRows(db, 'ch-1', 'pending')
    expect(pending).toHaveLength(1)
    expect(pending[0].id).toBe('task-2')

    const assigned = listChannelTaskRows(db, 'ch-1', 'assigned')
    expect(assigned).toHaveLength(1)
    expect(assigned[0].id).toBe('task-1')
  })

  it('returns empty array for channel with no tasks', () => {
    const tasks = listChannelTaskRows(db, 'ch-1')
    expect(tasks).toEqual([])
  })
})

describe('updateChannelTaskStatusRow', () => {
  it('updates task status', () => {
    createChannelTaskRow(db, {
      id: 'task-1',
      channelId: 'ch-1',
      title: 'Task 1',
      body: 'Body 1',
      assignerId: 'local-user',
      assigneeId: 'tm-1',
      status: 'assigned',
      path: 'lightweight',
      ticketId: null,
      sourceMessageId: null,
      at: '2026-12-05T10:00:00.000Z',
    })

    const updated = updateChannelTaskStatusRow(db, {
      channelId: 'ch-1',
      taskId: 'task-1',
      status: 'completed',
      ticketId: null,
      at: '2026-12-05T12:00:00.000Z',
    })

    expect(updated.status).toBe('completed')
    expect(updated.updatedAt).toBe('2026-12-05T12:00:00.000Z')
  })

  it('updates ticketId when provided', () => {
    createChannelTaskRow(db, {
      id: 'task-1',
      channelId: 'ch-1',
      title: 'Task 1',
      body: 'Body 1',
      assignerId: 'local-user',
      assigneeId: 'tm-1',
      status: 'pending',
      path: 'escalate',
      ticketId: null,
      sourceMessageId: null,
      at: '2026-12-05T10:00:00.000Z',
    })

    const updated = updateChannelTaskStatusRow(db, {
      channelId: 'ch-1',
      taskId: 'task-1',
      status: 'running',
      ticketId: 'ticket-created-123',
      at: '2026-12-05T11:00:00.000Z',
    })

    expect(updated.status).toBe('running')
    expect(updated.ticketId).toBe('ticket-created-123')
  })
})

describe('findChannelTaskRow', () => {
  it('finds an existing task', () => {
    createChannelTaskRow(db, {
      id: 'task-1',
      channelId: 'ch-1',
      title: 'Task 1',
      body: 'Body 1',
      assignerId: 'local-user',
      assigneeId: 'tm-1',
      status: 'assigned',
      path: 'lightweight',
      ticketId: null,
      sourceMessageId: null,
      at: '2026-12-05T10:00:00.000Z',
    })

    const task = findChannelTaskRow(db, 'ch-1', 'task-1')
    expect(task).toBeDefined()
    expect(task!.id).toBe('task-1')
  })

  it('returns undefined for non-existent task', () => {
    const task = findChannelTaskRow(db, 'ch-1', 'non-existent')
    expect(task).toBeUndefined()
  })
})

describe('normalize functions', () => {
  it('normalizeTaskTitle accepts valid title', () => {
    expect(normalizeTaskTitle('Review code')).toBe('Review code')
  })

  it('normalizeTaskTitle rejects empty title', () => {
    expect(() => normalizeTaskTitle('')).toThrow()
    expect(() => normalizeTaskTitle('   ')).toThrow()
  })

  it('normalizeTaskTitle rejects overly long title', () => {
    expect(() => normalizeTaskTitle('x'.repeat(201))).toThrow()
  })

  it('normalizeTaskBody accepts valid body', () => {
    expect(normalizeTaskBody('Please review the code')).toBe('Please review the code')
  })

  it('normalizeTaskBody rejects empty body', () => {
    expect(() => normalizeTaskBody('')).toThrow()
  })

  it('normalizeTaskStatus accepts valid statuses', () => {
    expect(normalizeTaskStatus('pending')).toBe('pending')
    expect(normalizeTaskStatus('completed')).toBe('completed')
  })

  it('normalizeTaskStatus rejects invalid status', () => {
    expect(() => normalizeTaskStatus('unknown')).toThrow()
  })
})
