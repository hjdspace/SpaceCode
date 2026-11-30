// electron/preload/types.ts
// Preload 分域后共享的字面量类型与 ipcRenderer 形态。

export interface FileEntry {
  name: string
  path: string
  isDirectory: boolean
  isFile: boolean
}

export interface FileStat {
  size: number
  isDirectory: boolean
  isFile: boolean
  mtime: number
}

export interface DesignSystemSummaryShape {
  id: string
  name: string
  category: string
  description?: string
  previewPages: Array<{ path: string; role: string; title: string }>
  swatches?: Array<{ name: string; value: string }>
  officialUrl?: string
  source?: 'built-in' | 'user'
}

/**
 * preload 只用到 invoke / send / on / removeListener 四项能力。
 *
 * - invoke 用泛型返回：方法带显式返回标注时 TS 从上下文推断 T，未标注处回退 unknown。
 * - 参数一律 unknown[]：调用方传具体值总是可赋 unknown。
 * - listener 收窄为 (...args: never[]) => void：透传通道只注册不调用，never 参数位
 *   使任何具体签名（(_: unknown, data: X)）的 wrapper 都可赋。真实 IpcRenderer 的
 *   listener 是 Electron 官方的透传签名（event + rest 参数），与该收窄子集仅参数逆变位不同，
 *   由 index.ts 装配处的一次性断言吸收。
 */
export interface PreloadIpc {
  invoke: <T = unknown>(channel: string, ...args: unknown[]) => Promise<T>
  send: (channel: string, ...args: unknown[]) => void
  on: (channel: string, listener: (...args: never[]) => void) => unknown
  removeListener: (channel: string, listener: (...args: never[]) => void) => unknown
}
