// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { composeChannelTaskPrompt, createChannelTaskRunner } from '../channelTaskRunner'
import type {
  ChannelTaskChannel,
  ChannelTaskTeammate,
} from '../channelTaskRunner'
import type { ChannelExecutorTask } from '../channelOrchestration'
import type { EngineSessionConfig, EngineSessionStatus } from '../../engine/engines/types'

type RouteListener = (sessionId: string, eventType: string, data: unknown) => void

function baseConfig(cwd: string): EngineSessionConfig {
  return { engineType: 'claude-code', model: 'base-model', cwd, permissionMode: 'plan' }
}

function mkTeammate(overrides?: Partial<ChannelTaskTeammate>): ChannelTaskTeammate {
  return {
    id: 'tm-1',
    name: '小艾',
    instructions: '你是前端队友。',
    model: 'sonnet',
    permissionProfile: 'default',
    directoryBindings: ['D:/tm-dir'],
    ...overrides,
  }
}

function mkChannel(overrides?: Partial<ChannelTaskChannel>): ChannelTaskChannel {
  return {
    id: 'ch-1',
    name: '前端频道',
    purpose: '前端事务',
    instructions: '频道说明',
    directories: ['D:/channel-dir'],
    coordinatorId: 'tm-9',
    ...overrides,
  }
}

function mkTask(overrides?: Partial<ChannelExecutorTask>): ChannelExecutorTask {
  return {
    id: 'task-1',
    channelId: 'ch-1',
    title: '修复登录按钮',
    body: '登录按钮点击无反应，请排查。',
    assigneeId: 'tm-1',
    executionSessionId: 'channel-task-task-1-r1',
    revision: 1,
    requestMessageId: 'msg-1',
    ...overrides,
  }
}

function createHarness() {
  const listeners = new Set<RouteListener>()
  const configs: { sessionId: string; config: EngineSessionConfig }[] = []
  const sent: { sessionId: string; content: string }[] = []
  const stopped: string[] = []
  const permissionReplies: {
    sessionId: string
    requestId: string
    decision: 'allow' | 'deny'
    input: Record<string, unknown>
  }[] = []
  const teammates: Record<string, ChannelTaskTeammate> = {
    'tm-1': mkTeammate(),
    'tm-9': mkTeammate({
      id: 'tm-9',
      name: '老周',
      instructions: '你是频道协调者。',
      model: 'opus',
      directoryBindings: [],
    }),
  }
  const channels: Record<string, ChannelTaskChannel> = { 'ch-1': mkChannel() }
  let startSessionImpl:
    | ((sessionId: string, config: EngineSessionConfig) => Promise<EngineSessionStatus | null>)
    | null = null

  const harness = {
    configs,
    sent,
    stopped,
    permissionReplies,
    teammates,
    channels,
    setStartSessionImpl(impl: typeof startSessionImpl) {
      startSessionImpl = impl
    },
    emit(sessionId: string, eventType: string, data: unknown) {
      for (const listener of listeners) listener(sessionId, eventType, data)
    },
  }

  const runner = createChannelTaskRunner({
    loadConfig: (cwd) => baseConfig(cwd),
    resolveModelAlias: (model, engineType) => `alias(${model}→${engineType ?? '?'})`,
    startSession: async (sessionId, config) => {
      if (startSessionImpl) return startSessionImpl(sessionId, config)
      configs.push({ sessionId, config })
      return null
    },
    sendMessage: async (sessionId, content) => {
      sent.push({ sessionId, content })
    },
    stop: async (sessionId) => {
      stopped.push(sessionId)
    },
    respondPermission: async (sessionId, requestId, decision, input) => {
      permissionReplies.push({ sessionId, requestId, decision, input })
    },
    onRouteEvent: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    loadTeammate: (teammateId) => teammates[teammateId] ?? null,
    loadChannel: (channelId) => channels[channelId] ?? null,
    fallbackCwd: () => 'D:/fallback',
  })

  return { harness, runner }
}

/** 等引擎会话真的拉起（runTurn 在 startSession 之后才可能收到事件）。 */
async function waitStarted(harness: ReturnType<typeof createHarness>['harness']) {
  await vi.waitFor(() => expect(harness.configs).toHaveLength(1))
}

describe('composeChannelTaskPrompt', () => {
  it('包含频道名、任务标题与正文', () => {
    const prompt = composeChannelTaskPrompt({
      channelName: '前端频道',
      taskTitle: '修复登录按钮',
      taskBody: '登录按钮点击无反应。',
    })
    expect(prompt).toContain('前端频道')
    expect(prompt).toContain('修复登录按钮')
    expect(prompt).toContain('登录按钮点击无反应。')
    expect(prompt).toContain('不要向人提问')
    expect(prompt).toContain('面向频道的结论')
  })
})

describe('createChannelTaskRunner', () => {
  describe('dispatch 配置组装', () => {
    it('队友不存在时直接失败，不拉起会话', async () => {
      const { harness, runner } = createHarness()
      const outcome = await runner.dispatch(mkTask({ assigneeId: 'tm-ghost' }), { onApproval: vi.fn() })
      expect(outcome).toEqual({ state: 'failed', reason: 'teammate not found: tm-ghost' })
      expect(harness.configs).toEqual([])
      expect(harness.sent).toEqual([])
    })

    it('工作目录优先取频道目录', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      expect(harness.configs[0].config.cwd).toBe('D:/channel-dir')
      harness.emit(task.executionSessionId, 'result', { result: 'ok' })
      await p
    })

    it('频道目录为空时退到队友目录绑定', async () => {
      const { harness, runner } = createHarness()
      harness.channels['ch-1'].directories = []
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      expect(harness.configs[0].config.cwd).toBe('D:/tm-dir')
      harness.emit(task.executionSessionId, 'result', { result: 'ok' })
      await p
    })

    it('频道与队友都没有目录时退到 fallbackCwd', async () => {
      const { harness, runner } = createHarness()
      harness.channels['ch-1'].directories = []
      harness.teammates['tm-1'].directoryBindings = []
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      expect(harness.configs[0].config.cwd).toBe('D:/fallback')
      harness.emit(task.executionSessionId, 'result', { result: 'ok' })
      await p
    })

    it('按队友档案组装会话：default 权限、关人机提问、注入队友身份与模型别名', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      const cfg = harness.configs[0].config
      expect(cfg.systemPrompt).toBe('你是前端队友。')
      expect(cfg.permissionMode).toBe('default')
      expect(cfg.askUserQuestionGuidance).toBe(false)
      expect(cfg.teamAgentTeammateId).toBe('tm-1')
      expect(cfg.model).toBe('alias(sonnet→claude-code)')
      expect(cfg.effortLevel).toBeUndefined()
      harness.emit(task.executionSessionId, 'result', { result: 'ok' })
      await p
    })

    it('队友配置推理深度时写入 effortLevel', async () => {
      const { harness, runner } = createHarness()
      harness.teammates['tm-1'].reasoningEffort = 'high'
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      expect(harness.configs[0].config.effortLevel).toBe('high')
      harness.emit(task.executionSessionId, 'result', { result: 'ok' })
      await p
    })

    it('队友未指定模型时沿用基础配置的模型', async () => {
      const { harness, runner } = createHarness()
      harness.teammates['tm-1'].model = ''
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      expect(harness.configs[0].config.model).toBe('base-model')
      harness.emit(task.executionSessionId, 'result', { result: 'ok' })
      await p
    })

    it('编排层已注入 prompt 时原样发送', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask({ prompt: '编排层构建好的上下文包' })
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      expect(harness.sent).toEqual([
        { sessionId: task.executionSessionId, content: '编排层构建好的上下文包' },
      ])
      harness.emit(task.executionSessionId, 'result', { result: 'ok' })
      await p
    })

    it('缺省 prompt 时退回最小任务提示词', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      const content = harness.sent[0].content
      expect(content).toContain('[频道任务]')
      expect(content).toContain('前端频道')
      expect(content).toContain('修复登录按钮')
      expect(content).toContain('登录按钮点击无反应，请排查。')
      harness.emit(task.executionSessionId, 'result', { result: 'ok' })
      await p
    })

    it('频道不存在时提示词里的频道名退回频道 id', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask({ channelId: 'ch-ghost' })
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      expect(harness.configs[0].config.cwd).toBe('D:/tm-dir')
      expect(harness.sent[0].content).toContain('ch-ghost')
      harness.emit(task.executionSessionId, 'result', { result: 'ok' })
      await p
    })
  })

  describe('回合收口', () => {
    it('result 事件收口为 completed，回合结束停掉引擎会话', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      harness.emit(task.executionSessionId, 'result', { result: '结论正文', is_error: false })
      await expect(p).resolves.toEqual({ state: 'completed', body: '结论正文' })
      await vi.waitFor(() => expect(harness.stopped).toEqual([task.executionSessionId]))
    })

    it('result is_error 时收口为 failed，reason 取 result 文本', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      harness.emit(task.executionSessionId, 'result', { result: '配额超限', is_error: true })
      await expect(p).resolves.toEqual({ state: 'failed', reason: '配额超限' })
      await vi.waitFor(() => expect(harness.stopped).toEqual([task.executionSessionId]))
    })

    it('result is_error 且无文本时用兜底 reason', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      harness.emit(task.executionSessionId, 'result', { is_error: true })
      await expect(p).resolves.toEqual({ state: 'failed', reason: 'engine reported an error' })
    })

    it('error 事件收口为 failed，reason 取 message', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      harness.emit(task.executionSessionId, 'error', { message: 'api 超时' })
      await expect(p).resolves.toEqual({ state: 'failed', reason: 'api 超时' })
    })

    it('error 事件缺 message 时用兜底文案', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      harness.emit(task.executionSessionId, 'error', {})
      await expect(p).resolves.toEqual({ state: 'failed', reason: 'engine error' })
    })

    it('exit 事件收口为 failed，reason 取 error 字段', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      harness.emit(task.executionSessionId, 'exit', { error: '进程崩溃' })
      await expect(p).resolves.toEqual({ state: 'failed', reason: '进程崩溃' })
    })

    it('exit 事件缺 error 字段时用兜底文案', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      harness.emit(task.executionSessionId, 'exit', {})
      await expect(p).resolves.toEqual({
        state: 'failed',
        reason: 'engine process exited before result',
      })
    })

    it('startSession 抛错时收口为 failed，仍会 stop 会话', async () => {
      const { harness, runner } = createHarness()
      harness.setStartSessionImpl(async () => {
        throw new Error('spawn 失败')
      })
      const task = mkTask()
      const outcome = await runner.dispatch(task, { onApproval: vi.fn() })
      expect(outcome).toEqual({ state: 'failed', reason: 'spawn 失败' })
      expect(harness.sent).toEqual([])
      await vi.waitFor(() => expect(harness.stopped).toEqual([task.executionSessionId]))
    })

    it('其他会话的事件不干扰本回合收口', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      harness.emit('other-session', 'result', { result: '别的会话的结果' })
      harness.emit(task.executionSessionId, 'result', { result: '本回合的结果' })
      await expect(p).resolves.toEqual({ state: 'completed', body: '本回合的结果' })
    })

    it('回合收口后到达的后续事件被忽略（只收口一次）', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask()
      const p = runner.dispatch(task, { onApproval: vi.fn() })
      await waitStarted(harness)
      harness.emit(task.executionSessionId, 'result', { result: '第一份结果' })
      harness.emit(task.executionSessionId, 'result', { is_error: true })
      await expect(p).resolves.toEqual({ state: 'completed', body: '第一份结果' })
    })
  })

  describe('工具审批', () => {
    it('permission_request 转成审批请求交给钩子', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask()
      const onApproval = vi.fn()
      const p = runner.dispatch(task, { onApproval })
      await waitStarted(harness)
      harness.emit(task.executionSessionId, 'permission_request', {
        requestId: 'req-1',
        toolUseId: 'tu-1',
        toolName: 'Bash',
        input: { command: 'ls' },
      })
      expect(onApproval).toHaveBeenCalledWith({
        sessionId: task.executionSessionId,
        requestId: 'req-1',
        toolUseId: 'tu-1',
        toolName: 'Bash',
        input: { command: 'ls' },
      })
      harness.emit(task.executionSessionId, 'result', { result: 'ok' })
      await p
    })

    it('缺 requestId 的 permission_request 不触发钩子', async () => {
      const { harness, runner } = createHarness()
      const task = mkTask()
      const onApproval = vi.fn()
      const p = runner.dispatch(task, { onApproval })
      await waitStarted(harness)
      harness.emit(task.executionSessionId, 'permission_request', { toolName: 'Bash' })
      expect(onApproval).not.toHaveBeenCalled()
      harness.emit(task.executionSessionId, 'result', { result: 'ok' })
      await p
    })

    it('resolveApproval 透传给引擎网关', async () => {
      const { harness, runner } = createHarness()
      await runner.resolveApproval('s-1', 'req-9', 'deny', { a: 1 })
      expect(harness.permissionReplies).toEqual([
        { sessionId: 's-1', requestId: 'req-9', decision: 'deny', input: { a: 1 } },
      ])
    })
  })

  describe('route / summarize 只读回合', () => {
    it('route 用协调者档案做一次 bypass 回合并返回正文', async () => {
      const { harness, runner } = createHarness()
      const p = runner.route({ channelId: 'ch-1', sessionId: 'route-1', prompt: '路由提示词' })
      await waitStarted(harness)
      const cfg = harness.configs[0].config
      expect(cfg.permissionMode).toBe('bypassPermissions')
      expect(cfg.askUserQuestionGuidance).toBe(false)
      expect(cfg.systemPrompt).toBe('你是频道协调者。')
      expect(cfg.model).toBe('alias(opus→claude-code)')
      expect(cfg.cwd).toBe('D:/channel-dir')
      expect(harness.sent).toEqual([{ sessionId: 'route-1', content: '路由提示词' }])
      harness.emit('route-1', 'result', { result: '路由结果' })
      await expect(p).resolves.toBe('路由结果')
      await vi.waitFor(() => expect(harness.stopped).toEqual(['route-1']))
    })

    it('route 频道没有协调者时不设 systemPrompt，沿用基础模型', async () => {
      const { harness, runner } = createHarness()
      harness.channels['ch-1'].coordinatorId = null
      const p = runner.route({ channelId: 'ch-1', sessionId: 'route-2', prompt: 'p' })
      await waitStarted(harness)
      const cfg = harness.configs[0].config
      expect(cfg.systemPrompt).toBeUndefined()
      expect(cfg.model).toBe('base-model')
      harness.emit('route-2', 'result', { result: 'ok' })
      await p
    })

    it('route 频道不存在时目录退到 fallbackCwd', async () => {
      const { harness, runner } = createHarness()
      const p = runner.route({ channelId: 'ch-ghost', sessionId: 'route-3', prompt: 'p' })
      await waitStarted(harness)
      expect(harness.configs[0].config.cwd).toBe('D:/fallback')
      harness.emit('route-3', 'result', { result: 'ok' })
      await p
    })

    it('summarize 失败时返回空串', async () => {
      const { harness, runner } = createHarness()
      const p = runner.summarize({ channelId: 'ch-1', sessionId: 'sum-1', prompt: '摘要提示词' })
      await waitStarted(harness)
      harness.emit('sum-1', 'error', { message: '挂了' })
      await expect(p).resolves.toBe('')
    })
  })

  it('stop 透传给引擎网关', async () => {
    const { harness, runner } = createHarness()
    await runner.stop('s-2')
    expect(harness.stopped).toEqual(['s-2'])
  })
})
