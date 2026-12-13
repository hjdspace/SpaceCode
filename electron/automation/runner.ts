/**
 * 脚本回合执行器（#168）。
 *
 * 一条脚本投递 = 一个独立的引擎会话（`automation-<deliveryId>`），人格、模型、
 * 目录与权限档位全部来自队友档案；回合结束即停止进程（与工作流步骤同一取舍）。
 *
 * 审批 / 提问在运行中挂成 `automation_pending` 行并把投递标成 waiting：
 * 脚本可以列出、应答；owner-only（计划批准）项拒绝脚本代答。
 * `waitForDelivery` 的超时只停止等待，不停止工作 —— 迟到的 result 仍会收口。
 *
 * 接缝：引擎能力全部由调用方注入（生产走 engineGateway），测试注入假实现。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import { randomUUID } from 'crypto'
import {
  AUTOMATION_DEFAULT_WAIT_TIMEOUT_MS,
  AUTOMATION_PAYLOAD_MAX_LENGTH,
  type AutomationDeliverySummary,
  type AutomationPendingSummary,
  type AutomationWaitResult,
} from '@/shared/automation'
import type { EffortLevel } from '@/shared/effort'
import type {
  EngineSessionConfig,
  EngineSessionStatus,
  EngineType,
  PermissionDecision,
  PermissionMode,
} from '../engine/engines/types'
import { AutomationError } from './errors'
import {
  deleteAutomationPending,
  deleteAutomationPendingForDelivery,
  findAutomationDelivery,
  findAutomationDeliveryById,
  findAutomationDeliverySessionId,
  findAutomationPending,
  insertAutomationDelivery,
  insertAutomationPending,
  listAutomationPending,
  resolveAutomationPending,
  updateAutomationDelivery,
} from './store'

/** 脚本回合的会话 id 前缀：与 DM / 工作流步骤的会话空间互不重叠。 */
const AUTOMATION_SESSION_PREFIX = 'automation-'

export function automationSessionId(deliveryId: string): string {
  return `${AUTOMATION_SESSION_PREFIX}${deliveryId}`
}

/** 队友档案（主进程从团队库读取后注入）。 */
export interface AutomationTeammate {
  id: string
  teamId: string
  name: string
  instructions: string
  provider: string
  model: string
  reasoningEffort?: EffortLevel
  permissionProfile: PermissionMode
  directoryBindings: string[]
}

export interface AutomationRunnerDeps {
  loadConfig: (cwd: string) => EngineSessionConfig
  resolveModelAlias: (model: string, engineType?: EngineType) => string
  startSession: (sessionId: string, config: EngineSessionConfig) => Promise<EngineSessionStatus | null>
  sendMessage: (sessionId: string, content: string) => Promise<void>
  stop: (sessionId: string) => Promise<void>
  respondPermission: (
    sessionId: string,
    requestId: string,
    decision: PermissionDecision,
  ) => Promise<void>
  submitToolAnswer: (
    sessionId: string,
    toolCallId: string,
    answers: Record<string, string>,
  ) => Promise<void>
  onRouteEvent: (
    listener: (sessionId: string, eventType: string, data: unknown) => void,
  ) => () => void
  loadTeammate: (teammateId: string) => AutomationTeammate | null
  fallbackCwd: () => string
  /** 触发一次工作流 Run（routine 投递）；缺省时 routine 投递直接失败。 */
  startWorkflowRun?: (workflowId: string, payload: string | null) => Promise<{ runId: string }>
  /** 读 Run 当前状态，用于查询时刷新 routine 投递。 */
  readRunState?: (runId: string) => string | null
  logger?: { warn: (message: string) => void }
  now?: () => Date
  newDeliveryId?: () => string
}

export interface AutomationRunner {
  sendMessage(input: {
    teamId: string
    teammateId: string
    clientMessageId: string
    content: string
  }): { delivery: AutomationDeliverySummary; created: boolean }
  runRoutine(input: {
    teamId: string
    teammateId: string
    routineId: string
    payload?: string | null
  }): { delivery: AutomationDeliverySummary; created: boolean }
  waitForDelivery(input: {
    deliveryId: string
    timeoutMs?: number
  }): Promise<AutomationWaitResult>
  getDelivery(input: {
    teamId: string
    teammateId: string
    deliveryId: string
  }): AutomationDeliverySummary | null
  listPending(teammateId: string): AutomationPendingSummary[]
  respondApproval(input: {
    teamId: string
    teammateId: string
    requestId: string
    decision: 'allow' | 'deny'
    message?: string
  }): Promise<void>
  answerPrompt(input: {
    teamId: string
    teammateId: string
    requestId: string
    answers: Record<string, string>
  }): Promise<void>
  dispose(): void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requiredId(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AutomationError('invalid_request', 'id is required')
  }
  return value
}

function normalizeContent(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AutomationError('invalid_request', 'content is required')
  }
  if (value.length > AUTOMATION_PAYLOAD_MAX_LENGTH) {
    throw new AutomationError('payload_too_large', 'content too long')
  }
  return value
}

/** 计划批准属于 owner 决定：脚本以非 owner 身份应答必须被明确拒绝。 */
const OWNER_ONLY_TOOLS = new Set(['ExitPlanMode'])

/** AskUserQuestion 走「提问」通道（submitToolAnswer），其余工具卡是权限审批。 */
const PROMPT_TOOLS = new Set(['AskUserQuestion'])

export function createAutomationRunner(options: AutomationRunnerDeps & {
  db: DatabaseType
}): AutomationRunner {
  const { db } = options
  const now = options.now ?? (() => new Date())
  const at = (): string => now().toISOString()
  const newDeliveryId = options.newDeliveryId ?? (() => randomUUID())

  const waiters = new Map<string, Set<() => void>>()
  const settledDeliveries = new Set<string>()

  function notify(deliveryId: string): void {
    const listeners = waiters.get(deliveryId)
    if (!listeners) return
    for (const listener of [...listeners]) listener()
  }

  function requireTeammate(teammateId: string): AutomationTeammate {
    const teammate = options.loadTeammate(teammateId)
    if (!teammate) throw new AutomationError('not_found', 'agent not found')
    return teammate
  }

  function finish(
    deliveryId: string,
    statusValue: 'completed' | 'failed',
    patch: { answer?: string | null; error?: string | null },
    sessionId: string | null,
  ): void {
    if (settledDeliveries.has(deliveryId)) return
    settledDeliveries.add(deliveryId)
    deleteAutomationPendingForDelivery(db, deliveryId)
    updateAutomationDelivery(db, {
      id: deliveryId,
      status: statusValue,
      ...patch,
      at: at(),
    })
    notify(deliveryId)
    if (sessionId) {
      void Promise.resolve(options.stop(sessionId)).catch(() => {})
    }
  }

  /**
   * 失败收口只落稳定 code：引擎原始错误进日志，不进 API 投影
   * （脚本读到的是 engine_unavailable，不是内部堆栈 / 命令片段）。
   */
  function fail(
    deliveryId: string,
    code: 'engine_error' | 'engine_unavailable' | 'engine_exited' | 'runner_unavailable' | 'routine_failed',
    raw: string,
    sessionId: string | null,
  ): void {
    options.logger?.warn(`[automation] delivery ${deliveryId} failed: ${raw}`)
    finish(deliveryId, 'failed', { error: code }, sessionId)
  }

  function handlePermissionRequest(
    deliveryId: string,
    teammateId: string,
    teamId: string,
    data: Record<string, unknown>,
  ): void {
    const requestId = typeof data.requestId === 'string' ? data.requestId : ''
    const toolName = typeof data.toolName === 'string' ? data.toolName : 'unknown'
    if (requestId.length === 0) return
    const kind = PROMPT_TOOLS.has(toolName) ? 'prompt' : 'approval'
    insertAutomationPending(db, {
      requestId,
      teamId,
      teammateId,
      deliveryId,
      kind,
      toolName,
      toolUseId: typeof data.toolUseId === 'string' ? data.toolUseId : null,
      input: isRecord(data.input) ? data.input : {},
      ownerOnly: OWNER_ONLY_TOOLS.has(toolName),
      at: at(),
    })
    updateAutomationDelivery(db, { id: deliveryId, status: 'waiting', at: at() })
    notify(deliveryId)
  }

  function runTurn(teammate: AutomationTeammate, deliveryId: string, content: string): void {
    const sessionId = automationSessionId(deliveryId)
    let settled = false
    let unsubscribe: () => void = () => {}

    const settle = (): void => {
      settled = true
      unsubscribe()
    }

    unsubscribe = options.onRouteEvent((sid, eventType, data) => {
      if (sid !== sessionId || settledDeliveries.has(deliveryId)) return
      const record = isRecord(data) ? data : {}

      if (eventType === 'permission_request') {
        handlePermissionRequest(deliveryId, teammate.id, teammate.teamId, record)
        return
      }
      if (eventType === 'permission_request_cancelled') {
        const requestId = typeof record.requestId === 'string' ? record.requestId : ''
        if (requestId) deleteAutomationPending(db, requestId)
        updateAutomationDelivery(db, { id: deliveryId, status: 'running', at: at() })
        notify(deliveryId)
        return
      }
      if (eventType === 'result') {
        if (settled) return
        settle()
        if (record.is_error === true) {
          const raw = typeof record.result === 'string' ? record.result : 'engine reported an error'
          fail(deliveryId, 'engine_error', raw, sessionId)
          return
        }
        const answer = typeof record.result === 'string' ? record.result : ''
        finish(deliveryId, 'completed', { answer }, sessionId)
        return
      }
      if (eventType === 'error') {
        if (settled) return
        settle()
        fail(
          deliveryId,
          'engine_unavailable',
          typeof record.message === 'string' ? record.message : 'engine error',
          sessionId,
        )
        return
      }
      if (eventType === 'exit') {
        if (settled) return
        settle()
        fail(
          deliveryId,
          'engine_exited',
          typeof record.error === 'string' && record.error.length > 0
            ? record.error
            : 'engine process exited before result',
          sessionId,
        )
      }
    })

    void (async () => {
      const cwd = teammate.directoryBindings[0] || options.fallbackCwd()
      const base = options.loadConfig(cwd)
      const config: EngineSessionConfig = {
        ...base,
        cwd,
        // 队友 DM 的人格就是队友指令；脚本回合沿用同一身份。
        systemPrompt: teammate.instructions,
        // 脚本不是 owner：权限确认按队友档位走，脚本只能应答非 owner-only 项。
        permissionMode: teammate.permissionProfile,
        askUserQuestionGuidance: false,
        teamAgentTeammateId: teammate.id,
        model: teammate.model
          ? options.resolveModelAlias(teammate.model, base.engineType)
          : base.model,
      }
      if (teammate.reasoningEffort) config.effortLevel = teammate.reasoningEffort

      await options.startSession(sessionId, config)
      await options.sendMessage(sessionId, content)
    })().catch((err: unknown) => {
      if (settled) return
      settled = true
      unsubscribe()
      fail(
        deliveryId,
        'engine_unavailable',
        err instanceof Error ? err.message : String(err),
        sessionId,
      )
    })
  }

  function routineStatusFromRunState(state: string | null): 'running' | 'waiting' | 'completed' | 'failed' | null {
    if (state === null) return null
    if (state === 'completed') return 'completed'
    if (state === 'failed' || state === 'stopped') return 'failed'
    if (state === 'awaiting_approval') return 'waiting'
    return 'running'
  }

  function refreshRoutineDelivery(delivery: AutomationDeliverySummary): AutomationDeliverySummary {
    if (delivery.kind !== 'routine' || delivery.runId === null) return delivery
    if (delivery.status === 'completed' || delivery.status === 'failed' || delivery.status === 'cancelled') {
      return delivery
    }
    const mapped = routineStatusFromRunState(options.readRunState?.(delivery.runId) ?? null)
    if (mapped === null || mapped === delivery.status) return delivery
    const next = updateAutomationDelivery(db, { id: delivery.id, status: mapped, at: at() })
    if (next) notify(delivery.id)
    return next ?? delivery
  }

  return {
    sendMessage(input) {
      const teamId = requiredId(input.teamId)
      const teammate = requireTeammate(requiredId(input.teammateId))
      const clientMessageId = requiredId(input.clientMessageId)
      const content = normalizeContent(input.content)

      const { delivery, created } = insertAutomationDelivery(db, {
        id: newDeliveryId(),
        teamId,
        teammateId: teammate.id,
        kind: 'message',
        clientMessageId,
        payload: { content },
        at: at(),
      })
      if (!created) return { delivery, created }

      updateAutomationDelivery(db, {
        id: delivery.id,
        status: 'running',
        sessionId: automationSessionId(delivery.id),
        at: at(),
      })
      runTurn(teammate, delivery.id, content)
      const fresh = findAutomationDeliveryById(db, delivery.id) ?? delivery
      return { delivery: fresh, created }
    },

    runRoutine(input) {
      const teamId = requiredId(input.teamId)
      const teammate = requireTeammate(requiredId(input.teammateId))
      const routineId = requiredId(input.routineId)
      const payload = input.payload ?? null
      if (payload !== null && payload.length > AUTOMATION_PAYLOAD_MAX_LENGTH) {
        throw new AutomationError('payload_too_large', 'payload too long')
      }

      const { delivery, created } = insertAutomationDelivery(db, {
        id: newDeliveryId(),
        teamId,
        teammateId: teammate.id,
        kind: 'routine',
        routineId,
        payload: payload === null ? {} : { payload },
        at: at(),
      })
      if (!created) return { delivery, created }

      if (!options.startWorkflowRun) {
        updateAutomationDelivery(db, {
          id: delivery.id,
          status: 'failed',
          error: 'runner_unavailable',
          at: at(),
        })
        return { delivery: findAutomationDeliveryById(db, delivery.id) ?? delivery, created }
      }

      updateAutomationDelivery(db, { id: delivery.id, status: 'running', at: at() })
      void options
        .startWorkflowRun(routineId, payload)
        .then(({ runId }) => {
          const mapped = routineStatusFromRunState(options.readRunState?.(runId) ?? null) ?? 'completed'
          updateAutomationDelivery(db, { id: delivery.id, status: mapped, runId, at: at() })
          notify(delivery.id)
        })
        .catch((err: unknown) => {
          options.logger?.warn(
            `[automation] routine ${routineId} failed: ${err instanceof Error ? err.message : String(err)}`,
          )
          updateAutomationDelivery(db, {
            id: delivery.id,
            status: 'failed',
            error: 'routine_failed',
            at: at(),
          })
          notify(delivery.id)
        })
      return { delivery: findAutomationDeliveryById(db, delivery.id) ?? delivery, created }
    },

    async waitForDelivery(input) {
      const deliveryId = requiredId(input.deliveryId)
      const timeoutMs = input.timeoutMs ?? AUTOMATION_DEFAULT_WAIT_TIMEOUT_MS
      const initial = findAutomationDeliveryById(db, deliveryId)
      if (!initial) throw new AutomationError('not_found', 'delivery not found')

      const settledNow = (delivery: AutomationDeliverySummary): boolean =>
        delivery.status === 'completed'
        || delivery.status === 'failed'
        || delivery.status === 'cancelled'
        || delivery.status === 'waiting'

      let current = refreshRoutineDelivery(initial)
      if (settledNow(current) || timeoutMs <= 0) {
        return { delivery: current, pending: listAutomationPending(db, current.teammateId) }
      }

      await new Promise<void>((resolve) => {
        let done = false
        const finishWait = (): void => {
          if (done) return
          done = true
          listeners.delete(finishWait)
          clearTimeout(timer)
          resolve()
        }
        const listeners = waiters.get(deliveryId) ?? new Set<() => void>()
        waiters.set(deliveryId, listeners)
        listeners.add(finishWait)
        const timer = setTimeout(finishWait, timeoutMs)
        // 注册与首次读取之间可能已经收口：读完再判一次，避免白等到超时。
        const latest = findAutomationDeliveryById(db, deliveryId)
        if (latest && settledNow(latest)) finishWait()
      })

      current = findAutomationDeliveryById(db, deliveryId) ?? current
      return { delivery: current, pending: listAutomationPending(db, current.teammateId) }
    },

    getDelivery(input) {
      const delivery = findAutomationDelivery(db, {
        teamId: requiredId(input.teamId),
        teammateId: requiredId(input.teammateId),
        id: requiredId(input.deliveryId),
      })
      return delivery ? refreshRoutineDelivery(delivery) : null
    },

    listPending(teammateId) {
      return listAutomationPending(db, requiredId(teammateId))
    },

    async respondApproval(input) {
      const pending = findAutomationPending(db, requiredId(input.requestId))
      if (!pending || pending.teammateId !== input.teammateId) {
        throw new AutomationError('not_found', 'pending request not found')
      }
      if (pending.kind !== 'approval') {
        throw new AutomationError('invalid_request', 'pending request is a prompt')
      }
      if (pending.ownerOnly) {
        throw new AutomationError('owner_only', 'this approval must be answered by the owner')
      }
      const sessionId = findAutomationDeliverySessionId(db, pending.deliveryId)
      if (!sessionId) throw new AutomationError('unavailable', 'engine session unavailable')

      const decision: PermissionDecision = input.decision === 'allow'
        ? { behavior: 'allow', updatedInput: pending.input }
        : {
            behavior: 'deny',
            message: input.message && input.message.length > 0 ? input.message : 'denied by local script',
          }
      await options.respondPermission(sessionId, pending.requestId, decision)
      // 审计：脚本应答标记 automation，与 owner 回答区分（行保留，列表只看未解决项）。
      resolveAutomationPending(db, {
        requestId: pending.requestId,
        respondedBy: 'automation',
        at: at(),
      })
      updateAutomationDelivery(db, { id: pending.deliveryId, status: 'running', at: at() })
      notify(pending.deliveryId)
    },

    async answerPrompt(input) {
      const pending = findAutomationPending(db, requiredId(input.requestId))
      if (!pending || pending.teammateId !== input.teammateId) {
        throw new AutomationError('not_found', 'pending request not found')
      }
      if (pending.kind !== 'prompt') {
        throw new AutomationError('invalid_request', 'pending request is an approval')
      }
      if (pending.toolUseId === null) {
        throw new AutomationError('unavailable', 'engine tool id unavailable')
      }
      const sessionId = findAutomationDeliverySessionId(db, pending.deliveryId)
      if (!sessionId) throw new AutomationError('unavailable', 'engine session unavailable')

      await options.submitToolAnswer(sessionId, pending.toolUseId, input.answers)
      resolveAutomationPending(db, {
        requestId: pending.requestId,
        respondedBy: 'automation',
        at: at(),
      })
      updateAutomationDelivery(db, { id: pending.deliveryId, status: 'running', at: at() })
      notify(pending.deliveryId)
    },

    dispose() {
      waiters.clear()
    },
  }
}
