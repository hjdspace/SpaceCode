/**
 * 队列域命令门面（#162）：命令进、投影出。
 *
 * 与 teamIpc 相同的信封模式：稳定错误压成 `{ ok:false, error }`，
 * 投影经 `queue:snapshot` 广播到所有窗口。deliveries 表在 team.sqlite3
 * 里（ADR 0022 的同一库），单写者仍是 Electron 主进程。
 *
 * 恢复的对账输入是「引擎转录里有没有这条消息之后的回复」，由宿主
 * （electron/main.ts）读转录后把裁决喂给 `reconcile`；门面只管状态落地
 * 与广播。requeue 是按原 queued_at 回队 —— 恢复后的顺序与崩溃前一致。
 */
import { BrowserWindow } from 'electron'
import { eventChannels } from '@/shared/channelMap'
import {
  QUEUE_PREFIX,
  queueNamespace,
  type QueueCommandValue,
  type QueueDelivery,
  type QueueResult,
  type QueueSnapshot,
} from '@/shared/channels/queue'
import type { TeamDatabase } from './database'
import {
  cancelDelivery,
  enqueueDelivery,
  findDeliverySessionId,
  finishSessionDeliveries,
  loadQueueSnapshot,
  pruneFinishedDeliveries,
  recallDelivery,
  reconcileDelivery,
  restoreInterruptedDeliveries,
  startDelivery,
  markDeliveryRunning,
} from './deliveries'
import { serializeTeamError } from './errors'

const QUEUE_EVENTS = eventChannels(queueNamespace.events, QUEUE_PREFIX)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function broadcastSnapshot(snapshot: QueueSnapshot): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(QUEUE_EVENTS.onSnapshot, snapshot)
    }
  }
}

export function createQueueService(db: TeamDatabase, now: () => Date = () => new Date()) {
  function snapshotFor(sessionId: string): QueueSnapshot {
    return { sessionId, deliveries: loadQueueSnapshot(db.connection, sessionId) }
  }

  function afterWrite(sessionId: string): QueueSnapshot {
    const snapshot = snapshotFor(sessionId)
    broadcastSnapshot(snapshot)
    return snapshot
  }

  function execute(command: unknown): QueueCommandValue {
    if (!isRecord(command) || typeof command.type !== 'string') {
      throw new Error('invalid queue command')
    }
    const at = now().toISOString()
    const deliveryIdOf = (value: unknown): string => {
      if (typeof value !== 'string' || value.length === 0) throw new Error('invalid queue command')
      return value
    }
    switch (command.type) {
      case 'queue.enqueue': {
        const sessionId = command.sessionId
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw new Error('invalid queue command')
        }
        const { delivery } = enqueueDelivery(db.connection, {
          id: deliveryIdOf(command.id),
          sessionId,
          payload: command.payload,
          idempotencyKey: command.idempotencyKey,
          at,
        })
        afterWrite(sessionId)
        return { delivery }
      }
      case 'queue.start': {
        const row = startDelivery(db.connection, deliveryIdOf(command.deliveryId), at)
        if (!row) throw new Error('delivery not found')
        return { delivery: afterWrite(row.session_id).deliveries.find(d => d.id === row.id) ?? null }
      }
      case 'queue.running': {
        const turnUuid = command.turnUuid
        const row = markDeliveryRunning(
          db.connection,
          deliveryIdOf(command.deliveryId),
          typeof turnUuid === 'string' && turnUuid.length > 0 ? turnUuid : null,
          at,
        )
        if (!row) throw new Error('delivery not found')
        afterWrite(row.session_id)
        return { delivery: null }
      }
      case 'queue.finish': {
        const sessionId = command.sessionId
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw new Error('invalid queue command')
        }
        const status = command.status
        if (status !== 'completed' && status !== 'failed' && status !== 'interrupted') {
          throw new Error('invalid queue command')
        }
        const error = typeof command.error === 'string' ? command.error.slice(0, 500) : null
        finishSessionDeliveries(db.connection, sessionId, status, error, at)
        pruneFinishedDeliveries(db.connection)
        return afterWrite(sessionId)
      }
      case 'queue.cancel': {
        const row = cancelDelivery(db.connection, deliveryIdOf(command.deliveryId), at)
        if (!row) throw new Error('delivery not found or not cancellable')
        afterWrite(row.session_id)
        return { delivery: null }
      }
      case 'queue.recall': {
        const deliveryId = deliveryIdOf(command.deliveryId)
        // 召回的条目会被删除：属主会话 id 必须先取（广播按它寻址）。
        const sessionId = findDeliverySessionId(db.connection, deliveryId)
        const payload = recallDelivery(db.connection, deliveryId)
        // 快照广播按删除前的会话 id 推一次，渲染层由此知道队列少了哪条。
        if (payload !== null && sessionId) afterWrite(sessionId)
        return { recalled: payload !== null, delivery: null }
      }
      case 'queue.reconcile': {
        const verdicts = command.verdicts
        if (!Array.isArray(verdicts)) throw new Error('invalid queue command')
        let reconciled = 0
        const touched = new Set<string>()
        for (const entry of verdicts) {
          if (!isRecord(entry)) continue
          const verdict = entry.verdict
          if (verdict !== 'completed' && verdict !== 'interrupted' && verdict !== 'requeue') continue
          const row = reconcileDelivery(db.connection, deliveryIdOf(entry.deliveryId), verdict, at)
          if (row) {
            reconciled += 1
            touched.add(row.session_id)
          }
        }
        for (const sessionId of touched) afterWrite(sessionId)
        return { reconciled }
      }
      case 'queue.restore': {
        const sessionId = command.sessionId
        if (typeof sessionId !== 'string' || sessionId.length === 0) {
          throw new Error('invalid queue command')
        }
        const restored = restoreInterruptedDeliveries(db.connection, sessionId, at)
        afterWrite(sessionId)
        return { restored }
      }
      default:
        throw new Error(`unknown queue command: ${String(command.type).slice(0, 64)}`)
    }
  }

  return {
    snapshotFor,
    execute,
  }
}

export type QueueService = ReturnType<typeof createQueueService>

export function toQueueResult<T>(run: () => T): QueueResult<T> {
  try {
    return { ok: true, value: run() }
  } catch (err) {
    return { ok: false, error: serializeTeamError(err) }
  }
}

export type { QueueDelivery }
