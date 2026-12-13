// @vitest-environment node
/**
 * #167 助手记忆仓储 — essential/searchable 两层制。
 *
 * 覆盖验收：
 *  - 每个队友一份记忆，v20 迁移建表；
 *  - 8 KiB 硬预算：超预算报可读错误，绝不静默截断；
 *  - 中文检索走 LIKE 兜底，结果有界可分页；
 *  - revision 乐观并发与用户保护位。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, TEAM_SCHEMA_VERSION, type TeamDatabase } from '../database'
import { createTeamService, type TeamService } from '../service'
import {
  AGENT_MEMORY_ESSENTIAL_BUDGET_BYTES,
  type AgentMemoryListResult,
  type AgentMemorySummary,
  type TeammateSummary,
} from '@/shared/channels/team'
import {
  bindAgentMemoryDatabase,
  createAgentMemory,
  deleteAgentMemory,
  getTeammateMemoryPrompt,
  listAgentMemories,
  searchAgentMemories,
  serializeEssentialMemories,
  setAgentMemoryInclusion,
  updateAgentMemoryText,
} from '../agentMemories'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-agent-memory-'))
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

function createMemory(
  db: TeamDatabase,
  teammateId: string,
  text: string,
  options: { inclusion?: 'essential' | 'searchable'; origin?: 'manual' | 'automatic' } = {},
): AgentMemorySummary {
  return createAgentMemory(db.connection, {
    teamId: 'team-default',
    teammateId,
    text,
    origin: options.origin ?? 'manual',
    inclusion: options.inclusion ?? 'essential',
    at: '2026-12-13T09:00:00.000Z',
    newId: () => `mem-${++idCounter}`,
  })
}

describe('#167 助手记忆 — 迁移与仓储', () => {
  let db: TeamDatabase
  let service: TeamService
  let teammateId: string

  beforeEach(() => {
    db = makeDatabase()
    service = makeService(db)
    teammateId = createTeammate(service, 'Scout').id
  })

  afterEach(() => {
    bindAgentMemoryDatabase(null)
    while (openDatabases.length > 0) openDatabases.pop()!.close()
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
  })

  it('migrates to v20 with memory and selection tables', () => {
    expect(TEAM_SCHEMA_VERSION).toBeGreaterThanOrEqual(20)
    expect(db.schemaVersion).toBe(TEAM_SCHEMA_VERSION)
    const tables = db.listTables()
    expect(tables).toContain('agent_memories')
    expect(tables).toContain('agent_memory_selection')
  })

  it('stores memories per teammate, not per project directory', () => {
    const other = createTeammate(service, 'Bob').id
    createMemory(db, teammateId, 'deploy goes through staging')
    createMemory(db, other, 'releases need a changelog')

    expect(listAgentMemories(db.connection, teammateId).essential.map(m => m.text))
      .toEqual(['deploy goes through staging'])
    expect(listAgentMemories(db.connection, other).essential.map(m => m.text))
      .toEqual(['releases need a changelog'])
  })

  it('dedupes identical text for the same teammate', () => {
    const first = createMemory(db, teammateId, 'deploy goes through staging')
    const second = createMemory(db, teammateId, 'deploy goes through staging')
    expect(second.id).toBe(first.id)
    expect(listAgentMemories(db.connection, teammateId).usage.essentialCount).toBe(1)
  })

  it('guards content writes with the revision and selection writes with its own revision', () => {
    const memory = createMemory(db, teammateId, 'first fact')
    const updated = updateAgentMemoryText(db.connection, {
      teammateId,
      memoryId: memory.id,
      text: 'second fact',
      expectedRevision: memory.revision,
      at: '2026-12-13T10:00:00.000Z',
    })
    expect(updated.text).toBe('second fact')
    expect(updated.revision).toBe(memory.revision + 1)

    expect(() => updateAgentMemoryText(db.connection, {
      teammateId,
      memoryId: memory.id,
      text: 'stale write',
      expectedRevision: memory.revision,
      at: '2026-12-13T10:00:00.000Z',
    })).toThrow(/memoryRevisionConflict/)

    const selection = setAgentMemoryInclusion(db.connection, {
      teammateId,
      memoryId: memory.id,
      inclusion: 'searchable',
      expectedSelectionRevision: updated.selectionRevision,
      actor: 'user',
      at: '2026-12-13T10:01:00.000Z',
    })
    expect(selection.inclusion).toBe('searchable')
    expect(selection.userControlled).toBe(true)
    expect(selection.selectionRevision).toBe(updated.selectionRevision + 1)
  })

  it('deletes with an optional revision check', () => {
    const memory = createMemory(db, teammateId, 'temporary')
    expect(deleteAgentMemory(db.connection, {
      teammateId,
      memoryId: memory.id,
      expectedRevision: memory.revision + 1,
    })).toBe(false)
    expect(deleteAgentMemory(db.connection, {
      teammateId,
      memoryId: memory.id,
      expectedRevision: memory.revision,
    })).toBe(true)
    expect(listAgentMemories(db.connection, teammateId).usage.essentialCount).toBe(0)
  })

  it('serializes essential memories under the 8 KiB budget', () => {
    createMemory(db, teammateId, 'deploy goes through staging')
    const list = listAgentMemories(db.connection, teammateId)
    const serialized = serializeEssentialMemories(list.essential)
    expect(serialized.overflow).toBe(false)
    expect(serialized.text).toContain('deploy goes through staging')
    expect(serialized.text).toContain('<agent_memories')
    expect(serialized.bytes).toBeLessThanOrEqual(AGENT_MEMORY_ESSENTIAL_BUDGET_BYTES)
  })

  it('reports an explicit readable error instead of truncating over-budget essential memories', () => {
    // 单条上限 4000 字符：用三条拼出 > 8 KiB，验证的是总预算而不是单条长度
    createMemory(db, teammateId, `${'a'.repeat(3_500)}1`)
    createMemory(db, teammateId, `${'b'.repeat(3_500)}2`)
    createMemory(db, teammateId, `${'c'.repeat(3_500)}3`)
    const list = listAgentMemories(db.connection, teammateId)
    expect(list.usage.overflow).toBe(true)

    const serialized = serializeEssentialMemories(list.essential)
    expect(serialized.overflow).toBe(true)
    // 不截断：正文里不会出现半条被砍掉的记忆
    expect(serialized.text).not.toContain('a'.repeat(3_500))
    expect(serialized.text).toMatch(/budget/i)
    expect(serialized.text).toMatch(/searchable|delete/i)
  })

  it('injects the essential block through the module-level database binding', () => {
    createMemory(db, teammateId, 'deploy goes through staging')
    bindAgentMemoryDatabase(db.connection)
    const prompt = getTeammateMemoryPrompt(teammateId)
    expect(prompt).toContain('deploy goes through staging')
    expect(getTeammateMemoryPrompt('tm-missing')).toBe('')
  })

  it('searches Chinese with the LIKE fallback and pages the results', () => {
    createMemory(db, teammateId, '部署走 staging 分支', { inclusion: 'searchable' })
    createMemory(db, teammateId, '发布前要更新 changelog', { inclusion: 'searchable' })
    createMemory(db, teammateId, '回滚先切流量', { inclusion: 'searchable' })

    const first = searchAgentMemories(db.connection, {
      teammateId,
      query: 'a',
      limit: 1,
      offset: 0,
    })
    expect(first.memories).toHaveLength(1)
    expect(first.hasMore).toBe(true)

    const chinese = searchAgentMemories(db.connection, {
      teammateId,
      query: '流量',
      limit: 10,
      offset: 0,
    })
    expect(chinese.memories.map(m => m.text)).toEqual(['回滚先切流量'])

    const capped = searchAgentMemories(db.connection, {
      teammateId,
      query: 'e',
      limit: 999,
      offset: 0,
    })
    expect(capped.memories.length).toBeLessThanOrEqual(50)
  })

  it('exposes memory commands through the team service', () => {
    const created = service.execute({
      type: 'team.memory.remember',
      teammateId,
      text: 'deploy goes through staging',
    }) as AgentMemorySummary
    expect(created.inclusion).toBe('essential')
    expect(created.origin).toBe('manual')

    const listed = service.execute({ type: 'team.memory.list', teammateId }) as AgentMemoryListResult
    expect(listed.usage.essentialCount).toBe(1)

    const toggled = service.execute({
      type: 'team.memory.setInclusion',
      teammateId,
      memoryId: created.id,
      inclusion: 'searchable',
      expectedSelectionRevision: created.selectionRevision,
    }) as AgentMemorySummary
    expect(toggled.inclusion).toBe('searchable')
    expect(toggled.userControlled).toBe(true)

    const forgotten = service.execute({
      type: 'team.memory.forget',
      teammateId,
      memoryId: created.id,
    }) as { deleted: boolean }
    expect(forgotten.deleted).toBe(true)
    expect(listAgentMemories(db.connection, teammateId).usage.essentialCount).toBe(0)
  })

  it('rejects unknown teammates on memory commands', () => {
    expect(() => service.execute({ type: 'team.memory.list', teammateId: 'tm-ghost' }))
      .toThrow(/teammateNotFound/)
  })
})
