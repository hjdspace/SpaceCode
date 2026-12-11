/**
 * 队列域 renderer API（#162）— invoke 与事件从 shared 定义表驱动生成。
 * 非桌面桥接（H5 / 测试桩）返回空快照与 unavailable 信封：队列条不渲染、
 * 命令安静失败，聊天主链路不因缺桥受影响。
 */
import { queueNamespace } from '@/shared/channels/queue'
import type { QueueEventApi, QueueRendererApi } from '@/shared/channels/queue'
import { createEventApi, createRendererApi, type AnyElectronAPI } from '@/shared/rendererApi'
import { electronAPI } from './_context'

function unavailableError() {
  return {
    ok: false as const,
    error: {
      code: 'unavailable',
      category: 'unavailable' as const,
      i18nKey: 'team.errors.unavailable',
      params: {},
      known: true,
    },
  }
}

const invokeApi = createRendererApi(
  queueNamespace.channels,
  'queue',
  electronAPI as unknown as AnyElectronAPI,
  {
    snapshot: () => ({ ok: true as const, value: { sessionId: '', deliveries: [] } }),
    command: () => unavailableError(),
  },
)

const eventApi = createEventApi(queueNamespace.events, 'queue', electronAPI as unknown as AnyElectronAPI)

export const queue: QueueRendererApi & QueueEventApi = {
  ...invokeApi,
  ...eventApi,
}
