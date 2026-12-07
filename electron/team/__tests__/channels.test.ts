// @vitest-environment node
/**
 * Channel 领域：频道、成员、消息、已读位、归档（PA-17 #146）。
 *
 * 只钉门面的外部可观察行为（与 mailbox.test.ts 同层）：
 *  - 可创建频道并添加/移除 human 与 agent 成员；
 *  - 频道消息持久化，按时间稳定分页（seq 降序取、升序返回）；
 *  - 已读位按成员记录，未读数查询正确；
 *  - 可选绑定目录被持久化并在投影中返回；
 *  - 归档频道不可再发消息，历史仍可读。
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
  ChannelMessagePage,
  ChannelMemberSummary,
  ChannelMarkReadResult,
} from '@/shared/channels/team'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-channels-'))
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

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

// ── 辅助 ─────────────────────────────────────────────────────────────

let channelIdCounter = 0
function makeService(db: TeamDatabase) {
  return createTeamService({
    db,
    now: () => new Date('2026-12-04T10:00:00.000Z'),
    newChannelId: () => `ch-${++channelIdCounter}`,
  })
}

function createChannel(
  service: ReturnType<typeof makeService>,
  options: { name?: string; purpose?: string; directories?: string[]; coordinatorId?: string },
): ChannelSummary {
  return service.execute({
    type: 'team.channel.create',
    name: options.name ?? 'general',
    ...(options.purpose !== undefined ? { purpose: options.purpose } : {}),
    ...(options.directories !== undefined ? { directories: options.directories } : {}),
    ...(options.coordinatorId !== undefined ? { coordinatorId: options.coordinatorId } : {}),
  }) as ChannelSummary
}

function addMember(
  service: ReturnType<typeof makeService>,
  channelId: string,
  memberId: string,
  role: 'human' | 'agent',
): ChannelMemberSummary {
  return service.execute({
    type: 'team.channel.addMember',
    channelId,
    memberId,
    role,
  }) as ChannelMemberSummary
}

function sendMessage(
  service: ReturnType<typeof makeService>,
  channelId: string,
  options: {
    messageId?: string
    authorId?: string
    authorKind?: 'human' | 'agent' | 'coordinator'
    body?: string
    replyToMessageId?: string | null
  },
) {
  return service.execute({
    type: 'team.channel.sendMessage',
    channelId,
    messageId: options.messageId ?? `msg-${Date.now()}-${Math.random()}`,
    authorId: options.authorId ?? 'user',
    authorKind: options.authorKind ?? 'human',
    body: options.body ?? 'hello',
    ...(options.replyToMessageId !== undefined ? { replyToMessageId: options.replyToMessageId } : {}),
  })
}

function loadMessages(
  service: ReturnType<typeof makeService>,
  channelId: string,
  options?: { beforeSeq?: number; limit?: number },
): ChannelMessagePage {
  return service.execute({
    type: 'team.channel.loadMessages',
    channelId,
    ...(options?.beforeSeq !== undefined ? { beforeSeq: options.beforeSeq } : {}),
    ...(options?.limit !== undefined ? { limit: options.limit } : {}),
  }) as ChannelMessagePage
}

// ── 频道创建 ───────────────────────────────────────────────────────────

describe('PA-17 channel.create', () => {
  it('creates a channel with name, purpose and directories', () => {
    const db = makeDatabase()
    const service = makeService(db)

    const channel = createChannel(service, {
      name: 'dev-team',
      purpose: 'Development discussion',
      directories: ['/workspace/src'],
    })

    expect(channel.id).toBeTruthy()
    expect(channel.name).toBe('dev-team')
    expect(channel.purpose).toBe('Development discussion')
    expect(channel.directories).toEqual(['/workspace/src'])
    expect(channel.archivedAt).toBeNull()
    expect(channel.teamId).toBeTruthy()
  })

  it('creates a channel with empty purpose and directories by default', () => {
    const db = makeDatabase()
    const service = makeService(db)

    const channel = createChannel(service, { name: 'general' })

    expect(channel.purpose).toBe('')
    expect(channel.directories).toEqual([])
    expect(channel.coordinatorId).toBeNull()
  })

  it('persists the selected channel coordinator', () => {
    const db = makeDatabase()
    const service = makeService(db)

    const channel = createChannel(service, { name: 'planning', coordinatorId: 'teammate-1' })
    const detail = service.execute({ type: 'team.channel.detail', channelId: channel.id }) as ChannelSummary

    expect(detail.coordinatorId).toBe('teammate-1')
  })

  it('rejects empty name', () => {
    const db = makeDatabase()
    const service = makeService(db)

    expectTeamError(
      () => service.execute({ type: 'team.channel.create', name: '' }),
      'invalidChannelName',
    )
  })

  it('rejects name exceeding max length', () => {
    const db = makeDatabase()
    const service = makeService(db)

    expectTeamError(
      () => service.execute({ type: 'team.channel.create', name: 'x'.repeat(121) }),
      'invalidChannelName',
    )
  })

  it('rejects too many directories', () => {
    const db = makeDatabase()
    const service = makeService(db)

    expectTeamError(
      () => service.execute({
        type: 'team.channel.create',
        name: 'test',
        directories: Array(9).fill('/dir'),
      }),
      'invalidChannelInput',
    )
  })
})

// ── 成员管理 ───────────────────────────────────────────────────────────

describe('PA-17 channel members', () => {
  it('adds human and agent members', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    const human = addMember(service, channel.id, 'user', 'human')
    const agent = addMember(service, channel.id, 'teammate-1', 'agent')

    expect(human.memberId).toBe('user')
    expect(human.role).toBe('human')
    expect(human.channelId).toBe(channel.id)

    expect(agent.memberId).toBe('teammate-1')
    expect(agent.role).toBe('agent')
  })

  it('rejects duplicate member', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    addMember(service, channel.id, 'user', 'human')

    expectTeamError(
      () => addMember(service, channel.id, 'user', 'human'),
      'invalidChannelMember',
    )
  })

  it('removes a member', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    addMember(service, channel.id, 'user', 'human')
    const removed = service.execute({
      type: 'team.channel.removeMember',
      channelId: channel.id,
      memberId: 'user',
    }) as ChannelMemberSummary

    expect(removed.memberId).toBe('user')
  })

  it('rejects removing non-existent member', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    expectTeamError(
      () => service.execute({
        type: 'team.channel.removeMember',
        channelId: channel.id,
        memberId: 'nobody',
      }),
      'invalidChannelMember',
    )
  })

  it('rejects adding member to non-existent channel', () => {
    const db = makeDatabase()
    const service = makeService(db)

    expectTeamError(
      () => addMember(service, 'no-such-channel', 'user', 'human'),
      'channelNotFound',
    )
  })
})

// ── 消息持久化与分页 ───────────────────────────────────────────────────

describe('PA-17 channel messages', () => {
  it('persists messages with stable seq ordering', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    sendMessage(service, channel.id, { messageId: 'm1', body: 'first' })
    sendMessage(service, channel.id, { messageId: 'm2', body: 'second' })
    sendMessage(service, channel.id, { messageId: 'm3', body: 'third' })

    const page = loadMessages(service, channel.id)
    expect(page.messages).toHaveLength(3)
    // 升序返回（旧→新）
    expect(page.messages[0].body).toBe('first')
    expect(page.messages[2].body).toBe('third')
    expect(page.hasMore).toBe(false)
  })

  it('paginates with beforeSeq anchor', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    for (let i = 1; i <= 5; i++) {
      sendMessage(service, channel.id, { messageId: `m${i}`, body: `msg-${i}` })
    }

    // 取最新 2 条
    const page1 = loadMessages(service, channel.id, { limit: 2 })
    expect(page1.messages).toHaveLength(2)
    expect(page1.messages[0].body).toBe('msg-4')
    expect(page1.messages[1].body).toBe('msg-5')
    expect(page1.hasMore).toBe(true)

    // 用 oldestSeq 翻到下一页
    const page2 = loadMessages(service, channel.id, { beforeSeq: page1.oldestSeq!, limit: 2 })
    expect(page2.messages).toHaveLength(2)
    expect(page2.messages[0].body).toBe('msg-2')
    expect(page2.messages[1].body).toBe('msg-3')
    expect(page2.hasMore).toBe(true)

    // 最后一页
    const page3 = loadMessages(service, channel.id, { beforeSeq: page2.oldestSeq!, limit: 2 })
    expect(page3.messages).toHaveLength(1)
    expect(page3.messages[0].body).toBe('msg-1')
    expect(page3.hasMore).toBe(false)
  })

  it('upserts by (channelId, messageId) — same id updates content', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    sendMessage(service, channel.id, { messageId: 'm1', body: 'original' })
    sendMessage(service, channel.id, { messageId: 'm1', body: 'updated' })

    const page = loadMessages(service, channel.id)
    expect(page.messages).toHaveLength(1)
    expect(page.messages[0].body).toBe('updated')
  })

  it('stores replyToMessageId', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    sendMessage(service, channel.id, { messageId: 'm1', body: 'question' })
    sendMessage(service, channel.id, {
      messageId: 'm2',
      body: 'answer',
      replyToMessageId: 'm1',
    })

    const page = loadMessages(service, channel.id)
    expect(page.messages[1].replyToMessageId).toBe('m1')
  })

  it('rejects empty body', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    expectTeamError(
      () => sendMessage(service, channel.id, { body: '' }),
      'invalidChannelMessage',
    )
  })

  it('rejects sending to non-existent channel', () => {
    const db = makeDatabase()
    const service = makeService(db)

    expectTeamError(
      () => sendMessage(service, 'no-such', { body: 'hi' }),
      'channelNotFound',
    )
  })
})

// ── 已读位与未读数 ─────────────────────────────────────────────────────

describe('PA-17 channel reads', () => {
  it('marks read position and computes unread count', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    // 发 3 条消息
    sendMessage(service, channel.id, { messageId: 'm1', body: 'a' })
    sendMessage(service, channel.id, { messageId: 'm2', body: 'b' })
    sendMessage(service, channel.id, { messageId: 'm3', body: 'c' })

    // 标记已读到 seq=1（只读了第 1 条）
    const result = service.execute({
      type: 'team.channel.markRead',
      channelId: channel.id,
      memberId: 'user',
      throughSeq: 1,
    }) as ChannelMarkReadResult

    expect(result.throughSeq).toBe(1)
    // 未读 = seq > 1 的消息数 = 2
    expect(result.unreadCount).toBe(2)
  })

  it('marks all read → unreadCount = 0', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    sendMessage(service, channel.id, { messageId: 'm1', body: 'a' })
    sendMessage(service, channel.id, { messageId: 'm2', body: 'b' })

    const result = service.execute({
      type: 'team.channel.markRead',
      channelId: channel.id,
      memberId: 'user',
      throughSeq: 999,
    }) as ChannelMarkReadResult

    expect(result.unreadCount).toBe(0)
  })

  it('new messages after read increase unread', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    sendMessage(service, channel.id, { messageId: 'm1', body: 'a' })
    service.execute({
      type: 'team.channel.markRead',
      channelId: channel.id,
      memberId: 'user',
      throughSeq: 1,
    })

    sendMessage(service, channel.id, { messageId: 'm2', body: 'b' })

    const result = service.execute({
      type: 'team.channel.markRead',
      channelId: channel.id,
      memberId: 'user',
      throughSeq: 1,
    }) as ChannelMarkReadResult

    expect(result.unreadCount).toBe(1)
  })

  it('markRead is idempotent (same seq → same result)', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    sendMessage(service, channel.id, { messageId: 'm1', body: 'a' })

    const r1 = service.execute({
      type: 'team.channel.markRead',
      channelId: channel.id,
      memberId: 'user',
      throughSeq: 1,
    }) as ChannelMarkReadResult

    const r2 = service.execute({
      type: 'team.channel.markRead',
      channelId: channel.id,
      memberId: 'user',
      throughSeq: 1,
    }) as ChannelMarkReadResult

    expect(r1.unreadCount).toBe(r2.unreadCount)
    expect(r1.throughSeq).toBe(r2.throughSeq)
  })
})

// ── 归档 ───────────────────────────────────────────────────────────────

describe('PA-17 channel archive', () => {
  it('archives a channel; archived channel rejects new messages', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    sendMessage(service, channel.id, { messageId: 'm1', body: 'before archive' })

    const archived = service.execute({
      type: 'team.channel.archive',
      channelId: channel.id,
    }) as ChannelSummary

    expect(archived.archivedAt).not.toBeNull()

    expectTeamError(
      () => sendMessage(service, channel.id, { messageId: 'm2', body: 'after archive' }),
      'channelArchived',
    )
  })

  it('archived channel history is still readable', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    sendMessage(service, channel.id, { messageId: 'm1', body: 'history msg' })

    service.execute({ type: 'team.channel.archive', channelId: channel.id })

    const page = loadMessages(service, channel.id)
    expect(page.messages).toHaveLength(1)
    expect(page.messages[0].body).toBe('history msg')
  })

  it('rejects archiving non-existent channel', () => {
    const db = makeDatabase()
    const service = makeService(db)

    expectTeamError(
      () => service.execute({ type: 'team.channel.archive', channelId: 'no-such' }),
      'channelNotFound',
    )
  })
})

// ── 频道列表与详情 ─────────────────────────────────────────────────────

describe('PA-17 channel list & detail', () => {
  it('lists active channels', () => {
    const db = makeDatabase()
    const service = makeService(db)

    createChannel(service, { name: 'alpha' })
    createChannel(service, { name: 'beta' })

    const list = service.execute({ type: 'team.channel.list' }) as ChannelSummary[]
    expect(list).toHaveLength(2)
    expect(list.map((c) => c.name).sort()).toEqual(['alpha', 'beta'])
  })

  it('lists archived channels when archived=true', () => {
    const db = makeDatabase()
    const service = makeService(db)

    createChannel(service, { name: 'active' })
    const toArchive = createChannel(service, { name: 'to-archive' })

    service.execute({ type: 'team.channel.archive', channelId: toArchive.id })

    const activeList = service.execute({ type: 'team.channel.list' }) as ChannelSummary[]
    expect(activeList).toHaveLength(1)
    expect(activeList[0].name).toBe('active')

    const archivedList = service.execute({ type: 'team.channel.list', archived: true }) as ChannelSummary[]
    expect(archivedList).toHaveLength(1)
    expect(archivedList[0].name).toBe('to-archive')
    expect(archivedList[0].archivedAt).not.toBeNull()
  })

  it('detail returns full channel projection', () => {
    const db = makeDatabase()
    const service = makeService(db)

    const channel = createChannel(service, {
      name: 'dev',
      purpose: 'dev work',
      directories: ['/src', '/docs'],
    })

    const detail = service.execute({
      type: 'team.channel.detail',
      channelId: channel.id,
    }) as ChannelSummary

    expect(detail.id).toBe(channel.id)
    expect(detail.name).toBe('dev')
    expect(detail.purpose).toBe('dev work')
    expect(detail.directories).toEqual(['/src', '/docs'])
  })

  it('detail rejects non-existent channel', () => {
    const db = makeDatabase()
    const service = makeService(db)

    expectTeamError(
      () => service.execute({ type: 'team.channel.detail', channelId: 'no-such' }),
      'channelNotFound',
    )
  })
})

// ── 频道编辑与恢复 ─────────────────────────────────────────────────────

describe('channel update & restore', () => {
  it('patches only the provided fields', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, {
      name: 'dev',
      purpose: 'old purpose',
      directories: ['/src'],
      coordinatorId: 'tm-1',
    })

    const updated = service.execute({
      type: 'team.channel.update',
      channelId: channel.id,
      patch: { name: 'dev-2', instructions: 'Coordinate the release.' },
    }) as ChannelSummary

    expect(updated.name).toBe('dev-2')
    expect(updated.instructions).toBe('Coordinate the release.')
    expect(updated.purpose).toBe('old purpose')
    expect(updated.directories).toEqual(['/src'])
    expect(updated.coordinatorId).toBe('tm-1')
  })

  it('rejects an empty patch', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })

    expectTeamError(
      () => service.execute({ type: 'team.channel.update', channelId: channel.id, patch: {} }),
      'invalidChannelInput',
    )
  })

  it('rejects editing an archived channel', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })
    service.execute({ type: 'team.channel.archive', channelId: channel.id })

    expectTeamError(
      () => service.execute({
        type: 'team.channel.update',
        channelId: channel.id,
        patch: { name: 'renamed' },
      }),
      'channelArchived',
    )
  })

  it('restores an archived channel', () => {
    const db = makeDatabase()
    const service = makeService(db)
    const channel = createChannel(service, { name: 'dev' })
    service.execute({ type: 'team.channel.archive', channelId: channel.id })

    const restored = service.execute({
      type: 'team.channel.unarchive',
      channelId: channel.id,
    }) as ChannelSummary

    expect(restored.archivedAt).toBeNull()
    const active = service.execute({ type: 'team.channel.list' }) as ChannelSummary[]
    expect(active.map((entry) => entry.id)).toContain(channel.id)
  })
})

// ── 数据库迁移验证 ─────────────────────────────────────────────────────

describe('PA-17 channel database schema', () => {
  it('creates channel tables after migration', () => {
    const db = makeDatabase()
    const tables = db.listTables()
    expect(tables).toEqual(expect.arrayContaining([
      'channels',
      'channel_members',
      'channel_messages',
      'channel_reads',
    ]))
  })

  it('schema version is at least 15', () => {
    const db = makeDatabase()
    expect(db.schemaVersion).toBeGreaterThanOrEqual(15)
  })
})
