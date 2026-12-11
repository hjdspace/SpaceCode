// @vitest-environment node
/**
 * 队列启动恢复（#162）：跨 seam 测试 —— 真实开库 + 真实写引擎转录文件，
 * judgeUnresolvedDeliveries 读转录裁决，queueService.reconcile 落地。
 *
 * 验收标准里「一条重启恢复的跨 seam 测试」钉的就是这里：
 *  - 转录证明跑完 → completed；
 *  - 转录只有 user 没有 assistant → 普通消息 requeue（回到队列按序续跑）；
 *  - 插话（priority=now）永不 requeue（打断语义无从恢复）；
 *  - 转录文件不存在 → interrupted，绝不静默重放。
 *
 * 广播依赖 BrowserWindow（Electron 主进程），node 测试环境没有：vi.mock 掉
 * queueService 的广播通道，只钉状态落地 —— 广播路径在 queueIpc.test.ts 单测。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => tmpdir() },
}))

import { openTeamDatabase, type TeamDatabase } from '../database'
import { enqueueDelivery, startDelivery, markDeliveryRunning, loadQueueSnapshot } from '../deliveries'
import { createQueueService } from '../queueService'
import { judgeUnresolvedDeliveries } from '../queueRecovery'
import type { DeliveryPayload } from '@/shared/channels/queue'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const SESSION_ID = '11111111-2222-5333-8444-555555555555'
const WORK_DIR = 'D:\\doc\\AI\\proj'

function payload(overrides: Partial<DeliveryPayload> = {}): DeliveryPayload {
  return { content: '继续', attachments: [], images: [], priority: 'later', ...overrides }
}

/** 在假 userData 下建库；转录写到真实 CLAUDE_CONFIG_DIR 之外 —— 恢复用注入的目录解析。 */
function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-queue-recovery-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return db
}

/** 造一份引擎转录（追加）：user 消息（uuid）之后有无 assistant 回复可自由控制。 */
function writeTranscript(
  projectsRoot: string,
  sessionId: string,
  turnUuid: string,
  options: { withAssistant?: boolean } = {},
): void {
  // projectsRoot 就是引擎 projects/ 目录本身（恢复的 projectsDirOverride 指向它）。
  // 同一会话多条 delivery 的转录写在同一个文件里（引擎按会话追加写）—— 这里同样追加。
  const projectDir = join(projectsRoot, WORK_DIR.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(projectDir, { recursive: true })
  const lines: string[] = [
    JSON.stringify({ type: 'user', uuid: turnUuid, timestamp: '2026-12-11T00:00:01Z', message: { role: 'user', content: '继续' } }),
    // tool_result 也走 user 帧：恢复不得把它误当回复
    JSON.stringify({ type: 'user', uuid: `tool-result-${turnUuid}`, timestamp: '2026-12-11T00:00:02Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
  ]
  if (options.withAssistant !== false) {
    lines.push(JSON.stringify({ type: 'assistant', uuid: `a-${turnUuid}`, timestamp: '2026-12-11T00:00:03Z', message: { role: 'assistant', content: [{ type: 'text', text: '已完成' }] } }))
  }
  writeFileSync(join(projectDir, `${sessionId}.jsonl`), lines.join('\n') + '\n', { flag: 'a', encoding: 'utf-8' })
}

function enqueueCrashed(db: TeamDatabase, id: string, overrides: Partial<DeliveryPayload> = {}): string {
  enqueueDelivery(db.connection, {
    id, sessionId: SESSION_ID, payload: payload(overrides), idempotencyKey: `key-${id}`,
    at: '2026-12-11T00:00:00Z',
  })
  startDelivery(db.connection, id, '2026-12-11T00:00:01Z')
  markDeliveryRunning(db.connection, id, `turn-${id}`, '2026-12-11T00:00:02Z')
  return `turn-${id}`
}

describe('队列启动恢复（重启对账）', () => {
  it('转录证明已完成 → completed；普通未完成消息 → requeue 后回到队首', () => {
    const db = makeDatabase()
    const doneTurn = enqueueCrashed(db, 'd-done')
    const pendingTurn = enqueueCrashed(db, 'd-pending')
    enqueueDelivery(db.connection, {
      id: 'd-waiting', sessionId: SESSION_ID, payload: payload(), idempotencyKey: 'key-w',
      at: '2026-12-11T00:00:03Z',
    })

    const root = mkdtempSync(join(tmpdir(), 'spacecode-claude-projects-'))
    tempDirs.push(root)
    writeTranscript(root, SESSION_ID, doneTurn, { withAssistant: true })
    writeTranscript(root, SESSION_ID, pendingTurn, { withAssistant: false })

    const result = judgeUnresolvedDeliveries(db, { resolveWorkingDirectory: () => WORK_DIR, projectsDirOverride: root })
    const byId = new Map(result.verdicts.map(v => [v.deliveryId, v.verdict]))
    expect(byId.get('d-done')).toBe('completed')
    expect(byId.get('d-pending')).toBe('requeue')

    // 落地：恢复后的队列 = [d-pending（requeue 回队）, d-waiting]
    const service = createQueueService(db)
    service.execute({ type: 'queue.reconcile', verdicts: result.verdicts })
    const items = loadQueueSnapshot(db.connection, SESSION_ID)
    expect(items.map(d => [d.id, d.status])).toEqual([
      ['d-pending', 'queued'],
      ['d-waiting', 'queued'],
    ])
    expect(items.map(d => d.position)).toEqual([1, 2])
  })

  it('插话（priority=now）崩溃后不重放：标 interrupted', () => {
    const db = makeDatabase()
    enqueueCrashed(db, 'd-steer', { priority: 'now' })

    const root = mkdtempSync(join(tmpdir(), 'spacecode-claude-projects-steer-'))
    tempDirs.push(root)
    writeTranscript(root, SESSION_ID, 'turn-d-steer', { withAssistant: false })

    const result = judgeUnresolvedDeliveries(db, { resolveWorkingDirectory: () => WORK_DIR, projectsDirOverride: root })
    expect(result.verdicts).toEqual([{ deliveryId: 'd-steer', verdict: 'interrupted' }])
    const service = createQueueService(db)
    service.execute({ type: 'queue.reconcile', verdicts: result.verdicts })
    // interrupted 是终态：队列快照里消失，不再自动发送
    expect(loadQueueSnapshot(db.connection, SESSION_ID)).toHaveLength(0)
  })

  it('转录文件不存在 → interrupted，绝不静默重放', () => {
    const db = makeDatabase()
    enqueueCrashed(db, 'd-lost')

    const root = mkdtempSync(join(tmpdir(), 'spacecode-claude-projects-lost-'))
    tempDirs.push(root)
    const result = judgeUnresolvedDeliveries(db, { resolveWorkingDirectory: () => 'D:\\doc\\AI\\nowhere', projectsDirOverride: root })
    expect(result.verdicts).toEqual([{ deliveryId: 'd-lost', verdict: 'interrupted' }])
    expect(result.unreconcilable).toBe(0)
  })

  it('workingDirectory 缺失且无 pi 注册表 → interrupted 并计入 unreconcilable', () => {
    const db = makeDatabase()
    enqueueCrashed(db, 'd-nodir')

    const result = judgeUnresolvedDeliveries(db, { resolveWorkingDirectory: () => null })
    expect(result.verdicts).toEqual([{ deliveryId: 'd-nodir', verdict: 'interrupted' }])
    expect(result.unreconcilable).toBe(1)
  })

  it('tool_result user 帧不被当成 assistant 回复（对账不被工具回包骗过）', () => {
    const db = makeDatabase()
    const turnUuid = enqueueCrashed(db, 'd-toolframe')
    const root = mkdtempSync(join(tmpdir(), 'spacecode-claude-projects-tool-'))
    tempDirs.push(root)
    writeTranscript(root, SESSION_ID, turnUuid, { withAssistant: false })

    const result = judgeUnresolvedDeliveries(db, { resolveWorkingDirectory: () => WORK_DIR, projectsDirOverride: root })
    expect(result.verdicts).toEqual([{ deliveryId: 'd-toolframe', verdict: 'requeue' }])
  })
})
