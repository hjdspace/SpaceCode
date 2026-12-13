/**
 * Webhook 事件处理编排（#169）。
 *
 * 一次投递要走完整的「签名 → 路由 → 去重 → run」链路：
 *  - 签名 / 时间戳不通过：401，且不写 receipt（发送方可用同一 deliveryId 重试）；
 *  - 路由不存在或已撤销：404（墓碑保证旧 URL 永久失效）；
 *  - 重复 deliveryId：返回既有 runId，不再跑第二次；
 *  - receipt 与 Run 在同一个 SQLite 事务里提交，崩溃不会留下「跑过但没有凭据」
 *    或「有凭据但没跑」的状态；
 *  - workflow 暂停时回 503，发送方可以稍后重试。
 *
 * payload 包装与落盘在 webhookPayload；这里只负责编排。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import type { TeamWorkflowRunWebhookCommand } from '@/shared/channels/team'
import { buildWorkflowRunSnapshot, getWorkflowRow } from './workflows'
import { createWorkflowRunRow } from './workflowRuns'
import {
  findWebhookReceipt,
  findWebhookRowByRouteId,
  insertWebhookReceipt,
} from './webhookStore'
import {
  WEBHOOK_INLINE_PAYLOAD_MAX_CHARS,
  formatWebhookEventInstruction,
  writeWebhookEventFile,
} from './webhookPayload'
import { verifyWebhookSignature } from './webhookSignature'
import { warn } from '../infra/logger'

export type WebhookEventOutcome =
  | { status: 'accepted'; runId: string }
  | { status: 'duplicate'; runId: string }
  | { status: 'unauthorized' }
  | { status: 'not_found' }
  | { status: 'unavailable' }

export interface WebhookEventInput {
  routeId: string
  deliveryId: string
  /** `webhook-timestamp` 头。 */
  timestamp: string
  /** `webhook-signature` 头。 */
  signatureHeader: string
  /** 原始请求体文本。 */
  bodyText: string
}

export interface WebhookEventServiceOptions {
  db: DatabaseType
  /** 只用到 executeAsync：Run 落库后推进执行器。 */
  service: { executeAsync(command: TeamWorkflowRunWebhookCommand): Promise<unknown> }
  /** `<userData>/webhook-events`。 */
  eventsDir: string
  /** 解密路由 secret 密文；失败抛错即视为不可用。 */
  unseal: (ciphertext: string) => string
  now: () => Date
  newRunId: () => string
}

export interface WebhookEventService {
  handleEvent(input: WebhookEventInput): WebhookEventOutcome
}

export function createWebhookEventService(
  options: WebhookEventServiceOptions,
): WebhookEventService {
  const { db, service, eventsDir, unseal, now, newRunId } = options

  return {
    handleEvent(input) {
      const route = findWebhookRowByRouteId(db, input.routeId)
      if (!route) return { status: 'not_found' }

      let secret: string
      try {
        secret = unseal(route.secret_ciphertext)
      } catch {
        return { status: 'unavailable' }
      }
      if (secret.length === 0) return { status: 'unavailable' }

      if (
        !verifyWebhookSignature({
          secret,
          deliveryId: input.deliveryId,
          timestamp: input.timestamp,
          body: input.bodyText,
          signatureHeader: input.signatureHeader,
          nowMs: now().getTime(),
        })
      ) {
        return { status: 'unauthorized' }
      }

      // 先去重再判 workflow 状态：同一 deliveryId 的重放无论 workflow 是否暂停
      // 都应拿到「已处理」的结果，而不是被 503 误导后再次重试。
      const existingReceipt = findWebhookReceipt(db, input.routeId, input.deliveryId)
      if (existingReceipt) {
        return { status: 'duplicate', runId: existingReceipt.run_id }
      }

      const workflow = getWorkflowRow(db, route.workflow_id)
      if (!workflow) return { status: 'not_found' }
      if (workflow.state !== 'active') return { status: 'unavailable' }
      // 只有 approval 步骤的 workflow 没有可注入事件的位置；直接回 503，避免
      // 先落盘事件文件再失败留下孤儿文件。
      if (!workflow.steps.some((step) => step.kind === 'teammate')) {
        return { status: 'unavailable' }
      }

      const receivedAt = now().toISOString()
      let spilledFilePath: string | null = null
      if (input.bodyText.length > WEBHOOK_INLINE_PAYLOAD_MAX_CHARS) {
        spilledFilePath = writeWebhookEventFile({
          dir: eventsDir,
          routeId: input.routeId,
          deliveryId: input.deliveryId,
          bodyText: input.bodyText,
        })
      }
      const eventBlock = formatWebhookEventInstruction({
        routeId: input.routeId,
        deliveryId: input.deliveryId,
        receivedAt,
        bodyText: input.bodyText,
        spilledFilePath,
      })

      let duplicateRunId: string | null = null
      let runId: string | null = null

      const commit = db.transaction(() => {
        // 事务内再查一次，兜住并发投递：receipt 主键保证只有一次能落进去。
        const existing = findWebhookReceipt(db, input.routeId, input.deliveryId)
        if (existing) {
          duplicateRunId = existing.run_id
          return
        }

        // 冻结定义快照：事件区块拼到第一个队友步骤，重试时仍是同一段输入。
        const { snapshotJson, steps } = buildWorkflowRunSnapshot(workflow, {
          appendInstruction: eventBlock,
        })
        const createdRunId = newRunId()
        createWorkflowRunRow(db, {
          id: createdRunId,
          teamId: workflow.teamId,
          workflowId: workflow.id,
          snapshotJson,
          steps,
          at: receivedAt,
          trigger: 'webhook',
          triggerRef: input.deliveryId,
        })
        insertWebhookReceipt(db, {
          routeId: input.routeId,
          deliveryId: input.deliveryId,
          workflowId: workflow.id,
          runId: createdRunId,
          at: receivedAt,
        })
        runId = createdRunId
      })
      commit()

      if (duplicateRunId) return { status: 'duplicate', runId: duplicateRunId }
      if (!runId) return { status: 'unavailable' }

      void service.executeAsync({
        type: 'team.workflow.run.webhook',
        workflowId: workflow.id,
        runId,
      }).catch((err) => {
        // Run 已落库：执行器自身的失败会写进 Run 状态；这里只记录未预期异常，
        // 不能因为 202 已返回就完全丢失信号。
        warn('Webhook', `Run ${runId} failed to start | ${err instanceof Error ? err.message : String(err)}`)
      })

      return { status: 'accepted', runId }
    },
  }
}
