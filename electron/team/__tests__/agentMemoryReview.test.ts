// @vitest-environment node
/**
 * #167 后台记忆 review — 游标、触发、解析与保护规则。
 *
 * 覆盖验收：
 *  - 只处理上次游标之后的消息；游标跨重启保留，损坏时降级而不是崩溃；
 *  - 解析失败整次放弃并记日志；
 *  - 确认前不写库，取消整批丢弃；
 *  - 用户手写 / 用户改过 inclusion / review 读后被改过的记忆不被覆盖；
 *  - 频道与非常规会话回合不参与 review。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService, type TeamService } from '../service'
import { appendDmMessageRows } from '../dmMessages'
import { teammateDmEngineSessionId } from '../dmSessionId'
import { createAgentMemory, listAgentMemories, setAgentMemoryInclusion, updateAgentMemoryText } from '../agentMemories'
import {
  agentMemoryReviewCursorPath,
  createAgentMemoryReviewService,
  readAgentMemoryReviewCursors,
  writeAgentMemoryReviewCursors,
  type AgentMemoryReviewService,
} from '../agentMemoryReview'
import type { AgentMemoryReviewEvent, TeammateSummary } from '@/shared/channels/team'
import type { Message } from '@/types'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-memory-review-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return db
}

let idCounter = 0
function makeService(db: TeamDatabase): TeamService {
  return createTeamService({
    db,
    now: () => new Date('2026-12-13T09:00:00.000Z'),
    newTeammateId: () => `tm-${++idCounter}`,
    newMessageId: () => `mbx-${++idCounter}`,
  })
}

function createTeammate(service: TeamService, name: string): TeammateSummary {
  return service.execute({
    type: 'team.teammate.create',
    teammate: { name, model: 'm', provider: 'anthropic', instructions: '' },
  }) as TeammateSummary
}

function message(id: string, role: Message['role'], content: string): Message {
  return { id, role, content, timestamp: Date.parse('2026-12-13T09:00:00.000Z') }
}

function seedConversation(
  db: TeamDatabase,
  teammateId: string,
  messages: Message[],
  sessionId: string = teammateDmEngineSessionId(teammateId),
): void {
  appendDmMessageRows(db.connection, {
    sessionId,
    teamId: 'team-default',
    teammateId,
    messages,
    at: '2026-12-13T09:00:00.000Z',
  })
}

describe('#167 后台记忆 review', () => {
  let db: TeamDatabase
  let service: TeamService
  let teammate: TeammateSummary
  let cursorPath: string
  let events: AgentMemoryReviewEvent[]
  let review: AgentMemoryReviewService | null

  beforeEach(() => {
    db = makeDatabase()
    service = makeService(db)
    teammate = createTeammate(service, 'Scout')
    cursorPath = agentMemoryReviewCursorPath(join(tempDirs[tempDirs.length - 1], 'team'))
    events = []
    review = null
  })

  afterEach(() => {
    review?.dispose()
    while (openDatabases.length > 0) openDatabases.pop()!.close()
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
  })

  function makeReview(
    complete: (prompt: { system: string; user: string }) => Promise<string>,
    options: Partial<Parameters<typeof createAgentMemoryReviewService>[0]> = {},
  ): AgentMemoryReviewService {
    review = createAgentMemoryReviewService({
      db,
      cursorPath,
      complete,
      now: () => new Date('2026-12-13T12:00:00.000Z'),
      newReviewId: () => 'rev-1',
      onReviewReady: event => events.push(event),
      logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
      ...options,
    })
    return review
  }

  it('round-trips cursors and degrades a corrupt cursor file to an empty map', () => {
    writeAgentMemoryReviewCursors(cursorPath, { [teammate.id]: 42 })
    expect(existsSync(cursorPath)).toBe(true)
    expect(readAgentMemoryReviewCursors(cursorPath).cursors[teammate.id]).toBe(42)

    writeFileSync(cursorPath, '{not json', 'utf8')
    const warn = vi.fn()
    const degraded = readAgentMemoryReviewCursors(cursorPath, { warn })
    expect(degraded.cursors).toEqual({})
    expect(warn).toHaveBeenCalled()
  })

  it('only reads messages after the cursor and advances it after a review', async () => {
    seedConversation(db, teammate.id, [
      message('m1', 'user', '部署走 staging 分支'),
      message('m2', 'assistant', '记住了'),
    ])
    writeAgentMemoryReviewCursors(cursorPath, { [teammate.id]: 2 })
    expect(readAgentMemoryReviewCursors(cursorPath).cursors[teammate.id]).toBe(2)
    seedConversation(db, teammate.id, [
      message('m3', 'user', '发布前更新 changelog'),
      message('m4', 'assistant', '好的'),
    ])

    const complete = vi.fn(async (_prompt: { system: string; user: string }) => JSON.stringify({
      operations: [{ type: 'add', text: '发布前更新 changelog', inclusion: 'searchable' }],
    }))
    const instance = makeReview(complete)
    await instance.flush(teammate.id)

    expect(complete).toHaveBeenCalledTimes(1)
    expect(complete.mock.calls[0]![0].user).toContain('发布前更新 changelog')
    expect(complete.mock.calls[0]![0].user).not.toContain('部署走 staging 分支')
    expect(readAgentMemoryReviewCursors(cursorPath).cursors[teammate.id]).toBe(4)
    expect(events).toHaveLength(1)
  })

  it('does not write memory before the card is confirmed', async () => {
    seedConversation(db, teammate.id, [
      message('m1', 'user', '部署走 staging 分支'),
      message('m2', 'assistant', '记住了'),
    ])
    const instance = makeReview(async () => JSON.stringify({
      operations: [
        { type: 'add', text: '部署走 staging 分支', inclusion: 'essential' },
      ],
    }))
    await instance.flush(teammate.id)

    expect(listAgentMemories(db.connection, teammate.id).usage.essentialCount).toBe(0)
    expect(events[0]!.operations[0]).toMatchObject({ type: 'add', text: '部署走 staging 分支' })

    const result = instance.apply('rev-1', [events[0]!.operations[0]!.id])
    expect(result.applied).toBe(1)
    expect(listAgentMemories(db.connection, teammate.id).essential.map(m => m.text))
      .toEqual(['部署走 staging 分支'])
  })

  it('discards the whole batch when the user cancels', async () => {
    seedConversation(db, teammate.id, [
      message('m1', 'user', '部署走 staging 分支'),
      message('m2', 'assistant', '记住了'),
    ])
    const instance = makeReview(async () => JSON.stringify({
      operations: [{ type: 'add', text: '部署走 staging 分支' }],
    }))
    await instance.flush(teammate.id)
    expect(instance.discard('rev-1')).toBe(true)
    expect(instance.apply('rev-1', [events[0]!.operations[0]!.id])).toEqual({ applied: 0, skipped: 0 })
    expect(listAgentMemories(db.connection, teammate.id).usage.essentialCount).toBe(0)
  })

  it('abandons the whole review when the model output cannot be parsed', async () => {
    seedConversation(db, teammate.id, [
      message('m1', 'user', '部署走 staging 分支'),
      message('m2', 'assistant', '记住了'),
    ])
    const warn = vi.fn()
    const instance = makeReview(async () => 'not json at all', { logger: { warn, info: vi.fn(), debug: vi.fn() } })
    await instance.flush(teammate.id)

    expect(events).toHaveLength(0)
    expect(warn).toHaveBeenCalled()
    expect(listAgentMemories(db.connection, teammate.id).usage.essentialCount).toBe(0)
  })

  it('never overwrites manual memories or user-controlled inclusion', async () => {
    const manual = createAgentMemory(db.connection, {
      teamId: 'team-default',
      teammateId: teammate.id,
      text: 'user wrote this',
      origin: 'manual',
      inclusion: 'essential',
      at: '2026-12-13T09:00:00.000Z',
      newId: () => 'mem-manual',
    })
    const automatic = createAgentMemory(db.connection, {
      teamId: 'team-default',
      teammateId: teammate.id,
      text: 'auto fact',
      origin: 'automatic',
      inclusion: 'essential',
      at: '2026-12-13T09:00:00.000Z',
      newId: () => 'mem-auto',
    })
    // 用户亲手把这个自动记忆改成 searchable：保护位生效
    const controlled = setUserInclusion(db, teammate.id, automatic.id)

    seedConversation(db, teammate.id, [
      message('m1', 'user', '整理一下'),
      message('m2', 'assistant', '好'),
    ])
    const instance = makeReview(async () => JSON.stringify({
      operations: [
        { type: 'update', memoryId: manual.id, text: 'review overwrote manual' },
        { type: 'forget', memoryId: controlled.id },
      ],
    }))
    await instance.flush(teammate.id)

    const result = instance.apply('rev-1', events[0]!.operations.map(op => op.id))
    expect(result.applied).toBe(0)
    expect(result.skipped).toBe(2)
    const list = listAgentMemories(db.connection, teammate.id)
    expect(list.essential.find(m => m.id === manual.id)?.text).toBe('user wrote this')
    expect(list.searchable.find(m => m.id === controlled.id)).toBeDefined()
  })

  it('skips memories changed while the review model was thinking', async () => {
    const memory = createAgentMemory(db.connection, {
      teamId: 'team-default',
      teammateId: teammate.id,
      text: 'old fact',
      origin: 'automatic',
      inclusion: 'essential',
      at: '2026-12-13T09:00:00.000Z',
      newId: () => 'mem-inflight',
    })
    seedConversation(db, teammate.id, [
      message('m1', 'user', '整理一下'),
      message('m2', 'assistant', '好'),
    ])
    const instance = makeReview(async () => {
      // 模型思考期间用户改了记忆：快照必须发生在调用之前，apply 才能识别
      updateAgentMemoryText(db.connection, {
        teammateId: teammate.id,
        memoryId: memory.id,
        text: 'user changed meanwhile',
        expectedRevision: memory.revision,
        at: '2026-12-13T11:00:00.000Z',
      })
      return JSON.stringify({
        operations: [{ type: 'update', memoryId: memory.id, text: 'review guess' }],
      })
    })
    await instance.flush(teammate.id)

    const result = instance.apply('rev-1', events[0]!.operations.map(op => op.id))
    expect(result).toEqual({ applied: 0, skipped: 1 })
    expect(listAgentMemories(db.connection, teammate.id).essential[0]!.text)
      .toBe('user changed meanwhile')
  })

  it('skips memories that changed after the review read them', async () => {
    const memory = createAgentMemory(db.connection, {
      teamId: 'team-default',
      teammateId: teammate.id,
      text: 'old fact',
      origin: 'automatic',
      inclusion: 'essential',
      at: '2026-12-13T09:00:00.000Z',
      newId: () => 'mem-race',
    })
    seedConversation(db, teammate.id, [
      message('m1', 'user', '整理一下'),
      message('m2', 'assistant', '好'),
    ])
    const instance = makeReview(async () => JSON.stringify({
      operations: [{ type: 'update', memoryId: memory.id, text: 'review guess' }],
    }))
    await instance.flush(teammate.id)

    // review 读完之后又被用户改了
    updateAgentMemoryText(db.connection, {
      teammateId: teammate.id,
      memoryId: memory.id,
      text: 'newer fact',
      expectedRevision: memory.revision,
      at: '2026-12-13T11:00:00.000Z',
    })

    const result = instance.apply('rev-1', events[0]!.operations.map(op => op.id))
    expect(result).toEqual({ applied: 0, skipped: 1 })
    expect(listAgentMemories(db.connection, teammate.id).essential[0]!.text).toBe('newer fact')
  })

  it('ignores channel-scoped sessions', async () => {
    seedConversation(db, teammate.id, [
      message('c1', 'user', '频道里的讨论'),
      message('c2', 'assistant', '收到'),
    ], 'channel-session-1')

    const complete = vi.fn(async () => JSON.stringify({ operations: [] }))
    const instance = makeReview(complete)
    await instance.flush(teammate.id)
    expect(complete).not.toHaveBeenCalled()
    expect(events).toHaveLength(0)
  })

  it('triggers after 20 assistant turns and after 15 minutes idle with at least 3 turns', async () => {
    const messages: Message[] = []
    for (let i = 0; i < 20; i += 1) {
      messages.push(message(`u${i}`, 'user', `question ${i}`))
      messages.push(message(`a${i}`, 'assistant', `answer ${i}`))
    }
    seedConversation(db, teammate.id, messages)

    const complete = vi.fn(async () => JSON.stringify({ operations: [] }))
    const instance = makeReview(complete)

    instance.noteMessagesAppended({
      sessionId: teammateDmEngineSessionId(teammate.id),
      teammateId: teammate.id,
      messages: [messages[messages.length - 1]!],
    })
    await instance.flush(teammate.id)
    expect(complete).toHaveBeenCalledTimes(1)
    instance.dispose()

    // 第二轮：游标之后只剩 3 个回合，空闲定时器到点才触发
    writeAgentMemoryReviewCursors(cursorPath, { [teammate.id]: 34 })
    const second = makeReview(complete, {
      newReviewId: () => 'rev-idle',
      idleMs: 5,
      now: () => new Date('2026-12-13T13:00:00.000Z'),
    })
    second.noteMessagesAppended({
      sessionId: teammateDmEngineSessionId(teammate.id),
      teammateId: teammate.id,
      messages: [message('a-new', 'assistant', 'answer')],
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    await second.flush(teammate.id)
    expect(complete.mock.calls.length).toBeGreaterThanOrEqual(2)
  })
})

function setUserInclusion(
  db: TeamDatabase,
  teammateId: string,
  memoryId: string,
): { id: string } {
  return setAgentMemoryInclusion(db.connection, {
    teammateId,
    memoryId,
    inclusion: 'searchable',
    actor: 'user',
    at: '2026-12-13T10:00:00.000Z',
  })
}
