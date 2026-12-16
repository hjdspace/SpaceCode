/**
 * Browser Channel 定义 — browser 命名空间 IPC 的单一真相源。
 *
 * 内嵌浏览器面板（InfoPanel 的 browser tab）与主进程 browserHostService 之间的通道：
 * renderer 只读投影 + 少量命令（打开面板、激活/关闭 tab、导航），页面操作（点击/输入/
 * 接管/secret）走 MCP 工具面与 ExtensionDialog 应答，不经这条通道。
 */
import { defineNamespace } from '@/shared/channelMap'
import type { DeriveRendererApi, DeriveEventApi } from '@/shared/channelMap'
import type { BrowserTabSummary } from '@electron/browser/browserState'

export type { BrowserTabSummary }

export interface BrowserProjectionPayload {
  tabs: BrowserTabSummary[]
  holds: Array<{ tabId: string; sessionId: string | null; kind: 'takeover' | 'secret' }>
  activeTabId: string | null
}

export const browserNamespace = defineNamespace({
  channels: {
    /** 打开浏览器面板（按会话归属）；返回投影。 */
    openPanel: { req: [] as unknown as [sessionId: string | null], res: null as unknown as BrowserProjectionPayload },
    /** 激活某个 tab（主窗口视图切换到它）。 */
    activateTab: { req: [] as unknown as [tabId: string], res: null as unknown as void },
    /** 浏览器面板显隐：隐藏时主窗口必须 detach WebContentsView，避免视图残留常驻合成。 */
    setPanelVisible: { req: [] as unknown as [visible: boolean], res: null as unknown as void },
    /** 关闭 tab。 */
    closeTab: { req: [] as unknown as [tabId: string], res: null as unknown as boolean },
    /** 地址栏导航。 */
    navigate: { req: [] as unknown as [tabId: string, url: string], res: null as unknown as boolean },
    /** 历史导航 / 刷新。 */
    history: { req: [] as unknown as [tabId: string, direction: 'back' | 'forward' | 'reload'], res: null as unknown as boolean },
    /** 截图（面板预览用）。 */
    screenshot: { req: [] as unknown as [tabId: string], res: null as unknown as string | null },
  },
  events: {
    /** 投影变更（tab 增删、hold 状态、activeTab）。 */
    onProjection: { channel: 'projection', args: [] as unknown as [data: BrowserProjectionPayload] },
  },
})

export type BrowserChannelMap = typeof browserNamespace.channels
export type BrowserEventMap = typeof browserNamespace.events
export type BrowserRendererApi = DeriveRendererApi<BrowserChannelMap>
export type BrowserEventApi = DeriveEventApi<BrowserEventMap>
