/**
 * Workflow 队友步骤执行器（#163 接线）。
 *
 * 把「队友 + 指令 + 上一步摘要/引用」编译成一次真实的引擎回合：
 * - 会话 id 按 run + 步骤位置派生，步骤之间互不串上下文；
 * - 人格与能力来自队友档案（指令、模型、目录、工具面）；
 * - 后台步骤无人值守，权限档位固定全放行 —— 审批语义由 approval 步骤承担，
 *   不能把「没人应答的权限确认」当成等待；
 * - 回合结束（result / error / exit）后停止引擎进程，转录保留。
 *
 * 接缝：所有引擎能力由调用方注入（生产走 engineGateway，测试注入假实现）。
 */
import type {
  EngineSessionConfig,
  EngineSessionStatus,
  EngineType,
  PermissionMode,
} from '../engine/engines/types'
import type { EffortLevel } from '@/shared/effort'
import type { StepRunResult, WorkflowExecutorHooks } from './workflowExecutor'

/** 传给下一步的摘要上限：足够理解上一步做了什么，又不至于把全文塞进上下文。 */
export const WORKFLOW_STEP_SUMMARY_MAX_LENGTH = 2000

/** 步骤会话 id 前缀。runId 是 UUID，拼出来在文件名/转录目录里都安全。 */
const STEP_SESSION_PREFIX = 'workflow-step-'

export function workflowStepSessionId(runId: string, stepPosition: number): string {
  return `${STEP_SESSION_PREFIX}${runId}-${stepPosition}`
}

/** 步骤执行需要的队友档案（主进程从团队库读取后注入）。 */
export interface WorkflowStepTeammate {
  id: string
  name: string
  instructions: string
  model: string
  reasoningEffort?: EffortLevel
  permissionProfile: PermissionMode
  /** 队友绑定的目录；第一个作为工作目录，空则用调用方给的兜底。 */
  directoryBindings: string[]
}

export interface WorkflowStepRunnerDeps {
  /** 读取基础引擎配置（provider / key / engineType 等）。 */
  loadConfig: (cwd: string) => EngineSessionConfig
  /** 当前 provider 的槽位 → 引擎可识别的模型名。 */
  resolveModelAlias: (model: string, engineType?: EngineType) => string
  startSession: (sessionId: string, config: EngineSessionConfig) => Promise<EngineSessionStatus | null>
  sendMessage: (sessionId: string, content: string) => Promise<void>
  stop: (sessionId: string) => Promise<void>
  onRouteEvent: (
    listener: (sessionId: string, eventType: string, data: unknown) => void,
  ) => () => void
  /** 读取队友档案；找不到返回 null（该步骤失败，不把异常抛给执行器）。 */
  loadTeammate: (teammateId: string) => WorkflowStepTeammate | null
  /** 无目录绑定时的兜底工作目录。 */
  fallbackCwd: () => string
  /** 完整产出落盘；返回只读引用（路径或 URI）。缺省不落盘。 */
  writeArtifact?: (input: {
    runId: string
    stepPosition: number
    content: string
    at: Date
  }) => string | null
  now?: () => Date
}

/**
 * 编译步骤提示词。
 *
 * 上一步只给「摘要 + 引用」，不拼接全文：长产出由下一步按引用自己读，
 * 上下文不会被前序步骤撑爆（与 OpenBot 的 routine handoff 同一取舍）。
 */
export function composeWorkflowStepPrompt(params: {
  runId: string
  stepPosition: number
  teammateName: string
  instruction: string
  previousSummary: string | null
  previousRef: string | null
}): string {
  const lines = [
    `[工作流步骤 ${params.stepPosition + 1}] 你现在以「${params.teammateName}」的身份执行一步工作流。`,
    '',
    '本步骤指令：',
    params.instruction,
  ]
  if (params.previousSummary !== null || params.previousRef !== null) {
    lines.push('', '上一步的产出：')
    if (params.previousSummary !== null) lines.push(`摘要：${params.previousSummary}`)
    if (params.previousRef !== null) lines.push(`完整产出引用：${params.previousRef}`)
    lines.push('需要细节时按引用读取，不要把全文复述进回复。')
  }
  lines.push(
    '',
    '直接执行本步骤，不要向人提问（无人值守）。',
    '结束时用一段简要总结说明你产出了什么；这段总结会作为下一步的输入。',
  )
  return lines.join('\n')
}

/**
 * 创建注入 WorkflowExecutor 的 runStep 实现。
 *
 * 每次调用创建一个独立的引擎会话，等 result 帧收口：
 * - result.is_error → failed
 * - error / exit → failed（附引擎给的原因）
 * - 成功后写产出引用（可选），摘要截断后回给执行器
 */
export function createWorkflowStepRunner(
  deps: WorkflowStepRunnerDeps,
): WorkflowExecutorHooks['runStep'] {
  const now = deps.now ?? (() => new Date())

  return (params) =>
    new Promise<StepRunResult>((resolve) => {
      const teammate = deps.loadTeammate(params.teammateId)
      if (!teammate) {
        resolve({ status: 'failed', failReason: `teammate not found: ${params.teammateId}` })
        return
      }

      const sessionId = workflowStepSessionId(params.runId, params.stepPosition)
      let settled = false
      let unsubscribe: () => void = () => {}

      const finish = (result: StepRunResult): void => {
        if (settled) return
        settled = true
        unsubscribe()
        // 跑完即退场；用户在 DM 里再聊时引擎按 --resume 续上历史。
        void Promise.resolve(deps.stop(sessionId)).catch(() => {})
        resolve(result)
      }

      unsubscribe = deps.onRouteEvent((sid, eventType, data) => {
        if (sid !== sessionId || settled) return
        const record = (data ?? {}) as Record<string, unknown>
        if (eventType === 'result') {
          const text = typeof record.result === 'string' ? record.result : ''
          if (record.is_error === true) {
            finish({ status: 'failed', failReason: text || 'engine reported an error' })
            return
          }
          let outputRef: string | null = null
          try {
            outputRef = deps.writeArtifact?.({
              runId: params.runId,
              stepPosition: params.stepPosition,
              content: text,
              at: now(),
            }) ?? null
          } catch {
            // 落盘失败不影响这一步的结论：摘要已经在库，引用只是加分项。
            outputRef = null
          }
          finish({
            status: 'completed',
            outputSummary: text.slice(0, WORKFLOW_STEP_SUMMARY_MAX_LENGTH) || '(empty output)',
            ...(outputRef ? { outputRef } : {}),
          })
          return
        }
        if (eventType === 'error') {
          finish({
            status: 'failed',
            failReason: String(record.message ?? 'engine error'),
          })
          return
        }
        if (eventType === 'exit') {
          finish({
            status: 'failed',
            failReason: String(record.error ?? 'engine process exited before result'),
          })
        }
      })

      void (async () => {
        const cwd = teammate.directoryBindings[0] || deps.fallbackCwd()
        const base = deps.loadConfig(cwd)
        const config: EngineSessionConfig = {
          ...base,
          cwd,
          // 队友 DM 的人格就是队友指令；工作流步骤沿用同一身份。
          systemPrompt: teammate.instructions,
          // 无人值守：权限确认不会有人应答，全放行。approval 步骤另行等待人。
          permissionMode: 'bypassPermissions',
          // 步骤不走向人提问的 AskUserQuestion 指引（与 Router/Worker 一致）。
          askUserQuestionGuidance: false,
          // #160 队友工具面：步骤以该队友身份投递/交接。
          teamAgentTeammateId: teammate.id,
          model: teammate.model
            ? deps.resolveModelAlias(teammate.model, base.engineType)
            : base.model,
        }
        if (teammate.reasoningEffort) config.effortLevel = teammate.reasoningEffort

        await deps.startSession(sessionId, config)
        if (settled) {
          void Promise.resolve(deps.stop(sessionId)).catch(() => {})
          return
        }
        await deps.sendMessage(
          sessionId,
          composeWorkflowStepPrompt({
            runId: params.runId,
            stepPosition: params.stepPosition,
            teammateName: teammate.name,
            instruction: params.instruction,
            previousSummary: params.previousSummary,
            previousRef: params.previousRef,
          }),
        )
      })().catch((err: unknown) => {
        finish({
          status: 'failed',
          failReason: err instanceof Error ? err.message : String(err),
        })
      })
    })
}

export function createWorkflowGraphNodeRunner(
  deps: WorkflowStepRunnerDeps,
): NonNullable<WorkflowExecutorHooks['runNode']> {
  const runStep = createWorkflowStepRunner(deps)
  const now = deps.now ?? (() => new Date())
  return async ({ runId, node, stepPosition, previousSummary, previousRef }) => {
    if (node.kind === 'agent') {
      const agentId = node.fields.agentId ?? node.fields.teammateId
      if (typeof agentId !== 'string' || !agentId) return { status: 'failed', failReason: 'agent node has no agent selected' }
      const teammate = deps.loadTeammate(agentId)
      if (!teammate) return { status: 'failed', failReason: `teammate not found: ${agentId}` }
      return runStep({
        runId,
        stepPosition,
        teammateId: agentId,
        instruction: String(node.fields.task ?? ''),
        previousSummary,
        previousRef,
      })
    }

    if (node.kind !== 'llm' && node.kind !== 'condition' && node.kind !== 'image') {
      return { status: 'failed', failReason: `Node ${node.kind} does not have an AI runner` }
    }

    if (node.kind === 'image' && node.fields.media === 'video') {
      return { status: 'failed', failReason: 'Video generation is not available in the configured image generation tool' }
    }

    const task = String(node.fields.prompt ?? node.fields.task ?? node.fields.rule ?? '')
    if (!task.trim()) return { status: 'failed', failReason: 'node prompt is empty' }
    const sessionId = workflowStepSessionId(runId, stepPosition)
    let settled = false
    let unsubscribe: () => void = () => {}
    const finish = (resolve: (result: StepRunResult) => void, result: StepRunResult) => {
      if (settled) return
      settled = true
      unsubscribe()
      void Promise.resolve(deps.stop(sessionId)).catch(() => {})
      resolve(result)
    }
    return new Promise<StepRunResult>((resolve) => {
      unsubscribe = deps.onRouteEvent((sid, eventType, data) => {
        if (sid !== sessionId || settled) return
        const record = (data ?? {}) as Record<string, unknown>
        if (eventType === 'result') {
          const text = typeof record.result === 'string' ? record.result : ''
          if (record.is_error === true) {
            finish(resolve, { status: 'failed', failReason: text || 'engine reported an error' })
            return
          }
          try {
            deps.writeArtifact?.({ runId, stepPosition, content: text, at: now() })
          } catch {
            // The summary remains available if the artifact write fails.
          }
          const branch = node.kind === 'condition' ? (/\bno\b|false|未达到|不满足/i.test(text) ? 'no' : 'yes') : undefined
          finish(resolve, { status: 'completed', outputSummary: branch ?? (text.slice(0, WORKFLOW_STEP_SUMMARY_MAX_LENGTH) || '(empty output)'), ...(branch ? { branch } : {}) })
          return
        }
        if (eventType === 'error' || eventType === 'exit') {
          finish(resolve, { status: 'failed', failReason: String(record.message ?? record.error ?? 'engine error') })
        }
      })
      void (async () => {
        const cwd = deps.fallbackCwd()
        const base = deps.loadConfig(cwd)
        const model = typeof node.fields.model === 'string' ? node.fields.model : base.model
        const engineModel = model ? deps.resolveModelAlias(model, base.engineType) : base.model
        const config: EngineSessionConfig = {
          ...base,
          cwd,
          ...(typeof node.fields.provider === 'string' ? { provider: node.fields.provider } : {}),
          ...(engineModel ? { model: engineModel } : {}),
          systemPrompt: typeof node.fields.system === 'string' ? node.fields.system : base.systemPrompt,
          permissionMode: 'bypassPermissions',
          askUserQuestionGuidance: false,
        }
        if (typeof node.fields.effort === 'string') config.effortLevel = node.fields.effort as EngineSessionConfig['effortLevel']
        await deps.startSession(sessionId, config)
        if (settled) return
        const lines = [
          node.kind === 'condition'
            ? 'Evaluate the condition and reply with exactly YES or NO first.'
            : node.kind === 'image'
              ? 'Generate one image with the configured image generation tool. The tool will ask for user authorization before a paid request. Return the saved image path and a short description.'
              : 'Complete this workflow language model step.',
          '',
          node.kind === 'image'
            ? [task, `Aspect ratio: ${String(node.fields.aspect ?? '1:1')}.`, `Resolution: ${String(node.fields.resolution ?? 'provider default')}.`].join('\n')
            : task,
          ...(previousSummary ? ['', `Previous node result: ${previousSummary}`] : []),
          ...(previousRef ? [`Previous output file: ${previousRef}`] : []),
        ]
        await deps.sendMessage(sessionId, lines.join('\n'))
      })().catch((error: unknown) => finish(resolve, { status: 'failed', failReason: error instanceof Error ? error.message : String(error) }))
    })
  }
}
