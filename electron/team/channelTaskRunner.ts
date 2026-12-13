/**
 * 频道任务执行器（#164）：把一张频道任务编译成一次真实的引擎回合。
 *
 * 与工作流步骤执行器同构，但语义不同：
 * - 每个任务独占一条执行会话（`channel-task-<id>`，重派后按 revision 换新会话），
 *   频道成员之间不共享上下文；
 * - 权限档位固定 `default`：频道回合里的工具审批必须真的挂住，等人原地回答；
 * - 回合收口后停止引擎进程，转录保留（下次 resume 仍可续上）。
 *
 * 接缝：引擎能力全部由调用方注入（生产走 engineGateway），测试注入假实现。
 */
import type {
  EngineSessionConfig,
  EngineSessionStatus,
  EngineType,
  PermissionMode,
} from '../engine/engines/types'
import type { EffortLevel } from '@/shared/effort'
import type {
  ChannelApprovalRequest,
  ChannelExecutionHooks,
  ChannelExecutionOutcome,
  ChannelExecutor,
  ChannelExecutorTask,
} from './channelOrchestration'

/** 频道任务执行需要的队友档案。 */
export interface ChannelTaskTeammate {
  id: string
  name: string
  instructions: string
  model: string
  reasoningEffort?: EffortLevel
  permissionProfile: PermissionMode
  directoryBindings: string[]
}

/** 频道任务执行需要的频道上下文。 */
export interface ChannelTaskChannel {
  id: string
  name: string
  purpose: string
  instructions: string
  directories: string[]
  coordinatorId: string | null
}

export interface ChannelTaskRunnerDeps {
  loadConfig: (cwd: string) => EngineSessionConfig
  resolveModelAlias: (model: string, engineType?: EngineType) => string
  startSession: (sessionId: string, config: EngineSessionConfig) => Promise<EngineSessionStatus | null>
  sendMessage: (sessionId: string, content: string) => Promise<void>
  stop: (sessionId: string) => Promise<void>
  respondPermission: (
    sessionId: string,
    requestId: string,
    decision: 'allow' | 'deny',
    input: Record<string, unknown>,
  ) => Promise<void>
  onRouteEvent: (
    listener: (sessionId: string, eventType: string, data: unknown) => void,
  ) => () => void
  loadTeammate: (teammateId: string) => ChannelTaskTeammate | null
  loadChannel: (channelId: string) => ChannelTaskChannel | null
  /** 无目录绑定时的兜底工作目录。 */
  fallbackCwd: () => string
}

/** 频道任务的提示词：只对本次任务负责，不替其他成员下结论。 */
export function composeChannelTaskPrompt(input: {
  channelName: string
  taskTitle: string
  taskBody: string
}): string {
  return [
    `[频道任务] 你在频道「${input.channelName}」里执行一个独立任务。`,
    `任务标题：${input.taskTitle}`,
    '',
    '任务内容：',
    input.taskBody,
    '',
    '直接执行这个任务，不要向人提问。',
    '结束时给出一段面向频道的结论：说清你做了什么、结论是什么。',
    '不要声称其他队友完成了什么，也不要替他们下结论。',
  ].join('\n')
}

/** 协调者路由提示词（由编排层拼好后传入，这里只负责跑一次回合）。 */
export function createChannelTaskRunner(deps: ChannelTaskRunnerDeps): ChannelExecutor {
  function readRecord(data: unknown): Record<string, unknown> {
    return typeof data === 'object' && data !== null
      ? (data as Record<string, unknown>)
      : {}
  }

  function toApproval(sessionId: string, data: unknown): ChannelApprovalRequest | null {
    const record = readRecord(data)
    const requestId = typeof record.requestId === 'string' ? record.requestId : ''
    if (!requestId) return null
    const input = readRecord(record.input)
    return {
      sessionId,
      requestId,
      toolUseId: typeof record.toolUseId === 'string' ? record.toolUseId : null,
      toolName: typeof record.toolName === 'string' ? record.toolName : 'tool',
      input,
    }
  }

  /** 一次引擎回合，等 result / error / exit 收口。 */
  function runTurn(input: {
    sessionId: string
    config: EngineSessionConfig
    prompt: string
    hooks?: ChannelExecutionHooks
  }): Promise<ChannelExecutionOutcome> {
    return new Promise<ChannelExecutionOutcome>((resolve) => {
      let settled = false
      let unsubscribe: () => void = () => {}

      const finish = (outcome: ChannelExecutionOutcome): void => {
        if (settled) return
        settled = true
        unsubscribe()
        resolve(outcome)
      }

      unsubscribe = deps.onRouteEvent((sessionId, eventType, data) => {
        if (sessionId !== input.sessionId || settled) return
        const record = readRecord(data)
        if (eventType === 'permission_request') {
          const approval = toApproval(sessionId, data)
          if (approval) input.hooks?.onApproval(approval)
          return
        }
        if (eventType === 'result') {
          const text = typeof record.result === 'string' ? record.result : ''
          if (record.is_error === true) {
            finish({ state: 'failed', reason: text || 'engine reported an error' })
            return
          }
          finish({ state: 'completed', body: text })
          return
        }
        if (eventType === 'error') {
          finish({ state: 'failed', reason: String(record.message ?? 'engine error') })
          return
        }
        if (eventType === 'exit') {
          finish({
            state: 'failed',
            reason: String(record.error ?? 'engine process exited before result'),
          })
        }
      })

      void (async () => {
        await deps.startSession(input.sessionId, input.config)
        await deps.sendMessage(input.sessionId, input.prompt)
      })().catch((err: unknown) => {
        finish({
          state: 'failed',
          reason: err instanceof Error ? err.message : String(err),
        })
      })
    }).finally(() => {
      // 回合结束即退场；恢复任务会按新的 revision 起一条会话重跑原指令。
      void Promise.resolve(deps.stop(input.sessionId)).catch(() => {})
    })
  }

  async function dispatch(
    task: ChannelExecutorTask,
    hooks: ChannelExecutionHooks,
  ): Promise<ChannelExecutionOutcome> {
    const teammate = deps.loadTeammate(task.assigneeId)
    if (!teammate) {
      return { state: 'failed', reason: `teammate not found: ${task.assigneeId}` }
    }
    const channel = deps.loadChannel(task.channelId)
    const cwd =
      channel?.directories[0] || teammate.directoryBindings[0] || deps.fallbackCwd()
    const base = deps.loadConfig(cwd)
    const config: EngineSessionConfig = {
      ...base,
      cwd,
      systemPrompt: teammate.instructions,
      // 频道内审批要真的挂住，不能悄悄全放行。
      permissionMode: 'default',
      askUserQuestionGuidance: false,
      teamAgentTeammateId: teammate.id,
      model: teammate.model
        ? deps.resolveModelAlias(teammate.model, base.engineType)
        : base.model,
    }
    if (teammate.reasoningEffort) config.effortLevel = teammate.reasoningEffort

    return runTurn({
      sessionId: task.executionSessionId,
      config,
      // 编排层已构建好自包含的上下文包（#165）；缺省退回最小任务提示词。
      prompt: task.prompt ?? composeChannelTaskPrompt({
        channelName: channel?.name ?? task.channelId,
        taskTitle: task.title,
        taskBody: task.body,
      }),
      hooks,
    })
  }

  /**
   * 频道侧的只读回合：路由与摘要共用。
   *
   * 只做一次只读决策/压缩：不问人、不执行工具、权限全放行。
   */
  async function readOnlyTurn(input: {
    channelId: string
    sessionId: string
    prompt: string
  }): Promise<string> {
    const channel = deps.loadChannel(input.channelId)
    const cwd = channel?.directories[0] || deps.fallbackCwd()
    const base = deps.loadConfig(cwd)
    const coordinator = channel?.coordinatorId
      ? deps.loadTeammate(channel.coordinatorId)
      : null
    const config: EngineSessionConfig = {
      ...base,
      cwd,
      systemPrompt: coordinator?.instructions,
      // 路由/摘要只做一次只读决策，不问人、不执行工具。
      permissionMode: 'bypassPermissions',
      askUserQuestionGuidance: false,
    }
    if (coordinator?.model) {
      config.model = deps.resolveModelAlias(coordinator.model, base.engineType)
    }
    const outcome = await runTurn({
      sessionId: input.sessionId,
      config,
      prompt: input.prompt,
    })
    return outcome.state === 'completed' ? outcome.body : ''
  }

  async function route(input: {
    channelId: string
    sessionId: string
    prompt: string
  }): Promise<string> {
    return readOnlyTurn(input)
  }

  async function summarize(input: {
    channelId: string
    sessionId: string
    prompt: string
  }): Promise<string> {
    return readOnlyTurn(input)
  }

  async function stop(sessionId: string): Promise<void> {
    await deps.stop(sessionId)
  }

  async function resolveApproval(
    sessionId: string,
    requestId: string,
    decision: 'allow' | 'deny',
    input: Record<string, unknown>,
  ): Promise<void> {
    await deps.respondPermission(sessionId, requestId, decision, input)
  }

  return { dispatch, stop, resolveApproval, route, summarize }
}
