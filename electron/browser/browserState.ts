/**
 * 内嵌浏览器 tab 状态 —— 版本化 JSON 持久化与校验（移植自 OpenBot browser-state.ts 的口径）。
 *
 * `<userData>/spacecode-browser-state-v1.json` 是唯一真相源；损坏降级为空状态并保留
 * 原文件（不覆盖，便于事后取证）。环境（colorScheme / reducedMotion）校验失败时
 * 只丢环境、保留 tab —— issue 验收口径「环境校验失败时只丢环境不丢 tab」。
 *
 * 零 fs 之外的依赖；electron 侧不 import（测试可直接 import 被测模块，ADR-0011）。
 */

export interface BrowserEnvironment {
  colorScheme: 'light' | 'dark' | 'system'
  reducedMotion: boolean
}

export type BrowserTabHold = 'takeover' | 'secret'

/** 落盘的 tab 条目。重启后按它重建 tab（不加载页面，等使用时再载）。 */
export interface StoredBrowserTab {
  id: string
  url: string
  ownerSessionId: string | null
  createdAt: number
  title?: string
  environment?: BrowserEnvironment
}

export interface StoredBrowserState {
  version: 1
  activeTabId: string | null
  tabs: StoredBrowserTab[]
}

export interface BrowserTabSummary {
  id: string
  title: string
  url: string
  loading: boolean
  ownerSessionId: string | null
  /** 接管 / secret 保护中：agent 工具硬拒绝 */
  hold?: BrowserTabHold
  /** 页面已卸载（空闲回收）；下次使用时按地址重新加载 */
  sleeping?: boolean
}

const MAX_URL_LENGTH = 4096
const MAX_ID_LENGTH = 128
const MAX_TITLE_LENGTH = 500
const MAX_TABS = 64

export function defaultBrowserEnvironment(): BrowserEnvironment {
  return { colorScheme: 'system', reducedMotion: false }
}

/**
 * 规范化用户/模型给的地址：补协议与主机名，只放行 http(s)。
 * 无法规范成安全地址时返回 null，由调用方拒绝。
 */
export function normalizeBrowserUrl(value: string): string | null {
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null
  let candidate = trimmed
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    // 没有 "://"：要么是 host[:port]/path（补协议），要么是 javascript: 这类危险
    // scheme —— 补上 https:// 后端口位置必然非法，URL 构造器会替我们拒掉。
    candidate = /^(localhost|127\.|0\.0\.0\.0|\[::1\]|\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/i.test(candidate)
      ? `http://${candidate}`
      : `https://${candidate}`
  }
  try {
    const url = new URL(candidate)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

/** 持久化只认 http(s)：错误页 / about:blank 不落盘，重启后该 tab 丢弃。 */
export function persistedTabUrl(value: string): string | null {
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

function isBrowserEnvironment(value: unknown): value is BrowserEnvironment {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    (record.colorScheme === 'light' || record.colorScheme === 'dark' || record.colorScheme === 'system') &&
    typeof record.reducedMotion === 'boolean'
  )
}

/**
 * 校验一条原始存储条目。id / url / owner 非法 → null（丢条目）；
 * 环境非法 → 剥掉 environment 字段（保留 tab）。
 */
export function storedTabFromRaw(raw: unknown): StoredBrowserTab | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  const id = typeof record.id === 'string' ? record.id : ''
  const url = typeof record.url === 'string' ? record.url : ''
  if (!id || id.length > MAX_ID_LENGTH) return null
  if (!persistedTabUrl(url) || url.length > MAX_URL_LENGTH) return null
  const ownerSessionId =
    record.ownerSessionId === null
      ? null
      : typeof record.ownerSessionId === 'string' && record.ownerSessionId.length > 0 && record.ownerSessionId.length <= MAX_ID_LENGTH
        ? record.ownerSessionId
        : // 原始值不是合法字符串（如数字 42）→ 整条丢弃，而不是静默归 null：
          // 沉默的归属改写会让一个 tab 跨会话可见。
          null
  if (record.ownerSessionId !== null && record.ownerSessionId !== undefined && ownerSessionId === null) return null
  const createdAt = typeof record.createdAt === 'number' && Number.isFinite(record.createdAt) ? record.createdAt : 0
  const title = typeof record.title === 'string' && record.title.length <= MAX_TITLE_LENGTH ? record.title : undefined
  const environment = isBrowserEnvironment(record.environment) ? record.environment : undefined
  return {
    id,
    url: persistedTabUrl(url)!,
    ownerSessionId,
    createdAt,
    ...(title ? { title } : {}),
    ...(environment ? { environment } : {}),
  }
}

export function emptyBrowserState(): StoredBrowserState {
  return { version: 1, activeTabId: null, tabs: [] }
}

/** 从文件文本解析状态。顶层结构 / 版本不认识 → null（调用方降级为空状态）。 */
export function parseBrowserState(text: string): StoredBrowserState | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object') return null
  const record = parsed as Record<string, unknown>
  if (record.version !== 1) return null
  const tabs = Array.isArray(record.tabs)
    ? record.tabs
        .slice(0, MAX_TABS)
        .map(storedTabFromRaw)
        .filter((tab): tab is StoredBrowserTab => tab !== null)
    : []
  const seen = new Set<string>()
  const unique = tabs.filter(tab => (seen.has(tab.id) ? false : (seen.add(tab.id), true)))
  const activeTabId =
    typeof record.activeTabId === 'string' && unique.some(tab => tab.id === record.activeTabId)
      ? record.activeTabId
      : null
  return { version: 1, activeTabId, tabs: unique }
}
