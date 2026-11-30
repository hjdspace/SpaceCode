// src/stores/chatSession/types.ts
// chatSession slice 的共享上下文类型。
// 与 turn/eventHandlers/types.ts 同口径：各域只依赖注入的上下文，彼此不 import。

/** 渲染端 logger：slice 只用到四个级别，不关心 trace 上报细节。 */
export interface ChatSessionLogger {
  debug(scope: string, message: string, data?: unknown): void
  info(scope: string, message: string, data?: unknown): void
  warn(scope: string, message: string, data?: unknown): void
  error(scope: string, message: string, data?: unknown): void
}
