/**
 * 队列域 IPC 入口（#162）：把 shared 定义的命令挂到 ipcMain 上。
 *
 * 与 teamIpc 同构：结果信封 + 快照广播。Renderer 不接触数据库。
 * 广播的单一实现在 queueService（服务自身 afterWrite 已广播），这里不再重复。
 */
import { ipcMain } from 'electron'
import { QUEUE_PREFIX, queueNamespace } from '@/shared/channels/queue'
import { registerHandlers } from '@/shared/handlerRegistry'
import { createQueueService, toQueueResult } from './queueService'
import type { TeamDatabase } from './database'

export function registerQueueIPCHandlers(db: TeamDatabase): ReturnType<typeof createQueueService> {
  const service = createQueueService(db)

  registerHandlers(ipcMain, queueNamespace.channels, QUEUE_PREFIX, {
    snapshot: (sessionId: string) => toQueueResult(() => service.snapshotFor(sessionId)),
    // 写命令成功后的快照广播在 service.afterWrite 内部完成（queueService 是
    // IPC 与启动恢复两个入口共用的广播点），这里只做信封转换。
    command: (command) => toQueueResult(() => service.execute(command)),
  })

  return service
}
