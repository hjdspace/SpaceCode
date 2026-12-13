/**
 * 本地脚本 API 编排（#168）。
 *
 * 职责边界：
 *  - 开关来自团队库（`automation_agents`），门面写、这里读；
 *  - 只有至少一个队友开启时才持有 loopback HTTP 服务器，最后一个关闭或
 *    应用退出时停止服务器并删除凭据目录；
 *  - 每次启动换新 token（旧 token 立即失效），凭据落盘由 credentials 负责；
 *  - 路由语义（发消息 / 查投递 / 跑 routine / 待处理 / 改模型）在这里校验
 *    并委托给 runner，配额只对写路由生效。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import { randomBytes } from 'crypto'
import {
  AUTOMATION_CLIENT_MESSAGE_ID_MAX_LENGTH,
  AUTOMATION_DEFAULT_WAIT_TIMEOUT_MS,
  AUTOMATION_EDITABLE_AGENT_FIELDS,
  AUTOMATION_MAX_WAIT_TIMEOUT_MS,
  AUTOMATION_PAYLOAD_MAX_LENGTH,
  type AutomationAgentPublic,
  type AutomationAgentState,
} from '@/shared/automation'
import type { TeammateSummary } from '@/shared/channels/team'
import {
  readAutomationCredentials,
  removeAutomationCredentials,
  writeAutomationCredentials,
  type AutomationCredentials,
} from './credentials'
import { AutomationError } from './errors'
import { createAutomationQuota } from './quota'
import type { AutomationRunner } from './runner'
import {
  createAutomationServer,
  type AutomationMessageResponse,
  type AutomationServer,
  type AutomationServerHandlers,
} from './server'
import {
  findAutomationAgentState,
  listEnabledAutomationTeammateIds,
} from './store'

export interface AutomationServiceOptions {
  db: DatabaseType
  userDataDir: string
  runner: AutomationRunner
  /** 当前团队的队友名单（来自团队库；只用于白名单投影与身份校验）。 */
  loadTeammates: () => TeammateSummary[]
  /** 写队友模型 / 供应商（`team.teammate.update` 的宿主适配）；必须带上 teamId。 */
  updateTeammate: (input: {
    teammateId: string
    teamId: string
    patch: { model?: string; provider?: string }
  }) => void
  /** routine 归属校验：workflow 必须至少有一个步骤属于该队友（缺省不校验）。 */
  canRunRoutine?: (workflowId: string, teammateId: string) => boolean
  now?: () => Date
  newToken?: () => string
}

export interface AutomationService {
  /** 按开关重建服务器 / 凭据；启动时与每次开关变化后调用。 */
  reload(): Promise<void>
  /** 应用退出：停止服务器并删除凭据。 */
  shutdown(): Promise<void>
  /** 当前凭据（未开启时为 null）；UI 展示端点与 token 用。 */
  credentials(): AutomationCredentials | null
  /** 供测试 / 诊断直接拿服务器实例。 */
  server(): AutomationServer | null
}

const WRITE_AGENT_FIELDS = new Set<string>(AUTOMATION_EDITABLE_AGENT_FIELDS)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireString(
  value: unknown,
  field: string,
  max: number,
  code: 'invalid_request' | 'payload_too_large' = 'invalid_request',
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new AutomationError('invalid_request', `${field} is required`)
  }
  if (value.length > max) throw new AutomationError(code, `${field} too long`)
  return value
}

function normalizeTimeout(value: unknown): number {
  if (value === undefined || value === null) return AUTOMATION_DEFAULT_WAIT_TIMEOUT_MS
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new AutomationError('invalid_request', 'timeoutMs must be a positive number')
  }
  return Math.min(Math.floor(value), AUTOMATION_MAX_WAIT_TIMEOUT_MS)
}

function normalizeAnswers(value: unknown): Record<string, string> {
  if (!isRecord(value)) throw new AutomationError('invalid_request', 'answers must be an object')
  const answers: Record<string, string> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== 'string') {
      throw new AutomationError('invalid_request', 'answers must be strings')
    }
    answers[key] = entry
  }
  return answers
}

export function createAutomationService(options: AutomationServiceOptions): AutomationService {
  const now = options.now ?? (() => new Date())
  const newToken = options.newToken ?? (() => randomBytes(32).toString('base64url'))
  const quota = createAutomationQuota()
  let server: AutomationServer | null = null
  let credentials: AutomationCredentials | null = null

  function enabledState(teammateId: string): AutomationAgentState | null {
    const state = findAutomationAgentState(options.db, teammateId)
    return state?.enabled ? state : null
  }

  /** 每条路由的身份闸门：未开启的队友一律 404（不泄露名单）。 */
  function requireEnabled(teammateId: string): TeammateSummary {
    if (!enabledState(teammateId)) throw new AutomationError('not_found', 'agent not found')
    const teammate = options.loadTeammates().find((entry) => entry.id === teammateId)
    if (!teammate) throw new AutomationError('not_found', 'agent not found')
    return teammate
  }

  function publicAgent(teammate: TeammateSummary): AutomationAgentPublic {
    return {
      id: teammate.id,
      name: teammate.name,
      title: teammate.title,
      provider: teammate.provider,
      model: teammate.model,
      status: teammate.status,
    }
  }

  const handlers: AutomationServerHandlers = {
    listAgents() {
      const enabled = new Set(listEnabledAutomationTeammateIds(options.db))
      return options
        .loadTeammates()
        .filter((teammate) => enabled.has(teammate.id))
        .map(publicAgent)
    },

    async sendMessage({ agentId, body }) {
      const teammate = requireEnabled(agentId)
      const clientMessageId = requireString(
        body.clientMessageId,
        'clientMessageId',
        AUTOMATION_CLIENT_MESSAGE_ID_MAX_LENGTH,
      )
      const content = requireString(
        body.content,
        'content',
        AUTOMATION_PAYLOAD_MAX_LENGTH,
        'payload_too_large',
      )
      const wait = body.wait === true

      const { delivery } = options.runner.sendMessage({
        teamId: teammate.teamId,
        teammateId: teammate.id,
        clientMessageId,
        content,
      })
      if (!wait) return { delivery, pending: [] }

      const waited = await options.runner.waitForDelivery({
        deliveryId: delivery.id,
        timeoutMs: normalizeTimeout(body.timeoutMs),
      })
      return { delivery: waited.delivery, pending: waited.pending }
    },

    getDelivery({ agentId, deliveryId }) {
      const teammate = requireEnabled(agentId)
      const delivery = options.runner.getDelivery({
        teamId: teammate.teamId,
        teammateId: teammate.id,
        deliveryId,
      })
      if (!delivery) throw new AutomationError('not_found', 'delivery not found')
      return delivery
    },

    runRoutine({ agentId, routineId, body }): AutomationMessageResponse {
      const teammate = requireEnabled(agentId)
      if (options.canRunRoutine && !options.canRunRoutine(routineId, teammate.id)) {
        throw new AutomationError('not_found', 'routine not found for this agent')
      }
      const payload = body.payload
      if (payload !== undefined && payload !== null) {
        if (typeof payload !== 'string' || payload.length > AUTOMATION_PAYLOAD_MAX_LENGTH) {
          throw new AutomationError('payload_too_large', 'payload too long')
        }
      }
      const { delivery } = options.runner.runRoutine({
        teamId: teammate.teamId,
        teammateId: teammate.id,
        routineId,
        payload: typeof payload === 'string' ? payload : null,
      })
      return { delivery, pending: [] }
    },

    listPending(agentId) {
      const teammate = requireEnabled(agentId)
      return options.runner.listPending(teammate.id)
    },

    async answerPrompt({ agentId, requestId, body }) {
      const teammate = requireEnabled(agentId)
      await options.runner.answerPrompt({
        teamId: teammate.teamId,
        teammateId: teammate.id,
        requestId,
        answers: normalizeAnswers(body.answers),
      })
    },

    async respondApproval({ agentId, requestId, body }) {
      const teammate = requireEnabled(agentId)
      const decision = body.decision
      if (decision !== 'allow' && decision !== 'deny') {
        throw new AutomationError('invalid_request', 'decision must be allow or deny')
      }
      await options.runner.respondApproval({
        teamId: teammate.teamId,
        teammateId: teammate.id,
        requestId,
        decision,
        ...(typeof body.message === 'string' ? { message: body.message } : {}),
      })
    },

    updateSettings({ agentId, body }) {
      const teammate = requireEnabled(agentId)
      const patch: { model?: string; provider?: string } = {}
      for (const key of Object.keys(body)) {
        if (!WRITE_AGENT_FIELDS.has(key)) {
          throw new AutomationError('invalid_request', `field ${key} is not editable`)
        }
      }
      if (body.model !== undefined) {
        patch.model = requireString(body.model, 'model', 160)
      }
      if (body.provider !== undefined) {
        patch.provider = requireString(body.provider, 'provider', 40)
      }
      if (patch.model === undefined && patch.provider === undefined) {
        throw new AutomationError('invalid_request', 'model or provider is required')
      }
      options.updateTeammate({
        teammateId: teammate.id,
        teamId: teammate.teamId,
        patch,
      })
    },
  }

  return {
    async reload() {
      const enabledIds = listEnabledAutomationTeammateIds(options.db)
      if (enabledIds.length === 0) {
        const current = server
        server = null
        credentials = null
        quota.reset()
        removeAutomationCredentials(options.userDataDir)
        if (current) await current.stop()
        return
      }

      if (server) {
        // 已有服务器：开关集合变化不改 token（脚本手里的凭据仍然有效）。
        credentials ??= readAutomationCredentials(options.userDataDir)
        return
      }

      const token = newToken()
      const started = createAutomationServer({
        token,
        handlers,
        quota: {
          consume: (agentId) => {
            const state = enabledState(agentId)
            if (!state) return true
            return quota.consume(agentId, state.runsPerHour, now())
          },
        },
      })
      const { url } = await started.start()
      server = started
      credentials = writeAutomationCredentials({
        userDataDir: options.userDataDir,
        url,
        token,
      })
    },

    async shutdown() {
      const current = server
      server = null
      credentials = null
      quota.reset()
      removeAutomationCredentials(options.userDataDir)
      if (current) await current.stop()
    },

    credentials() {
      return credentials
    },

    server() {
      return server
    },
  }
}
