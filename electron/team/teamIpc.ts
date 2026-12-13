/**
 * 团队域 IPC 入口（PA-03 #132）：把 shared 定义的命令挂到 ipcMain 上。
 *
 * 只做结果信封与广播：领域规则在 service。稳定错误不靠抛异常跨进程传递，
 * 而是压成 `{ ok:false, error }`，Renderer 直接读 `error.code` 本地化。
 * 投影事件经 `team:projection` 广播到所有窗口，携带领域 seq。
 */
import { BrowserWindow, ipcMain } from 'electron'
import { eventChannels } from '@/shared/channelMap'
import { registerHandlers } from '@/shared/handlerRegistry'
import {
  TEAM_PREFIX,
  teamNamespace,
  type ChannelApprovalEvent,
  type ChannelTaskEvent,
  type AgentMemoryReviewEvent,
  type TeamProjectionEvent,
  type TeamResult,
} from '@/shared/channels/team'
import { serializeTeamError } from './errors'
import type { TeamService } from './service'

const TEAM_EVENTS = eventChannels(teamNamespace.events, TEAM_PREFIX)

/** 把门面抛出的稳定错误压成结果信封；未知异常同样回退通用 code。 */
function toResult<T>(run: () => T): TeamResult<T> {
  try {
    return { ok: true, value: run() }
  } catch (err) {
    return { ok: false, error: serializeTeamError(err) }
  }
}

function broadcast(event: TeamProjectionEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(TEAM_EVENTS.onProjection, event)
    }
  }
}

/** 把任务投影变化推给所有窗口（#164 主进程权威推进后）。 */
export function broadcastChannelTask(event: ChannelTaskEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(TEAM_EVENTS.onChannelTask, event)
    }
  }
}

/** 把审批投影变化推给所有窗口（#164）。 */
export function broadcastChannelApproval(event: ChannelApprovalEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(TEAM_EVENTS.onChannelApproval, event)
    }
  }
}

/** 把后台记忆 review 的候选变更推给所有窗口（#167）；渲染端渲染成审阅卡。 */
export function broadcastMemoryReview(event: AgentMemoryReviewEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(TEAM_EVENTS.onMemoryReview, event)
    }
  }
}

export function registerTeamIPCHandlers(service: TeamService): void {
  // 订阅时 service 会立即推一份 snapshot；窗口后到时仍可先调 state 拿到同一份投影。
  service.subscribe(broadcast)

  registerHandlers(ipcMain, teamNamespace.channels, TEAM_PREFIX, {
    state: (teamId) => toResult(() => service.state(teamId)),
    health: () => toResult(() => service.health()),
    command: (command) => toResult(() => service.execute(command)),
    commandAsync: async (command) => {
      try {
        return { ok: true, value: await service.executeAsync(command) }
      } catch (err) {
        return { ok: false, error: serializeTeamError(err) }
      }
    },
  })
}
