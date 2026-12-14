// electron/engineGateway.ts
// Engine Gateway — 调用侧到 Engine 的统一深模块。
// 三个 adapter（claudeCodeIPC.ts / h5Server.ts / imServer.ts）的引擎派发调用全部委托到这里。
// 详见 ADR-0004。

import { EngineFactory } from './engines/EngineFactory'
import type {
  IEngine,
  EngineSessionConfig,
  EngineSessionStatus,
  ExtensionDialogAnswer,
  ImageAttachment,
  PermissionDecision,
  PermissionMode,
  PermissionUpdate,
  AgentInfo,
  EngineType,
  ThinkingUpdateTiming,
  EffortLevel,
  EngineSessionJobsSnapshot,
} from './engines/types'
import { info, warn, error, debug } from '../infra/logger'
import { engineBlockedError } from '@/shared/engineErrors'
import { removeSessionArtifacts } from '../session/tempArtifacts'
import { respondImageGenDialog } from '../imagegen/imageGenAuthorization'
import { cancelImageGenWork } from '../imagegen/imageGenWork'
import { respondBrowserTakeover, cancelBrowserTakeovers } from '../browser/browserTakeover'

const TAG = 'EngineGateway'

export class NotImplementedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'NotImplementedError'
  }
}

export function findEngineForSession(sessionId: string): IEngine {
  let fallback: IEngine | null = null
  for (const engine of EngineFactory.getAllEngines()) {
    const status = engine.getSessionStatus(sessionId)
    if (!status) continue
    if (status.isRunning) return engine
    if (!fallback) fallback = engine
  }
  if (fallback) return fallback
  return EngineFactory.getEngine('claude-code')
}

/** 万能函数形状：参数逆变为 never 使任意函数都可赋值；返回 unknown 逼调用方收窄。 */
type AnyFn = (...args: never[]) => unknown

/**
 * 引擎没实现这个能力是**能力答复**，不是故障：调用方（换模型时的重启回退）本来就指望它
 * 给出这个答案。按 error 记会在终端里把一次正常降级刷成红字，还会让人去查一条没有发生的
 * 失败。真正需要响亮失败的（thinking / 权限模式 / 对话框）靠的是把异常抛回渲染层，
 * 那一条不受这里影响 —— 这里只改记录级别。
 */
function logGatewayFailure(methodName: string, shortSid: string, startMs: number, err: unknown): void {
  const elapsed = `elapsed=${Date.now() - startMs}ms`
  if (err instanceof NotImplementedError) {
    debug(TAG, `∅ ${methodName} | sid=${shortSid} | ${elapsed} | 该引擎没有这个能力，交由调用方回退`)
    return
  }
  error(TAG, `✗ ${methodName} | sid=${shortSid} | ${elapsed}`, { error: String(err) })
}

function withLogging<T extends AnyFn>(
  methodName: string,
  fn: T,
  sidExtractor?: (args: Parameters<T>) => string,
): T {
  return ((...args: Parameters<T>) => {
    const sid = sidExtractor ? sidExtractor(args) : (typeof args[0] === 'string' ? args[0] : '(none)')
    const shortSid = sid === '(none)' ? '(none)' : sid.slice(0, 8)
    info(TAG, `→ ${methodName} | sid=${shortSid}`)
    const startMs = Date.now()
    try {
      const result = fn(...args)
      if (result instanceof Promise) {
        return result.then(
          (r) => {
            info(TAG, `← ${methodName} | sid=${shortSid} | elapsed=${Date.now() - startMs}ms`)
            return r
          },
          (err) => {
            logGatewayFailure(methodName, shortSid, startMs, err)
            throw err
          },
        )
      }
      info(TAG, `← ${methodName} | sid=${shortSid} | elapsed=${Date.now() - startMs}ms`)
      return result
    } catch (err) {
      logGatewayFailure(methodName, shortSid, startMs, err)
      throw err
    }
  }) as T
}

function requireAction<T extends AnyFn>(engine: IEngine, methodName: string): T {
  // type-assertion: IEngine 的可选能力按方法名动态探测（接口无索引签名），只能经
  // Record 视图取成员；下方 typeof 守卫保证取到的确实是函数。
  const fn = (engine as unknown as Record<string, unknown>)[methodName]
  if (typeof fn !== 'function') {
    throw new NotImplementedError(`${methodName} not implemented in engine=${engine.type}`)
  }
  return fn.bind(engine) as T
}

export type EngineSessionStartListener = (sessionId: string, config: EngineSessionConfig) => void

const sessionStartListeners = new Set<EngineSessionStartListener>()

/**
 * 订阅引擎会话启动（#161）。三个 adapter 都经 `startSession` 起会话，
 * 主进程据此在首个 turn 事件之前拿到 session → teammate 的绑定。
 */
export function onEngineSessionStart(listener: EngineSessionStartListener): () => void {
  sessionStartListeners.add(listener)
  return () => {
    sessionStartListeners.delete(listener)
  }
}

function notifySessionStart(sessionId: string, config: EngineSessionConfig): void {
  for (const listener of sessionStartListeners) {
    try {
      listener(sessionId, config)
    } catch (err) {
      // 状态观测者故障不能阻断会话启动本身。
      warn(TAG, `session start listener failed | sid=${sessionId.slice(0, 8)}`, {
        error: String(err),
      })
    }
  }
}

const sessionAbortListeners = new Set<(sessionId: string) => void>()

/** 订阅用户主动中止（#161）：中止后的 result/exit 不应被记成失败。 */
export function onEngineSessionAbort(listener: (sessionId: string) => void): () => void {
  sessionAbortListeners.add(listener)
  return () => {
    sessionAbortListeners.delete(listener)
  }
}

function notifySessionAbort(sessionId: string): void {
  for (const listener of sessionAbortListeners) {
    try {
      listener(sessionId)
    } catch (err) {
      warn(TAG, `session abort listener failed | sid=${sessionId.slice(0, 8)}`, {
        error: String(err),
      })
    }
  }
}

export const engineGateway = {
  findEngineForSession,

  startSession: withLogging('startSession', async (sessionId: string, config: EngineSessionConfig): Promise<EngineSessionStatus | null> => {
    notifySessionStart(sessionId, config)
    const engineType = config.engineType || 'claude-code'
    if (engineType !== 'claude-code') {
      const availability = await EngineFactory.getEngineAvailability(engineType)
      // 曾经这里悄悄换成 claude-code 继续跑：界面标着用户选的 Pi，跑的却是另一个引擎。
      // 引擎版本由不得产物时 (#52)，宁可起不来并把原因回给调用方，也不替用户改引擎。
      if (!availability.available) {
        throw engineBlockedError(sessionId, {
          reason: 'engine-unavailable',
          detail: `Engine "${engineType}" is not available (${availability.reason}${availability.version ? `, version ${availability.version}` : ', version unverifiable'})`,
          context: {
            engine: engineType,
            availabilityReason: availability.reason,
            version: availability.version,
          },
        })
      }
    }
    const engine = EngineFactory.getEngine(engineType)
    await engine.startSession(sessionId, config)
    return engine.getSessionStatus(sessionId)
  }),

  sendMessage: withLogging('sendMessage', async (sessionId: string, content: string, images?: ImageAttachment[]): Promise<void> => {
    const engine = findEngineForSession(sessionId)
    await engine.sendMessage(sessionId, content, images)
  }),

  abort: withLogging('abort', async (sessionId: string): Promise<void> => {
    cancelImageGenWork(sessionId, 'user')
    cancelBrowserTakeovers(sessionId)
    notifySessionAbort(sessionId)
    const engine = findEngineForSession(sessionId)
    await engine.abort(sessionId)
  }),

  stop: withLogging('stop', async (sessionId: string): Promise<void> => {
    cancelImageGenWork(sessionId, 'user')
    cancelBrowserTakeovers(sessionId)
    notifySessionAbort(sessionId)
    for (const engine of EngineFactory.getAllEngines()) {
      if (engine.getSessionStatus(sessionId)) {
        try {
          await engine.stop(sessionId)
        } catch (err) {
          warn(TAG, `stop failed on engine=${engine.type} | sid=${sessionId.slice(0, 8)}`, { error: String(err) })
        }
      }
    }
    // 活跃进程的产物已随 kill 回收；这里兜住上一个实例崩溃留下的会话产物。
    // settings/mcp 是每次 spawn 独立命名的，只能由启动清扫按时间兜底。
    removeSessionArtifacts(sessionId)
  }),

  suspendSession: withLogging('suspendSession', (sessionId: string): void => {
    cancelImageGenWork(sessionId, 'user')
    const engine = findEngineForSession(sessionId)
    const fn = requireAction<(sid: string) => void>(engine, 'suspendSession')
    fn(sessionId)
  }),

  resumeSession: withLogging('resumeSession', async (sessionId: string): Promise<EngineSessionStatus | null> => {
    const engine = findEngineForSession(sessionId)
    const fn = requireAction<(sid: string) => Promise<void>>(engine, 'resumeSession')
    await fn(sessionId)
    return engine.getSessionStatus(sessionId)
  }),

  getSessionStatus: withLogging('getSessionStatus', (sessionId: string): EngineSessionStatus | null => {
    const engine = findEngineForSession(sessionId)
    return engine.getSessionStatus(sessionId)
  }),

  getActiveSessions: withLogging('getActiveSessions', (): EngineSessionStatus[] => {
    const all: EngineSessionStatus[] = []
    for (const engine of EngineFactory.getAllEngines()) {
      all.push(...engine.getActiveSessions())
    }
    return all
  }, () => '(none)'),

  isSessionActive: withLogging('isSessionActive', (sessionId?: string): boolean => {
    if (sessionId) {
      const engine = findEngineForSession(sessionId)
      const status = engine.getSessionStatus(sessionId)
      return status?.isRunning ?? false
    }
    for (const engine of EngineFactory.getAllEngines()) {
      if (engine.getActiveSessions().length > 0) return true
    }
    return false
  }),

  allowPermission: withLogging('allowPermission', async (
    sessionId: string,
    requestId: string,
    updatedInput?: Record<string, unknown>,
    decisionClassification?: 'user_temporary' | 'user_permanent',
    updatedPermissions?: PermissionUpdate[],
  ): Promise<void> => {
    const engine = findEngineForSession(sessionId)
    const fn = requireAction<(
      sid: string,
      rid: string,
      input?: Record<string, unknown>,
      cls?: 'user_temporary' | 'user_permanent',
      perms?: PermissionUpdate[],
    ) => Promise<void>>(engine, 'allowPermission')
    await fn(sessionId, requestId, updatedInput, decisionClassification, updatedPermissions)
  }),

  denyPermission: withLogging('denyPermission', async (
    sessionId: string,
    requestId: string,
    message: string = 'User denied',
    options?: { interrupt?: boolean },
  ): Promise<void> => {
    const engine = findEngineForSession(sessionId)
    const fn = requireAction<(sid: string, rid: string, msg?: string, opts?: { interrupt?: boolean }) => Promise<void>>(engine, 'denyPermission')
    await fn(sessionId, requestId, message, options)
  }),

  respondPermission: withLogging('respondPermission', async (
    sessionId: string,
    requestId: string,
    decision: PermissionDecision,
  ): Promise<void> => {
    const engine = findEngineForSession(sessionId)
    const fn = requireAction<(sid: string, rid: string, d: PermissionDecision) => Promise<void>>(engine, 'respondPermission')
    await fn(sessionId, requestId, decision)
  }),

  /**
   * 应答一条 pi 扩展对话框（`extension_ui_request`）。它按 pi 自己的 UUID 匹配，
   * 与 can_use_tool 那套 requestId/toolUseId 无关，所以另起一条动作。
   *
   * 用 requireAction 而不是可选探测：界面会答的对话框只可能来自认得这个协议的引擎，
   * 落到没实现的引擎上是接线错了，得让它响亮地失败，而不是静默吞掉一次点击。
   */
  respondExtensionDialog: withLogging('respondExtensionDialog', (
    sessionId: string,
    dialogId: string,
    answer: ExtensionDialogAnswer,
  ): void => {
    // 宿主自铸的授权卡（生图）先就地结算：它不属于任一引擎的对话框协议，
    // 递过去在 Claude 那侧会直接抛 NotImplementedError (#108)。
    if (respondImageGenDialog(dialogId, answer)) return
    // 宿主自铸的接管/secret 卡（内嵌浏览器 #171）同样先就地结算。
    if (respondBrowserTakeover(dialogId, answer)) return
    const engine = findEngineForSession(sessionId)
    const fn = requireAction<(sid: string, did: string, a: ExtensionDialogAnswer) => void>(engine, 'respondExtensionDialog')
    fn(sessionId, dialogId, answer)
  }),

  setPermissionMode: withLogging('setPermissionMode', async (sessionId: string, mode: PermissionMode): Promise<void> => {
    const engine = findEngineForSession(sessionId)
    const fn = requireAction<(sid: string, m: PermissionMode) => Promise<void>>(engine, 'setPermissionMode')
    await fn(sessionId, mode)
  }),

  submitToolAnswer: withLogging('submitToolAnswer', async (sessionId: string, toolCallId: string, answers: Record<string, string>): Promise<void> => {
    const engine = findEngineForSession(sessionId)
    const fn = requireAction<(sid: string, tid: string, a: Record<string, string>) => Promise<void>>(engine, 'submitToolAnswer')
    await fn(sessionId, toolCallId, answers)
  }),

  skipToolAnswer: withLogging('skipToolAnswer', async (sessionId: string, toolCallId: string): Promise<void> => {
    const engine = findEngineForSession(sessionId)
    const fn = requireAction<(sid: string, tid: string) => Promise<void>>(engine, 'skipToolAnswer')
    await fn(sessionId, toolCallId)
  }),

  listAgents: withLogging('listAgents', async (cwd?: string, engineType?: EngineType): Promise<AgentInfo[]> => {
    const type = engineType || 'claude-code'
    const engine = EngineFactory.getEngine(type)
    if (typeof engine.listAgents === 'function') {
      return engine.listAgents(cwd)
    }
    return []
  }, () => '(none)'),

  setModel: withLogging('setModel', async (sessionId: string, model: string | undefined): Promise<void> => {
    const engine = findEngineForSession(sessionId)
    const fn = requireAction<(sid: string, m: string | undefined) => Promise<void>>(engine, 'setModel')
    await fn(sessionId, model)
  }),

  getMcpStatus: withLogging('getMcpStatus', async (sessionId: string): Promise<Record<string, unknown> | null> => {
    const engine = findEngineForSession(sessionId)
    if (typeof engine.getMcpStatus === 'function') {
      return (await engine.getMcpStatus(sessionId)) ?? null
    }
    return null
  }),

  getContextUsage: withLogging('getContextUsage', async (sessionId: string): Promise<Record<string, unknown> | null> => {
    const engine = findEngineForSession(sessionId)
    if (typeof engine.getContextUsage === 'function') {
      try {
        return (await engine.getContextUsage(sessionId)) ?? null
      } catch (err) {
        // getContextUsage performs multiple token-counting API calls inside
        // the engine (collectContextData → analyzeContextUsage). When the
        // active model is not Claude (e.g. DeepSeek), the Anthropic
        // countTokens endpoint may be slow or unsupported, causing the
        // control_request to time out. Degrade gracefully to null so the
        // renderer-side withTimeout fallback (client-side estimate) takes over
        // instead of surfacing an ERROR in the terminal.
        warn(TAG, `getContextUsage failed, falling back to null | sid=${sessionId.slice(0, 8)}`, { error: String(err) })
        return null
      }
    }
    return null
  }),

  getSettings: withLogging('getSettings', async (sessionId: string): Promise<Record<string, unknown> | null> => {
    const engine = findEngineForSession(sessionId)
    if (typeof engine.getSettings === 'function') {
      return (await engine.getSettings(sessionId)) ?? null
    }
    return null
  }),

  stopEngineTask: withLogging('stopEngineTask', async (sessionId: string, taskId: string): Promise<void> => {
    const engine = findEngineForSession(sessionId)
    const fn = requireAction<(sid: string, tid: string) => Promise<void>>(engine, 'stopEngineTask')
    await fn(sessionId, taskId)
  }),

  /**
   * #104：会话级后台作业查询。引擎没有枚举能力时如实答 `available: false`（未知），
   * 不得把「没实现」写成「0 个作业」—— 宿主侧注册表会标明自己的能力边界。
   */
  getSessionJobs: withLogging('getSessionJobs', (sessionId: string): EngineSessionJobsSnapshot => {
    const engine = findEngineForSession(sessionId)
    if (typeof engine.getSessionJobs === 'function') {
      return engine.getSessionJobs(sessionId)
    }
    return { available: false, jobs: [] }
  }),

  getPendingPermissionRequestIds: withLogging('getPendingPermissionRequestIds', (sessionId: string): string[] => {
    const engine = findEngineForSession(sessionId)
    if (typeof engine.getPendingPermissionRequestIds === 'function') {
      return engine.getPendingPermissionRequestIds(sessionId)
    }
    return []
  }),

  updateThinkingLevel: withLogging('updateThinkingLevel', async (sessionId: string, enabled: boolean): Promise<ThinkingUpdateTiming> => {
    const engine = findEngineForSession(sessionId)
    // 引擎不支持就等于没下发，别当成"成功但没答"—— 界面要靠这条把开关退回点击前。
    const fn = requireAction<(sid: string, enabled: boolean) => Promise<ThinkingUpdateTiming>>(engine, 'updateThinkingLevel')
    return fn(sessionId, enabled)
  }),

  updateEffortLevel: withLogging('updateEffortLevel', async (sessionId: string, level: EffortLevel): Promise<ThinkingUpdateTiming> => {
    const engine = findEngineForSession(sessionId)
    const fn = requireAction<(sid: string, level: EffortLevel) => Promise<ThinkingUpdateTiming>>(engine, 'updateEffortLevel')
    return fn(sessionId, level)
  }),
}
