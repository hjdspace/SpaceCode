/**
 * Browser renderer API — 内嵌浏览器面板的 IPC 包装。
 * invoke/send channels 与事件订阅均从 channel 定义表驱动生成。
 */
import { browserNamespace } from '@/shared/channels/browser'
import type { BrowserRendererApi, BrowserEventApi } from '@/shared/channels/browser'
import { createRendererApi, createEventApi } from '@/shared/rendererApi'
import type { AnyElectronAPI } from '@/shared/rendererApi'
import { electronAPI } from './_context'

const invokeApi = createRendererApi(
  browserNamespace.channels,
  'browser',
  electronAPI as unknown as AnyElectronAPI,
  {
    openPanel: () => ({ tabs: [], holds: [], activeTabId: null }),
    activateTab: () => undefined,
    setPanelVisible: () => undefined,
    closeTab: () => false,
    navigate: () => false,
    history: () => false,
    screenshot: () => null,
  },
) as unknown as BrowserRendererApi

const eventApi = createEventApi(browserNamespace.events, 'browser', electronAPI as unknown as AnyElectronAPI)

export const browser: BrowserRendererApi & BrowserEventApi = {
  ...invokeApi,
  ...eventApi,
}
