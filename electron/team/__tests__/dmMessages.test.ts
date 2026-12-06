// @vitest-environment node
/**
 * DM 消息落 SQLite（PA-09 #138）：命令进、消息页出。
 *
 * 只钉门面的外部可观察行为：
 *  - 发送后消息立即落库（append 后 count / load 可见）；
 *  - 同一 message id 重复 append 是 upsert：最终内容只落一份（流式收尾）；
 *  - 分页按 seq 稳定：跨页不重复不丢，锚点向旧翻页；
 *  - 重启（重开数据库 + 新服务实例）后消息完整可读；
 *  - 工具卡 / 权限卡所需的渲染字段（toolCalls / toolResults / timelineEvents /
 *    metadata / attachments）经 payload 往返不丢；
 *  - 形态非法的命令得到稳定错误码，未知会话返回空页而不是报错。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, TEAM_MIGRATIONS, type TeamDatabase } from '../database'
import { createTeamService } from '../service'
import { TeamDomainError, type TeamErrorCode } from '../errors'
import type { TeamDmMessagePage } from '@/shared/channels/team'
import type { Message } from '@/types'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-dm-'))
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

let messageSeq = 0
function message(overrides: Partial<Message> = {}): Message {
  messageSeq += 1
  return {
    id: `m-${messageSeq}`,
    role: 'user',
    content: `消息 ${messageSeq}`,
    timestamp: Date.parse('2026-12-04T10:00:00.000Z') + messageSeq,
    ...overrides,
  }
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const SESSION_ID = '11111111-2222-5333-8444-555555555555'
const TEAMMATE_ID = 'tm-scout'

/** execute 的返回值按命令收窄：loadMessages 一律是消息页。 */
function loadPage(
  service: ReturnType<typeof createTeamService>,
  options: { sessionId?: string; beforeSeq?: number; limit?: number } = {},
): TeamDmMessagePage {
  return service.execute({
    type: 'team.dm.loadMessages',
    sessionId: options.sessionId ?? SESSION_ID,
    ...(options.beforeSeq !== undefined ? { beforeSeq: options.beforeSeq } : {}),
    ...(options.limit !== undefined ? { limit: options.limit } : {}),
  }) as TeamDmMessagePage
}

function append(
  service: ReturnType<typeof createTeamService>,
  messages: Message[],
  options: { sessionId?: string; teammateId?: string } = {},
) {
  return service.execute({
    type: 'team.dm.appendMessages',
    sessionId: options.sessionId ?? SESSION_ID,
    teammateId: options.teammateId ?? TEAMMATE_ID,
    messages,
  })
}

describe('team.dm.appendMessages / team.dm.loadMessages', () => {
  it('creates the conversations and messages tables through migration', () => {
    const db = makeDatabase()
    expect(db.listTables()).toEqual(expect.arrayContaining(['conversations', 'messages']))
  })

  it('persists appended messages and loads the latest page back in order', () => {
    const service = createTeamService({ db: makeDatabase() })
    const user = message({ content: '整理一下本周信号' })
    const assistant = message({ role: 'assistant', content: '本周有三条新信号' })

    const result = append(service, [user, assistant])
    expect(result).toEqual({ sessionId: SESSION_ID, count: 2 })

    const page = loadPage(service)
    expect(page.messages.map(m => m.id)).toEqual([user.id, assistant.id])
    expect(page.messages[0]).toEqual(user)
    expect(page.messages[1]).toEqual(assistant)
    expect(page.hasMore).toBe(false)
  })

  it('allows channel-scoped sessions for one teammate and rejects a session id claimed by another teammate', () => {
    const db = makeDatabase()
    const service = createTeamService({ db })
    append(service, [message()])
    expect(db.count('conversations')).toBe(1)

    // 同一会话同队友：追加不新建 conversation
    append(service, [message()])
    expect(db.count('conversations')).toBe(1)

    // 同一队友可以有另一个频道范围会话。
    append(service, [message()], {
      sessionId: '22222222-3333-5444-8555-666666666666',
    })
    expect(db.count('conversations')).toBe(2)

    // 同一会话 id 换队友：拒绝。
    expectTeamError(
      () => append(service, [message()], { teammateId: 'tm-other' }),
      'invalidCommand',
    )
  })

  it('migrates existing DM rows and allows additional channel sessions for the same teammate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-dm-migration-'))
    tempDirs.push(dir)
    const oldDatabase = openTeamDatabase({
      userDataDir: dir,
      migrations: TEAM_MIGRATIONS.slice(0, 14),
    })
    const oldService = createTeamService({ db: oldDatabase })
    const previousSessionId = '33333333-4444-5555-8666-777777777777'
    append(oldService, [message({ content: 'Existing DM history' })], { sessionId: previousSessionId })
    oldDatabase.close()

    const upgradedDatabase = openTeamDatabase({ userDataDir: dir })
    openDatabases.push(upgradedDatabase)
    const upgradedService = createTeamService({ db: upgradedDatabase })
    const channelSessionId = '44444444-5555-5666-8777-888888888888'
    append(upgradedService, [message({ content: 'Channel reply' })], { sessionId: channelSessionId })

    expect(loadPage(upgradedService, { sessionId: previousSessionId }).messages[0]?.content)
      .toBe('Existing DM history')
    expect(loadPage(upgradedService, { sessionId: channelSessionId }).messages[0]?.content)
      .toBe('Channel reply')
    expect(upgradedDatabase.count('conversations')).toBe(2)
  })

  it('upserts by message id: re-appending the same assistant message stores the final content exactly once', () => {
    const db = makeDatabase()
    const service = createTeamService({ db })
    const user = message()
    // 流式过程中的中间态先落一份（崩溃兜底），收尾后用最终内容再落一次
    const assistantId = 'm-assistant-final'
    append(service, [user, { ...message(), id: assistantId, role: 'assistant', content: '部分' }])

    append(service, [
      { ...message(), id: assistantId, role: 'assistant', content: '最终回答' },
    ])

    expect(db.count('messages')).toBe(2)
    const page = loadPage(service)
    expect(page.messages.find(m => m.id === assistantId)?.content).toBe('最终回答')
    expect(page.messages.map(m => m.id)).toEqual([user.id, assistantId])
  })

  it('pages history by seq anchor: no duplicates and no losses across pages', () => {
    const service = createTeamService({ db: makeDatabase() })
    const all: Message[] = []
    for (let i = 0; i < 120; i++) {
      all.push(message({ content: `消息 ${i}` }))
    }
    // 分批落库（每回合 flush 的自然形态）
    for (let i = 0; i < all.length; i += 30) {
      append(service, all.slice(i, i + 30))
    }

    const first = loadPage(service)
    expect(first.messages).toHaveLength(50)
    expect(first.hasMore).toBe(true)
    // 最新一页 = 最后 50 条，按 seq 升序
    expect(first.messages.map(m => m.id)).toEqual(all.slice(70).map(m => m.id))

    const second = loadPage(service, { beforeSeq: first.oldestSeq! })
    expect(second.messages).toHaveLength(50)
    expect(second.hasMore).toBe(true)
    expect(second.messages.map(m => m.id)).toEqual(all.slice(20, 70).map(m => m.id))

    const third = loadPage(service, { beforeSeq: second.oldestSeq! })
    expect(third.messages.map(m => m.id)).toEqual(all.slice(0, 20).map(m => m.id))
    expect(third.hasMore).toBe(false)

    // 跨页合并：不重复不丢
    const combined = [...third.messages, ...second.messages, ...first.messages]
    expect(combined.map(m => m.id)).toEqual(all.map(m => m.id))
  })

  it('returns an empty page (not an error) for an unknown session', () => {
    const service = createTeamService({ db: makeDatabase() })
    const page = loadPage(service, { sessionId: '99999999-9999-5999-8999-999999999999' })
    expect(page.messages).toEqual([])
    expect(page.hasMore).toBe(false)
    expect(page.oldestSeq).toBeNull()
  })

  it('survives a restart: a fresh service on the reopened database reads the full history', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-dm-restart-'))
    tempDirs.push(dir)
    const messages = [message(), message({ role: 'assistant' }), message()]
    {
      const db = openTeamDatabase({ userDataDir: dir })
      const service = createTeamService({ db })
      append(service, messages)
      db.close()
    }
    {
      const db = openTeamDatabase({ userDataDir: dir })
      const service = createTeamService({ db })
      const page = loadPage(service)
      expect(page.messages).toEqual(messages)
      db.close()
    }
  })

  it('round-trips the rendering fields needed by tool and permission cards', () => {
    const service = createTeamService({ db: makeDatabase() })
    const rich = message({
      role: 'assistant',
      content: '运行了工具',
      reasoning: { content: '先看文件', startTime: 1, endTime: 2 },
      toolCalls: [
        {
          id: 'tool-1',
          name: 'Read',
          input: { file_path: 'D:/repo/a.ts' },
          output: 'file body',
          status: 'pending',
          isInteractive: true,
        },
      ],
      toolResults: [{ id: 'tool-1', output: 'file body' }],
      timelineEvents: [
        { id: 'tl-1', type: 'tool_call', timestamp: 1, status: 'pending', toolCallId: 'tool-1' },
      ],
      metadata: {
        model: 'sonnet',
        duration: 1234,
        inputTokens: 10,
        outputTokens: 20,
        artifacts: [{ name: 'a.ts', path: 'D:/repo/a.ts', ext: 'ts', size: 1, mtime: 2 }],
      },
      attachments: [{ name: 'notes.txt', path: 'D:/repo/notes.txt', isFolder: false }],
    })

    append(service, [rich])
    const page = loadPage(service)
    expect(page.messages[0]).toEqual(rich)
  })

  it('rejects malformed commands with stable error codes', () => {
    const service = createTeamService({ db: makeDatabase() })

    expectTeamError(() => service.execute({ type: 'team.dm.appendMessages' }), 'invalidCommand')
    expectTeamError(
      () => service.execute({ type: 'team.dm.appendMessages', sessionId: '', teammateId: TEAMMATE_ID, messages: [message()] }),
      'invalidCommand',
    )
    expectTeamError(
      () => service.execute({ type: 'team.dm.appendMessages', sessionId: SESSION_ID, teammateId: '', messages: [message()] }),
      'invalidTeammateId',
    )
    expectTeamError(
      () => service.execute({ type: 'team.dm.appendMessages', sessionId: SESSION_ID, teammateId: TEAMMATE_ID, messages: [] }),
      'invalidCommand',
    )
    expectTeamError(
      () => service.execute({ type: 'team.dm.appendMessages', sessionId: SESSION_ID, teammateId: TEAMMATE_ID, messages: 'nope' as unknown as Message[] }),
      'invalidCommand',
    )
    expectTeamError(
      () => service.execute({
        type: 'team.dm.appendMessages',
        sessionId: SESSION_ID,
        teammateId: TEAMMATE_ID,
        messages: [{ ...message(), id: '' }],
      }),
      'invalidCommand',
    )
    expectTeamError(
      () => service.execute({
        type: 'team.dm.appendMessages',
        sessionId: SESSION_ID,
        teammateId: TEAMMATE_ID,
        messages: [{ ...message(), role: 'tool' as unknown as Message['role'] }],
      }),
      'invalidCommand',
    )
    // 请求大小校验：单次 batch 超上限拒绝
    expectTeamError(
      () => service.execute({
        type: 'team.dm.appendMessages',
        sessionId: SESSION_ID,
        teammateId: TEAMMATE_ID,
        messages: Array.from({ length: 201 }, () => message()),
      }),
      'invalidCommand',
    )

    expectTeamError(() => service.execute({ type: 'team.dm.loadMessages' }), 'invalidCommand')
    expectTeamError(
      () => service.execute({ type: 'team.dm.loadMessages', sessionId: '', }),
      'invalidCommand',
    )
    expectTeamError(
      () => service.execute({ type: 'team.dm.loadMessages', sessionId: SESSION_ID, limit: 0 }),
      'invalidCommand',
    )
    expectTeamError(
      () => service.execute({ type: 'team.dm.loadMessages', sessionId: SESSION_ID, beforeSeq: -1 }),
      'invalidCommand',
    )
  })
})
