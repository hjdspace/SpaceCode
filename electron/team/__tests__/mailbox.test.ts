// @vitest-environment node
/**
 * Mailbox 投递、Router 抄送与轮次上限（PA-10 #139）。
 *
 * 只钉门面的外部可观察行为：
 *  - A 发给 B 的消息可送达并持久化，B 能读到；
 *  - expectsReply 的语义在收件侧可区分；
 *  - Router 收到抄送记录（copiedToRouter = true），但不强制中转；
 *  - 超过轮次上限后接力停止并产生 relayBlocked 标记；
 *  - 消息不会创建 Ticket 或扩大权限（无 ticket / assignment 副作用）；
 *  - 标记已读后 readAt 被设置，重复标记幂等。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService } from '../service'
import { TeamDomainError, type TeamErrorCode } from '../errors'
import type {
  TeamMailboxSendResult,
  TeamMailboxMessagePage,
} from '@/shared/channels/team'
import { ROUTER_TEAMMATE_ID, TEAM_MAILBOX_RELAY_LIMIT } from '@/shared/channels/team'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-mailbox-'))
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

let idCounter = 0
function makeService(db: TeamDatabase) {
  return createTeamService({
    db,
    now: () => new Date('2026-12-04T10:00:00.000Z'),
    newMessageId: () => `mbx-${++idCounter}`,
  })
}

function send(
  service: ReturnType<typeof makeService>,
  options: {
    from: string
    to: string
    body?: string
    expectsReply?: boolean
    replyToMessageId?: string | null
  },
): TeamMailboxSendResult {
  return service.execute({
    type: 'team.mailbox.send',
    fromTeammateId: options.from,
    toTeammateId: options.to,
    body: options.body ?? 'hello',
    ...(options.expectsReply !== undefined ? { expectsReply: options.expectsReply } : {}),
    ...(options.replyToMessageId !== undefined ? { replyToMessageId: options.replyToMessageId } : {}),
  }) as TeamMailboxSendResult
}

function loadInbox(
  service: ReturnType<typeof makeService>,
  teammateId: string,
): TeamMailboxMessagePage {
  return service.execute({
    type: 'team.mailbox.load',
    teammateId,
  }) as TeamMailboxMessagePage
}

function markRead(
  service: ReturnType<typeof makeService>,
  teammateId: string,
  messageIds: string[],
): number {
  const result = service.execute({
    type: 'team.mailbox.markRead',
    teammateId,
    messageIds,
  }) as { marked: number }
  return result.marked
}

// ── 测试 ─────────────────────────────────────────────────────────────

describe('team.mailbox.send / team.mailbox.load — PA-10', () => {
  it('creates the mailbox_messages table through migration', () => {
    const db = makeDatabase()
    expect(db.listTables()).toEqual(expect.arrayContaining(['mailbox_messages']))
  })

  it('delivers a message from A to B and B can read it', () => {
    const service = makeService(makeDatabase())

    const result = send(service, { from: 'tm-alice', to: 'tm-bob', body: 'hey Bob' })

    expect(result.message.fromTeammateId).toBe('tm-alice')
    expect(result.message.toTeammateId).toBe('tm-bob')
    expect(result.message.body).toBe('hey Bob')
    expect(result.message.expectsReply).toBe(true)
    expect(result.relayBlocked).toBe(false)

    const inbox = loadInbox(service, 'tm-bob')
    expect(inbox.messages).toHaveLength(1)
    expect(inbox.messages[0]!.body).toBe('hey Bob')
    expect(inbox.messages[0]!.fromTeammateId).toBe('tm-alice')
  })

  it('persists messages across restart (reopen database + new service)', () => {
    const db = makeDatabase()
    const service = makeService(db)
    send(service, { from: 'tm-alice', to: 'tm-bob', body: 'persistent message' })

    // 关库重开
    db.close()
    const dir = tempDirs[tempDirs.length - 1]!
    const db2 = openTeamDatabase({ userDataDir: dir })
    openDatabases.push(db2)
    const service2 = makeService(db2)

    const inbox = loadInbox(service2, 'tm-bob')
    expect(inbox.messages).toHaveLength(1)
    expect(inbox.messages[0]!.body).toBe('persistent message')
  })

  it('distinguishes expectsReply=true (request) from expectsReply=false (update)', () => {
    const service = makeService(makeDatabase())

    send(service, {
      from: 'tm-alice',
      to: 'tm-bob',
      body: 'please review',
      expectsReply: true,
    })
    send(service, {
      from: 'tm-alice',
      to: 'tm-bob',
      body: 'FYI only',
      expectsReply: false,
    })

    const inbox = loadInbox(service, 'tm-bob')
    expect(inbox.messages).toHaveLength(2)
    const request = inbox.messages.find((m) => m.body === 'please review')!
    const update = inbox.messages.find((m) => m.body === 'FYI only')!
    expect(request.expectsReply).toBe(true)
    expect(update.expectsReply).toBe(false)
  })

  it('Router receives a copy (copiedToRouter=true) for messages between teammates', () => {
    const service = makeService(makeDatabase())

    const result = send(service, { from: 'tm-alice', to: 'tm-bob', body: 'team update' })

    expect(result.message.copiedToRouter).toBe(true)
  })

  it('does NOT copy to Router when Router is the recipient', () => {
    const service = makeService(makeDatabase())

    const result = send(service, {
      from: 'tm-alice',
      to: ROUTER_TEAMMATE_ID,
      body: 'hey router',
    })

    expect(result.message.copiedToRouter).toBe(false)
    expect(result.message.toTeammateId).toBe(ROUTER_TEAMMATE_ID)
  })

  it('does NOT copy to Router when Router is the sender', () => {
    const service = makeService(makeDatabase())

    const result = send(service, {
      from: ROUTER_TEAMMATE_ID,
      to: 'tm-bob',
      body: 'router assigning task',
    })

    // Router 发给别人不抄送自己
    expect(result.message.copiedToRouter).toBe(false)
    expect(result.message.fromTeammateId).toBe(ROUTER_TEAMMATE_ID)
  })
})

describe('team.mailbox.send — relay limit', () => {
  it('blocks relay when depth exceeds the limit', () => {
    const service = makeService(makeDatabase())

    // 构建接力链: A → B → A → B → ... 直到超限
    let lastMessageId: string | null = null
    let lastRecipient = 'tm-bob' // A 发给 B
    let lastSender = 'tm-alice'

    for (let i = 0; i <= TEAM_MAILBOX_RELAY_LIMIT; i++) {
      const nextSender = lastRecipient // 上一轮的收件人变成这轮的发件人
      const nextRecipient = lastSender // 上一轮的发件人变成这轮的收件人
      const result = send(service, {
        from: nextSender,
        to: nextRecipient,
        body: `relay ${i}`,
        replyToMessageId: lastMessageId,
      })
      lastMessageId = result.message.id
      lastSender = nextSender
      lastRecipient = nextRecipient

      if (i < TEAM_MAILBOX_RELAY_LIMIT) {
        expect(result.relayBlocked).toBe(false)
      } else {
        // 最后一轮（depth === RELAY_LIMIT）被阻断
        expect(result.relayBlocked).toBe(true)
        expect(result.message.relayDepth).toBe(TEAM_MAILBOX_RELAY_LIMIT)
      }
    }
  })

  it('still persists the blocked message for audit', () => {
    const service = makeService(makeDatabase())

    let lastMessageId: string | null = null
    let lastRecipient = 'tm-bob'
    let lastSender = 'tm-alice'

    for (let i = 0; i <= TEAM_MAILBOX_RELAY_LIMIT; i++) {
      const nextSender = lastRecipient
      const nextRecipient = lastSender
      const result = send(service, {
        from: nextSender,
        to: nextRecipient,
        body: `relay ${i}`,
        replyToMessageId: lastMessageId,
      })
      lastMessageId = result.message.id
      lastSender = nextSender
      lastRecipient = nextRecipient
    }

    // 被阻断的消息仍然在收件箱里可读
    const inbox = loadInbox(service, lastRecipient)
    expect(inbox.messages.length).toBeGreaterThan(0)
    const blocked = inbox.messages.find((m) => m.relayDepth === TEAM_MAILBOX_RELAY_LIMIT)
    expect(blocked).toBeDefined()
    expect(blocked!.body).toBe(`relay ${TEAM_MAILBOX_RELAY_LIMIT}`)
  })

  it('rejects reply to a non-existent message', () => {
    const service = makeService(makeDatabase())

    expectTeamError(
      () =>
        send(service, {
          from: 'tm-alice',
          to: 'tm-bob',
          body: 'reply to nothing',
          replyToMessageId: 'does-not-exist',
        }),
      'invalidMailboxMessage',
    )
  })

  it('rejects reply where the sender is not the original recipient (direction mismatch)', () => {
    const service = makeService(makeDatabase())

    // A → B
    const first = send(service, { from: 'tm-alice', to: 'tm-bob', body: 'first' })

    // C 尝试回复 A→B 的消息（C 不是收件人）
    expectTeamError(
      () =>
        send(service, {
          from: 'tm-charlie',
          to: 'tm-alice',
          body: 'should fail',
          replyToMessageId: first.message.id,
        }),
      'invalidMailboxMessage',
    )
  })

  it('rejects self-message (from === to)', () => {
    const service = makeService(makeDatabase())

    expectTeamError(
      () => send(service, { from: 'tm-alice', to: 'tm-alice', body: 'talking to myself' }),
      'invalidMailboxMessage',
    )
  })
})

describe('team.mailbox.send — input validation', () => {
  it('rejects empty body', () => {
    const service = makeService(makeDatabase())

    expectTeamError(
      () => send(service, { from: 'tm-alice', to: 'tm-bob', body: '' }),
      'invalidMailboxBody',
    )
  })

  it('rejects whitespace-only body', () => {
    const service = makeService(makeDatabase())

    expectTeamError(
      () => send(service, { from: 'tm-alice', to: 'tm-bob', body: '   ' }),
      'invalidMailboxBody',
    )
  })

  it('rejects invalid teammate IDs', () => {
    const service = makeService(makeDatabase())

    expectTeamError(
      () =>
        service.execute({
          type: 'team.mailbox.send',
          fromTeammateId: '',
          toTeammateId: 'tm-bob',
          body: 'hi',
        }),
      'invalidTeammateId',
    )
  })

  it('rejects too many attachments', () => {
    const service = makeService(makeDatabase())
    const tooMany = Array.from({ length: 11 }, (_, i) => ({
      type: 'file',
      ref: `/path/${i}`,
    }))

    expectTeamError(
      () =>
        service.execute({
          type: 'team.mailbox.send',
          fromTeammateId: 'tm-alice',
          toTeammateId: 'tm-bob',
          body: 'hi',
          attachments: tooMany,
        }),
      'invalidMailboxAttachment',
    )
  })

  it('persists attachments and reads them back', () => {
    const service = makeService(makeDatabase())

    const result = service.execute({
      type: 'team.mailbox.send',
      fromTeammateId: 'tm-alice',
      toTeammateId: 'tm-bob',
      body: 'see attached',
      attachments: [
        { type: 'file', ref: '/workspace/report.md' },
        { type: 'image', ref: '/assets/diagram.png' },
      ],
    }) as TeamMailboxSendResult

    expect(result.message.attachments).toEqual([
      { type: 'file', ref: '/workspace/report.md' },
      { type: 'image', ref: '/assets/diagram.png' },
    ])

    const inbox = loadInbox(service, 'tm-bob')
    expect(inbox.messages[0]!.attachments).toEqual([
      { type: 'file', ref: '/workspace/report.md' },
      { type: 'image', ref: '/assets/diagram.png' },
    ])
  })
})

describe('team.mailbox.load — pagination', () => {
  it('returns messages in chronological order with hasMore and oldestSeq', () => {
    const service = makeService(makeDatabase())

    for (let i = 0; i < 5; i++) {
      send(service, { from: 'tm-alice', to: 'tm-bob', body: `msg ${i}` })
    }

    const page = service.execute({
      type: 'team.mailbox.load',
      teammateId: 'tm-bob',
      limit: 3,
    }) as TeamMailboxMessagePage

    expect(page.messages).toHaveLength(3)
    expect(page.hasMore).toBe(true)
    expect(page.messages[0]!.body).toBe('msg 2') // oldest of the page
    expect(page.messages[2]!.body).toBe('msg 4') // newest

    const page2 = service.execute({
      type: 'team.mailbox.load',
      teammateId: 'tm-bob',
      beforeSeq: page.oldestSeq,
      limit: 3,
    }) as TeamMailboxMessagePage

    expect(page2.messages).toHaveLength(2)
    expect(page2.hasMore).toBe(false)
    expect(page2.messages[0]!.body).toBe('msg 0')
    expect(page2.messages[1]!.body).toBe('msg 1')
  })

  it('returns empty page for a teammate with no messages', () => {
    const service = makeService(makeDatabase())

    const page = loadInbox(service, 'tm-nobody')

    expect(page.messages).toEqual([])
    expect(page.hasMore).toBe(false)
    expect(page.oldestSeq).toBeNull()
  })
})

describe('team.mailbox.markRead', () => {
  it('marks unread messages as read', () => {
    const service = makeService(makeDatabase())

    send(service, { from: 'tm-alice', to: 'tm-bob', body: 'msg 1' })
    send(service, { from: 'tm-alice', to: 'tm-bob', body: 'msg 2' })

    const inbox = loadInbox(service, 'tm-bob')
    const ids = inbox.messages.map((m) => m.id)

    const marked = markRead(service, 'tm-bob', ids)
    expect(marked).toBe(2)

    const inbox2 = loadInbox(service, 'tm-bob')
    expect(inbox2.messages.every((m) => m.readAt !== null)).toBe(true)
  })

  it('is idempotent (already-read messages are not re-marked)', () => {
    const service = makeService(makeDatabase())

    send(service, { from: 'tm-alice', to: 'tm-bob', body: 'msg 1' })

    const inbox = loadInbox(service, 'tm-bob')
    const id = inbox.messages[0]!.id

    expect(markRead(service, 'tm-bob', [id])).toBe(1)
    expect(markRead(service, 'tm-bob', [id])).toBe(0)
  })

  it('only marks messages for the specified recipient', () => {
    const service = makeService(makeDatabase())

    send(service, { from: 'tm-alice', to: 'tm-bob', body: 'for Bob' })
    send(service, { from: 'tm-alice', to: 'tm-charlie', body: 'for Charlie' })

    const bobInbox = loadInbox(service, 'tm-bob')
    const bobId = bobInbox.messages[0]!.id

    // Bob 标记自己的消息已读
    expect(markRead(service, 'tm-bob', [bobId])).toBe(1)

    // Charlie 的消息仍未读
    const charlieInbox = loadInbox(service, 'tm-charlie')
    expect(charlieInbox.messages[0]!.readAt).toBeNull()
  })
})

describe('team.mailbox — no ticket or permission side effects', () => {
  it('sending a mailbox message does not create any ticket or assignment', () => {
    const db = makeDatabase()
    const service = makeService(db)

    send(service, { from: 'tm-alice', to: 'tm-bob', body: 'no side effects' })

    const tickets = db.count('tickets')
    const assignments = db.count('assignments')
    expect(tickets).toBe(0)
    expect(assignments).toBe(0)
  })

  it('sending a relay-blocked message does not create any ticket', () => {
    const db = makeDatabase()
    const service = makeService(db)

    let lastMessageId: string | null = null
    let lastRecipient = 'tm-bob'
    let lastSender = 'tm-alice'

    for (let i = 0; i <= TEAM_MAILBOX_RELAY_LIMIT; i++) {
      const nextSender = lastRecipient
      const nextRecipient = lastSender
      const result = send(service, {
        from: nextSender,
        to: nextRecipient,
        body: `relay ${i}`,
        replyToMessageId: lastMessageId,
      })
      lastMessageId = result.message.id
      lastSender = nextSender
      lastRecipient = nextRecipient
    }

    expect(db.count('tickets')).toBe(0)
    expect(db.count('assignments')).toBe(0)
  })
})
