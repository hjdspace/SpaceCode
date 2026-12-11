// @vitest-environment node
/**
 * Deliveries 仓储（#162）：只钉门面的外部可观察行为。
 *
 *  - 入队后快照可见、按 queued_at FIFO 排序（连发三条按序）；
 *  - 幂等：同 id / 同 idempotency_key 重放只落一行；
 *  - 状态机走满：queued → starting → running → completed/failed/interrupted；
 *  - 取消只影响该条，前后顺序不变；
 *  - 重启（重开数据库 + 新服务实例）后队列完整可读；
 *  - 恢复裁决：completed / interrupted / requeue 各自落对的状态；
 *  - 形态非法的命令得到稳定错误码。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import {
  cancelDelivery,
  enqueueDelivery,
  finishDelivery,
  finishSessionDeliveries,
  loadQueueSnapshot,
  listUnresolvedDeliveries,
  pruneFinishedDeliveries,
  recallDelivery,
  reconcileDelivery,
  restoreInterruptedDeliveries,
  startDelivery,
  markDeliveryRunning,
} from '../deliveries'
import { TeamDomainError, type TeamErrorCode } from '../errors'
import type { DeliveryPayload } from '@/shared/channels/queue'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-deliveries-'))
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

const SESSION_ID = '11111111-2222-5333-8444-555555555555'

function payload(overrides: Partial<DeliveryPayload> = {}): DeliveryPayload {
  return {
    content: '补充一条',
    attachments: [],
    images: [],
    priority: 'later',
    ...overrides,
  }
}

function enqueue(
  db: TeamDatabase,
  id: string,
  at: string,
  overrides: Partial<DeliveryPayload> = {},
  sessionId = SESSION_ID,
) {
  return enqueueDelivery(db.connection, {
    id,
    sessionId,
    payload: payload(overrides),
    idempotencyKey: `key-${id}`,
    at,
  })
}

function snapshot(db: TeamDatabase, sessionId = SESSION_ID) {
  return loadQueueSnapshot(db.connection, sessionId)
}

describe('deliveries 入队与快照', () => {
  it('入队后快照可见，按 queued_at FIFO 排序并派生 position', () => {
    const db = makeDatabase()
    enqueue(db, 'd1', '2026-12-11T00:00:01Z')
    enqueue(db, 'd2', '2026-12-11T00:00:02Z')
    enqueue(db, 'd3', '2026-12-11T00:00:03Z')

    const items = snapshot(db)
    expect(items.map(d => d.id)).toEqual(['d1', 'd2', 'd3'])
    expect(items.map(d => d.position)).toEqual([1, 2, 3])
    expect(items.every(d => d.status === 'queued')).toBe(true)
  })

  it('同一 id 重放只落一行（created=false 回放既有行）', () => {
    const db = makeDatabase()
    const first = enqueue(db, 'd1', '2026-12-11T00:00:01Z')
    expect(first.created).toBe(true)
    const replay = enqueue(db, 'd1', '2026-12-11T00:00:05Z')
    expect(replay.created).toBe(false)
    expect(snapshot(db)).toHaveLength(1)
  })

  it('同 idempotency_key 不同 id 重放也只落一行', () => {
    const db = makeDatabase()
    enqueueDelivery(db.connection, {
      id: 'd-a', sessionId: SESSION_ID, payload: payload(), idempotencyKey: 'same-key',
      at: '2026-12-11T00:00:01Z',
    })
    const replay = enqueueDelivery(db.connection, {
      id: 'd-b', sessionId: SESSION_ID, payload: payload(), idempotencyKey: 'same-key',
      at: '2026-12-11T00:00:02Z',
    })
    expect(replay.created).toBe(false)
    expect(replay.delivery.id).toBe('d-a')
    expect(snapshot(db)).toHaveLength(1)
  })

  it('正文为空 / 超长被稳定拒绝', () => {
    const db = makeDatabase()
    expectTeamError(() => enqueueDelivery(db.connection, {
      id: 'd-empty', sessionId: SESSION_ID, payload: payload({ content: '' }), at: '2026-12-11T00:00:00Z',
    }), 'invalidCommand')
    expectTeamError(() => enqueueDelivery(db.connection, {
      id: 'd-long', sessionId: SESSION_ID, payload: payload({ content: 'x'.repeat(200_001) }), at: '2026-12-11T00:00:00Z',
    }), 'invalidCommand')
    expect(snapshot(db)).toHaveLength(0)
  })

  it('附件只留引用字段，字节不进库', () => {
    const db = makeDatabase()
    enqueue(db, 'd-att', '2026-12-11T00:00:01Z', {
      attachments: [{ name: 'a.txt', path: '/tmp/a.txt', isFolder: false }],
      images: [{ id: 'img-1', name: 'p.png', type: 'image', mimeType: 'image/png', previewUrl: 'data:image/png;base64,XXX' }],
    })
    const [item] = snapshot(db)
    expect(item.payload.attachments).toEqual([{ name: 'a.txt', path: '/tmp/a.txt', isFolder: false }])
    expect(item.payload.images).toEqual([
      { id: 'img-1', name: 'p.png', type: 'image', mimeType: 'image/png', previewUrl: '' },
    ])
    expect(JSON.stringify(item)).not.toContain('base64')
  })

  it('单会话排队上限 50 条：超出稳定拒绝', () => {
    const db = makeDatabase()
    for (let i = 0; i < 50; i++) {
      enqueue(db, `d-${i}`, `2026-12-11T00:00:${String(i % 60).padStart(2, '0')}Z`)
    }
    expectTeamError(() => enqueue(db, 'd-overflow', '2026-12-11T01:00:00Z'), 'invalidCommand')
    expect(snapshot(db)).toHaveLength(50)
  })
})

describe('deliveries 状态机走满', () => {
  it('queued → starting → running → completed 全程推进', () => {
    const db = makeDatabase()
    enqueue(db, 'd-run', '2026-12-11T00:00:01Z')

    expect(startDelivery(db.connection, 'd-run', '2026-12-11T00:00:02Z')?.status).toBe('starting')
    expect(markDeliveryRunning(db.connection, 'd-run', 'engine-uuid-1', '2026-12-11T00:00:03Z')?.status).toBe('running')
    expect(finishDelivery(db.connection, 'd-run', 'completed', null, '2026-12-11T00:00:04Z')?.status).toBe('completed')

    // 终态条目不再出现在队列快照里
    expect(snapshot(db)).toHaveLength(0)
    const row = listUnresolvedDeliveries(db.connection)
    expect(row).toHaveLength(0)
  })

  it('queued 直接 running / 终态是非法转换，抛稳定错误且状态不变', () => {
    const db = makeDatabase()
    enqueue(db, 'd-illegal', '2026-12-11T00:00:01Z')
    expectTeamError(() => markDeliveryRunning(db.connection, 'd-illegal', 'uuid', '2026-12-11T00:00:02Z'), 'invalidCommand')
    expectTeamError(() => finishDelivery(db.connection, 'd-illegal', 'completed', null, '2026-12-11T00:00:02Z'), 'invalidCommand')
    expect(snapshot(db)[0]?.status).toBe('queued')
  })

  it('completed 不能被晚到的 failed 覆盖', () => {
    const db = makeDatabase()
    enqueue(db, 'd-term', '2026-12-11T00:00:01Z')
    startDelivery(db.connection, 'd-term', '2026-12-11T00:00:02Z')
    markDeliveryRunning(db.connection, 'd-term', 'uuid', '2026-12-11T00:00:03Z')
    finishDelivery(db.connection, 'd-term', 'completed', null, '2026-12-11T00:00:04Z')
    expectTeamError(() => finishDelivery(db.connection, 'd-term', 'failed', 'late', '2026-12-11T00:00:05Z'), 'invalidCommand')
  })

  it('取消只影响该条，前后两条顺序不变', () => {
    const db = makeDatabase()
    enqueue(db, 'd-1', '2026-12-11T00:00:01Z')
    enqueue(db, 'd-2', '2026-12-11T00:00:02Z')
    enqueue(db, 'd-3', '2026-12-11T00:00:03Z')

    expect(cancelDelivery(db.connection, 'd-2', '2026-12-11T00:00:04Z')?.status).toBe('cancelled')
    const items = snapshot(db)
    expect(items.map(d => d.id)).toEqual(['d-1', 'd-3'])
    expect(items.map(d => d.position)).toEqual([1, 2])
  })

  it('召回：排队中的条目从队列删除并返回载荷；running 的召回被拒', () => {
    const db = makeDatabase()
    enqueue(db, 'd-recall', '2026-12-11T00:00:01Z', { content: '召回我' })
    enqueue(db, 'd-busy', '2026-12-11T00:00:02Z')
    startDelivery(db.connection, 'd-busy', '2026-12-11T00:00:03Z')

    expect(recallDelivery(db.connection, 'd-recall')?.content).toBe('召回我')
    expect(recallDelivery(db.connection, 'd-recall')).toBeNull()
    expect(recallDelivery(db.connection, 'd-busy')).toBeNull()
    expect(snapshot(db).map(d => d.id)).toEqual(['d-busy'])
  })
})

describe('deliveries 重启恢复', () => {
  it('重开数据库后队列完整可读（重启不丢）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-deliveries-reopen-'))
    tempDirs.push(dir)
    const dbA = openTeamDatabase({ userDataDir: dir })
    enqueueDelivery(dbA.connection, {
      id: 'd-persist', sessionId: SESSION_ID, payload: payload({ content: '存活' }),
      idempotencyKey: 'key-persist', at: '2026-12-11T00:00:01Z',
    })
    startDelivery(dbA.connection, 'd-persist', '2026-12-11T00:00:02Z')
    dbA.close()

    const dbB = openTeamDatabase({ userDataDir: dir })
    openDatabases.push(dbB)
    const items = snapshot(dbB)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ id: 'd-persist', status: 'starting' })
    // starting 也在 unresolved 名单里，等待启动恢复对账
    expect(listUnresolvedDeliveries(dbB.connection).map(d => d.id)).toEqual(['d-persist'])
  })

  it('恢复裁决：转录证明已完成 → completed；未完成普通消息 → requeue；插话 → interrupted', () => {
    const db = makeDatabase()
    enqueue(db, 'd-plain', '2026-12-11T00:00:01Z')
    enqueue(db, 'd-steer', '2026-12-11T00:00:02Z', { priority: 'now' })
    enqueue(db, 'd-third', '2026-12-11T00:00:03Z')
    startDelivery(db.connection, 'd-plain', '2026-12-11T00:00:04Z')
    markDeliveryRunning(db.connection, 'd-plain', 'engine-uuid', '2026-12-11T00:00:05Z')
    startDelivery(db.connection, 'd-steer', '2026-12-11T00:00:06Z')

    expect(reconcileDelivery(db.connection, 'd-plain', 'completed', '2026-12-11T00:00:07Z')?.status).toBe('completed')
    expect(reconcileDelivery(db.connection, 'd-steer', 'interrupted', '2026-12-11T00:00:07Z')?.status).toBe('interrupted')
    // 第三条还排在队里，位置不变
    const items = snapshot(db)
    expect(items.map(d => [d.id, d.status, d.position])).toEqual([
      ['d-third', 'queued', 1],
    ])
    expect(listUnresolvedDeliveries(db.connection)).toHaveLength(0)
  })

  it('requeue 回到队尾按原 queued_at 顺序续跑', () => {
    const db = makeDatabase()
    enqueue(db, 'd-r1', '2026-12-11T00:00:01Z')
    enqueue(db, 'd-r2', '2026-12-11T00:00:02Z')
    startDelivery(db.connection, 'd-r1', '2026-12-11T00:00:03Z')
    markDeliveryRunning(db.connection, 'd-r1', 'uuid', '2026-12-11T00:00:04Z')
    startDelivery(db.connection, 'd-r2', '2026-12-11T00:00:05Z')

    expect(reconcileDelivery(db.connection, 'd-r1', 'requeue', '2026-12-11T00:00:06Z')?.status).toBe('queued')
    expect(reconcileDelivery(db.connection, 'd-r2', 'requeue', '2026-12-11T00:00:06Z')?.status).toBe('queued')
    expect(snapshot(db).map(d => d.id)).toEqual(['d-r1', 'd-r2'])
  })
})

describe('deliveries 收口与修剪', () => {
  it('finishSessionDeliveries 把该会话 running 的条目统一落终态', () => {
    const db = makeDatabase()
    enqueue(db, 'd-f1', '2026-12-11T00:00:01Z')
    enqueue(db, 'd-f2', '2026-12-11T00:00:02Z')
    enqueue(db, 'd-keep', '2026-12-11T00:00:03Z')
    startDelivery(db.connection, 'd-f1', '2026-12-11T00:00:04Z')
    markDeliveryRunning(db.connection, 'd-f1', 'uuid', '2026-12-11T00:00:05Z')
    startDelivery(db.connection, 'd-f2', '2026-12-11T00:00:06Z')

    const updated = finishSessionDeliveries(db.connection, SESSION_ID, 'failed', 'boom', '2026-12-11T00:00:07Z')
    expect(updated.map(d => d.id)).toEqual(['d-f1', 'd-f2'])
    // 排队中的 d-keep 不被收口
    expect(snapshot(db).map(d => d.id)).toEqual(['d-keep'])
  })

  it('restoreInterruptedDeliveries：普通消息拉回队列，插话不回', () => {
    const db = makeDatabase()
    enqueue(db, 'd-ok', '2026-12-11T00:00:01Z')
    enqueue(db, 'd-steer', '2026-12-11T00:00:02Z', { priority: 'now' })
    startDelivery(db.connection, 'd-ok', '2026-12-11T00:00:03Z')
    startDelivery(db.connection, 'd-steer', '2026-12-11T00:00:04Z')
    reconcileDelivery(db.connection, 'd-ok', 'interrupted', '2026-12-11T00:00:05Z')
    reconcileDelivery(db.connection, 'd-steer', 'interrupted', '2026-12-11T00:00:05Z')
    expect(snapshot(db)).toHaveLength(0)

    expect(restoreInterruptedDeliveries(db.connection, SESSION_ID, '2026-12-11T00:00:06Z')).toBe(1)
    const items = snapshot(db)
    expect(items.map(d => d.id)).toEqual(['d-ok'])
    expect(items[0]?.status).toBe('queued')
  })

  it('pruneFinishedDeliveries 每会话只留最近 20 条终态', () => {
    const db = makeDatabase()
    for (let i = 0; i < 30; i++) {
      const id = `d-p${i}`
      enqueue(db, id, `2026-12-11T00:${String(i % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z`)
      startDelivery(db.connection, id, '2026-12-11T01:00:00Z')
      finishDelivery(db.connection, id, 'completed', null, '2026-12-11T01:00:01Z')
    }
    const removed = pruneFinishedDeliveries(db.connection)
    expect(removed).toBe(10)
    const remaining = db.connection
      .prepare("SELECT COUNT(*) AS count FROM deliveries WHERE session_id = ? AND status = 'completed'")
      .get(SESSION_ID) as { count: number }
    expect(remaining.count).toBe(20)
  })
})
