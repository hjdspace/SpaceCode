// @vitest-environment node
/**
 * Delivery 状态机纯函数单测（#162）。
 *
 * 只钉转换表的对外承诺：
 *  - 每个动作只从它声明的来源状态出发，其余一律 illegal；
 *  - 非法转换绝不携带「改了什么」的信息（kind: 'illegal'）；
 *  - 终态 / cancelled 不再接受任何转换（崩溃重放不可能复活一条已完成的投递）；
 *  - position 是只读派生：按 queued_at 排序数起，终态没有 position。
 */
import { describe, expect, it } from 'vitest'
import {
  decideDeliveryCancelled,
  decideDeliveryRecovery,
  decideDeliveryRunning,
  decideDeliveryStarting,
  decideDeliveryTerminal,
  isDeliveryReplayable,
  isOpenDelivery,
  queuedPositions,
} from '../deliveryState'
import type { DeliveryRecord, QueueDeliveryStatus as DeliveryStatus } from '@/shared/channels/queue'

const ALL_STATUSES: DeliveryStatus[] = [
  'queued',
  'starting',
  'running',
  'completed',
  'failed',
  'interrupted',
  'cancelled',
]

function record(status: DeliveryStatus, queuedAt: string, id = status + queuedAt): DeliveryRecord {
  return {
    id,
    sessionId: 'sess',
    lane: 'main',
    status,
    payload: { content: 'x', attachments: [], images: [], priority: 'later' },
    turnUuid: null,
    queuedAt,
    createdAt: queuedAt,
  }
}

describe('decideDeliveryStarting', () => {
  it('queued → starting，并清空 error', () => {
    const decision = decideDeliveryStarting('queued')
    expect(decision).toEqual({ kind: 'change', status: 'starting', patch: { error: null } })
  })

  it('starting → same（幂等重入）', () => {
    expect(decideDeliveryStarting('starting')).toEqual({ kind: 'same' })
  })

  it('running 与全部终态拒绝再 starting', () => {
    for (const status of ['running', 'completed', 'failed', 'interrupted', 'cancelled'] as const) {
      expect(decideDeliveryStarting(status)).toEqual({ kind: 'illegal' })
    }
  })
})

describe('decideDeliveryRunning', () => {
  it('starting → running 并回填 turnUuid', () => {
    expect(decideDeliveryRunning('starting', 'engine-uuid-1')).toEqual({
      kind: 'change',
      status: 'running',
      patch: { error: null, turnUuid: 'engine-uuid-1' },
    })
  })

  it('running → same（引擎重复受理不回退状态）', () => {
    expect(decideDeliveryRunning('running', null)).toEqual({
      kind: 'change',
      status: 'running',
      patch: { error: null },
    })
  })

  it('queued 直接 running 是非法（必须先 starting）', () => {
    expect(decideDeliveryRunning('queued', 'uuid')).toEqual({ kind: 'illegal' })
  })

  it('终态拒绝复活', () => {
    for (const status of ['completed', 'failed', 'interrupted', 'cancelled'] as const) {
      expect(decideDeliveryRunning(status, 'uuid')).toEqual({ kind: 'illegal' })
    }
  })
})

describe('decideDeliveryTerminal', () => {
  it.each(['completed', 'failed', 'interrupted'] as const)('running → %s 携带 error', (status) => {
    const decision = decideDeliveryTerminal('running', status, 'boom')
    expect(decision).toEqual({ kind: 'change', status, patch: { error: 'boom' } })
  })

  it('completed 清空 error；failed 保留原因', () => {
    const completed = decideDeliveryTerminal('starting', 'completed', null)
    expect(completed).toEqual({ kind: 'change', status: 'completed', patch: { error: null } })
    const failed = decideDeliveryTerminal('running', 'failed', 'boom')
    expect(failed).toEqual({ kind: 'change', status: 'failed', patch: { error: 'boom' } })
  })

  it('queued 不能直接终态（排队中的条目从不「完成」）', () => {
    expect(decideDeliveryTerminal('queued', 'completed', null)).toEqual({ kind: 'illegal' })
  })

  it('终态之间不能互相覆盖（completed → failed 非法）', () => {
    expect(decideDeliveryTerminal('completed', 'failed', 'late error')).toEqual({ kind: 'illegal' })
    expect(decideDeliveryTerminal('cancelled', 'interrupted', null)).toEqual({ kind: 'illegal' })
  })
})

describe('decideDeliveryCancelled', () => {
  it('queued → cancelled', () => {
    expect(decideDeliveryCancelled('queued')).toEqual({
      kind: 'change',
      status: 'cancelled',
      patch: { error: null },
    })
  })

  it('starting / running 不能取消（已在引擎里的不从这里砍）', () => {
    expect(decideDeliveryCancelled('starting')).toEqual({ kind: 'illegal' })
    expect(decideDeliveryCancelled('running')).toEqual({ kind: 'illegal' })
  })
})

describe('decideDeliveryRecovery', () => {
  it('starting / running 由启动恢复裁决；interrupted 只接受 requeue（渲染层恢复）', () => {
    for (const status of ALL_STATUSES) {
      const decision = decideDeliveryRecovery(record(status, '2026-01-01'), 'requeue')
      if (status === 'starting' || status === 'running' || status === 'interrupted') {
        expect(decision.kind).toBe('change')
      } else {
        expect(decision).toEqual({ kind: 'illegal' })
      }
    }
    // interrupted 的 completed / interrupted 裁决仍是非法（终态不覆盖）
    expect(decideDeliveryRecovery(record('interrupted', '2026-01-01'), 'completed')).toEqual({ kind: 'illegal' })
  })

  it('requeue 重置 turnUuid，回到排队（按序续跑的前提）', () => {
    const decision = decideDeliveryRecovery(record('running', '2026-01-01'), 'requeue')
    expect(decision).toEqual({
      kind: 'change',
      status: 'queued',
      patch: { error: null, turnUuid: null },
    })
  })

  it('interrupted 是终态：崩溃后不重复发送也不吞掉', () => {
    const decision = decideDeliveryRecovery(record('starting', '2026-01-01'), 'interrupted')
    expect(decision).toEqual({ kind: 'change', status: 'interrupted', patch: { error: null } })
  })
})

describe('isDeliveryReplayable', () => {
  it('插话（priority=now）崩溃后不重放：打断语义无从恢复', () => {
    expect(isDeliveryReplayable({ content: 'x', attachments: [], images: [], priority: 'now' })).toBe(false)
  })

  it('普通排队消息可安全重放', () => {
    expect(isDeliveryReplayable({ content: 'x', attachments: [], images: [], priority: 'later' })).toBe(true)
  })
})

describe('isOpenDelivery', () => {
  it('queued / starting / running 是开放态，终态不是', () => {
    expect(isOpenDelivery('queued')).toBe(true)
    expect(isOpenDelivery('starting')).toBe(true)
    expect(isOpenDelivery('running')).toBe(true)
    expect(isOpenDelivery('completed')).toBe(false)
    expect(isOpenDelivery('failed')).toBe(false)
    expect(isOpenDelivery('interrupted')).toBe(false)
    expect(isOpenDelivery('cancelled')).toBe(false)
  })
})

describe('queuedPositions', () => {
  it('按 queued_at 升序数起，终态没有 position', () => {
    const records = [
      record('queued', '2026-01-01T00:00:02Z', 'd2'),
      record('running', '2026-01-01T00:00:01Z', 'd1'),
      record('queued', '2026-01-01T00:00:03Z', 'd3'),
      record('completed', '2026-01-01T00:00:00Z', 'd0'),
    ]
    const positions = queuedPositions(records)
    expect(positions.get('d1')).toBe(1)
    expect(positions.get('d2')).toBe(2)
    expect(positions.get('d3')).toBe(3)
    expect(positions.has('d0')).toBe(false)
  })

  it('同一 queued_at 按 created_at 稳定排序（取消后重排不跳号）', () => {
    const records = [
      record('queued', '2026-01-01T00:00:01Z', 'a'),
      record('queued', '2026-01-01T00:00:01Z', 'b'),
    ]
    const positions = queuedPositions(records)
    expect(positions.get('a')).toBe(1)
    expect(positions.get('b')).toBe(2)
  })
})
