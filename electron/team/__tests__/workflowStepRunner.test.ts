// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import {
  composeWorkflowStepPrompt,
  createWorkflowStepRunner,
  workflowStepSessionId,
  WORKFLOW_STEP_SUMMARY_MAX_LENGTH,
  type WorkflowStepTeammate,
} from '../workflowStepRunner'
import type { EngineSessionConfig } from '../../engine/engines/types'

type RouteListener = (sessionId: string, eventType: string, data: unknown) => void

const TEAMMATE: WorkflowStepTeammate = {
  id: 'tm-1',
  name: '研究员',
  instructions: '你负责调研。',
  model: 'sonnet',
  reasoningEffort: 'high',
  permissionProfile: 'default',
  directoryBindings: ['D:/repo'],
}

function baseConfig(): EngineSessionConfig {
  return {
    engineType: 'claude-code',
    model: 'base-model',
    cwd: 'D:/fallback',
    permissionMode: 'default',
  } as EngineSessionConfig
}

function createHarness(options: {
  teammate?: WorkflowStepTeammate | null
  onSend?: (sessionId: string, content: string) => void
} = {}) {
  const listeners = new Set<RouteListener>()
  const started: Array<{ sessionId: string; config: EngineSessionConfig }> = []
  const sent: Array<{ sessionId: string; content: string }> = []
  const stopped: string[] = []
  const teammate = options.teammate === undefined ? TEAMMATE : options.teammate
  const writeArtifact = vi.fn(() => 'D:/artifacts/run-1-0.md')

  const runner = createWorkflowStepRunner({
    loadConfig: () => baseConfig(),
    resolveModelAlias: (model, engineType) => `${engineType}:${model}`,
    startSession: async (sessionId, config) => {
      started.push({ sessionId, config })
      return null
    },
    sendMessage: async (sessionId, content) => {
      sent.push({ sessionId, content })
      options.onSend?.(sessionId, content)
    },
    stop: async (sessionId) => {
      stopped.push(sessionId)
    },
    onRouteEvent: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    loadTeammate: () => teammate,
    fallbackCwd: () => 'D:/fallback',
    writeArtifact,
  })

  return {
    runner,
    started,
    sent,
    stopped,
    writeArtifact,
    emit: (sessionId: string, eventType: string, data: unknown) => {
      for (const listener of listeners) listener(sessionId, eventType, data)
    },
    listenerCount: () => listeners.size,
  }
}

const STEP_PARAMS = {
  runId: 'run-1',
  stepPosition: 0,
  kind: 'teammate' as const,
  teammateId: 'tm-1',
  instruction: '调研竞品',
  previousSummary: null,
  previousRef: null,
}

describe('composeWorkflowStepPrompt', () => {
  it('首步只带指令，不出现上一步段落', () => {
    const prompt = composeWorkflowStepPrompt({
      runId: 'run-1',
      stepPosition: 0,
      teammateName: '研究员',
      instruction: '调研竞品',
      previousSummary: null,
      previousRef: null,
    })
    expect(prompt).toContain('调研竞品')
    expect(prompt).toContain('[工作流步骤 1]')
    expect(prompt).not.toContain('上一步的产出')
  })

  it('后续步骤带上一步摘要与引用', () => {
    const prompt = composeWorkflowStepPrompt({
      runId: 'run-1',
      stepPosition: 1,
      teammateName: '工程师',
      instruction: '写实现',
      previousSummary: '调研结论 A',
      previousRef: 'D:/artifacts/run-1-0.md',
    })
    expect(prompt).toContain('[工作流步骤 2]')
    expect(prompt).toContain('摘要：调研结论 A')
    expect(prompt).toContain('完整产出引用：D:/artifacts/run-1-0.md')
  })
})

describe('createWorkflowStepRunner', () => {
  it('用队友身份开一次真实回合，等 result 收口为 completed', async () => {
    const harness = createHarness()
    const pending = harness.runner(STEP_PARAMS)

    // 等 startSession/sendMessage 的异步链走完
    await vi.waitFor(() => expect(harness.sent).toHaveLength(1))
    const sessionId = workflowStepSessionId('run-1', 0)
    expect(harness.started[0].sessionId).toBe(sessionId)
    expect(harness.started[0].config.permissionMode).toBe('bypassPermissions')
    expect(harness.started[0].config.askUserQuestionGuidance).toBe(false)
    expect(harness.started[0].config.teamAgentTeammateId).toBe('tm-1')
    expect(harness.started[0].config.systemPrompt).toBe('你负责调研。')
    expect(harness.started[0].config.model).toBe('claude-code:sonnet')
    expect(harness.started[0].config.cwd).toBe('D:/repo')
    expect(harness.sent[0].content).toContain('调研竞品')

    harness.emit(sessionId, 'result', { result: '完成了调研', is_error: false })

    await expect(pending).resolves.toEqual({
      status: 'completed',
      outputSummary: '完成了调研',
      outputRef: 'D:/artifacts/run-1-0.md',
    })
    expect(harness.stopped).toContain(sessionId)
    expect(harness.listenerCount()).toBe(0)
  })

  it('摘要超长时截断，避免把全文塞给下一步', async () => {
    const harness = createHarness()
    const pending = harness.runner(STEP_PARAMS)
    await vi.waitFor(() => expect(harness.sent).toHaveLength(1))

    const longText = 'x'.repeat(WORKFLOW_STEP_SUMMARY_MAX_LENGTH + 500)
    harness.emit(workflowStepSessionId('run-1', 0), 'result', { result: longText, is_error: false })

    const result = await pending
    expect(result.status).toBe('completed')
    expect(result.outputSummary).toHaveLength(WORKFLOW_STEP_SUMMARY_MAX_LENGTH)
  })

  it('result.is_error 收口为 failed', async () => {
    const harness = createHarness()
    const pending = harness.runner(STEP_PARAMS)
    await vi.waitFor(() => expect(harness.sent).toHaveLength(1))

    harness.emit(workflowStepSessionId('run-1', 0), 'result', { result: '模型报错', is_error: true })

    await expect(pending).resolves.toEqual({ status: 'failed', failReason: '模型报错' })
    expect(harness.writeArtifact).not.toHaveBeenCalled()
  })

  it('引擎进程先退出时收口为 failed，而不是无限等待', async () => {
    const harness = createHarness()
    const pending = harness.runner(STEP_PARAMS)
    await vi.waitFor(() => expect(harness.sent).toHaveLength(1))

    harness.emit(workflowStepSessionId('run-1', 0), 'exit', { error: 'spawn ENOENT' })

    await expect(pending).resolves.toEqual({ status: 'failed', failReason: 'spawn ENOENT' })
  })

  it('队友不存在时直接失败，不启动会话', async () => {
    const harness = createHarness({ teammate: null })
    await expect(harness.runner(STEP_PARAMS)).resolves.toEqual({
      status: 'failed',
      failReason: 'teammate not found: tm-1',
    })
    expect(harness.started).toHaveLength(0)
  })

  it('startSession 抛错时收口为 failed', async () => {
    const listeners = new Set<RouteListener>()
    const runner = createWorkflowStepRunner({
      loadConfig: () => baseConfig(),
      resolveModelAlias: (model) => model,
      startSession: async () => {
        throw new Error('boom')
      },
      sendMessage: async () => {},
      stop: async () => {},
      onRouteEvent: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      loadTeammate: () => TEAMMATE,
      fallbackCwd: () => 'D:/fallback',
    })

    await expect(runner(STEP_PARAMS)).resolves.toEqual({ status: 'failed', failReason: 'boom' })
  })
})
