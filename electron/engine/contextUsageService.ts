/**
 * 主进程上下文用量服务（issue #166）。
 *
 * 把引擎事件、真正发压缩命令的网关、IPC 广播接到追踪器上。追踪器本身不 import
 * 任何 Electron / 引擎模块，服务是唯一知道「外面世界」的那一层。
 */
import { ipcMain } from 'electron'
import type { BrowserWindow } from 'electron'
import { EngineFactory } from './engines/EngineFactory'
import { engineGateway, onEngineSessionStart } from './engineGateway'
import { ContextUsageTracker } from './contextUsageTracker'
import { claudeCodeNamespace } from '@/shared/channels/claudeCode'
import { channelNames, eventChannels } from '@/shared/channelMap'
import type { ContextUsageRuntimeState } from '@/shared/contextUsage'
import { info, warn } from '../infra/logger'

const TAG = 'ContextUsage'
const CHANNELS = channelNames(claudeCodeNamespace.channels, 'claude-code:')
const EVENTS = eventChannels(claudeCodeNamespace.events, 'claude-code:')

let tracker: ContextUsageTracker | null = null
const unsubscribers: Array<() => void> = []

/**
 * 启动追踪：订阅所有引擎（含 H5 / IM 适配器）的路由事件与会话启动。
 * 幂等 —— 重复调用不会重复订阅。
 */
export function startContextUsageService(options: {
  getWindow: () => BrowserWindow | null
}): void {
  if (tracker) return

  const instance = new ContextUsageTracker({
    sendCompact: (sessionId) => engineGateway.sendMessage(sessionId, '/compact'),
    isSessionRunning: (sessionId) => {
      const status = engineGateway.getSessionStatus(sessionId)
      // starting 也是「回合还没跑完」，与队友状态口径一致。
      return status?.status === 'active' || status?.status === 'starting'
    },
    hasSession: (sessionId) => engineGateway.getSessionStatus(sessionId) != null,
    onState: (state) => {
      const win = options.getWindow()
      if (!win || win.isDestroyed()) return
      win.webContents.send(EVENTS.onContextUsage, state)
    },
    warn: (message) => warn(TAG, message),
  })
  tracker = instance

  unsubscribers.push(
    EngineFactory.onRouteEvent((sessionId, eventType, data) => {
      instance.handleEvent(sessionId, eventType, data)
    }),
  )
  unsubscribers.push(
    onEngineSessionStart((sessionId, config) => {
      const model = config.model?.trim() ?? ''
      instance.noteSessionStart(sessionId, {
        model,
        contextWindow: model ? config.modelContextWindows?.[model] : undefined,
      })
    }),
  )

  info(TAG, 'Context usage tracker started')
}

export function stopContextUsageService(): void {
  for (const unsubscribe of unsubscribers.splice(0)) unsubscribe()
  tracker?.dispose()
  tracker = null
}

export function getContextUsageStates(): ContextUsageRuntimeState[] {
  return tracker?.getStates() ?? []
}

/**
 * 发送用户消息之前的预测式检查：预计下一轮超过 80% 就先压缩。
 * 追踪器未启动（例如 H5 之外的纯测试环境）时是 no-op。
 */
export async function prepareContextBeforeSend(sessionId: string, content: string): Promise<void> {
  if (!tracker) return
  try {
    await tracker.noteUserMessage(sessionId, content)
  } catch (err) {
    warn(TAG, `predictive compaction check failed | sid=${sessionId.slice(0, 8)}`, {
      error: String(err),
    })
  }
}

export function registerContextUsageIPC(): void {
  ipcMain.handle(CHANNELS.getContextUsageStates, async () => getContextUsageStates())

  ipcMain.handle(CHANNELS.compactContext, async (_, sessionId: string) => {
    if (!tracker) return { ok: false, reason: 'not-started' }
    return tracker.compactManually(sessionId)
  })
}
