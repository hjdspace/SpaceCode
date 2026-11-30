// electron/preload/index.ts
// Preload 装配层：按域创建 electronAPI 并一次性暴露到 window。
// 域内部只依赖 ipcRenderer，不互相引用；新增域在这里追加一行展开即可。

import { contextBridge, ipcRenderer } from 'electron'
import { createCoreApi } from './core'
import { createFsApi } from './fs'
import { createSessionApi } from './session'
import { createToolsApi } from './tools'
import { createIntegrationsApi } from './integrations'
import { createSkillManagerApi } from './skillManager'
import type { PreloadIpc } from './types'

// type-assertion: 真实 IpcRenderer 的 listener 官方签名把可变参数声明为 any 数组，
// 与 PreloadIpc 收窄的 (...args: never[]) 子集仅参数逆变位不同，运行时行为一致。
const preloadIpc = ipcRenderer as unknown as PreloadIpc

contextBridge.exposeInMainWorld('electronAPI', {
  ...createCoreApi(preloadIpc),
  ...createFsApi(preloadIpc),
  ...createSessionApi(preloadIpc),
  ...createToolsApi(preloadIpc),
  ...createIntegrationsApi(preloadIpc),
  ...createSkillManagerApi(preloadIpc),
})
