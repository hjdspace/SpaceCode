import type { Message, SessionType, ToolCall, Session } from '@/types'

// Turn → chatSession 的窄写回 seam。chatSession 实现它，Turn 消费它，测试替换它。
// 这是 ADR-0003 的内部 seam：所有 turn 对会话状态的修改必须经过这 6 个方法。
export interface SessionSink {
  get(sessionId: string): Session | undefined
  appendMessage(sessionId: string, message: Omit<Message, 'id' | 'timestamp'> & { id?: string }): Message
  patchMessage(sessionId: string, messageId: string, patch: Partial<Message>): void
  patchToolCall(sessionId: string, messageId: string, toolUseId: string, status: ToolCall['status']): void
  persist(sessionId: string): void
  ensureSession(
    sessionId: string,
    hint?: {
      title?: string
      projectPath?: string
      activate?: boolean
      /** 推送方拥有的会话种类；缺省 = 普通聊天。Super Agent 两类都不进侧边栏列表。 */
      sessionType?: SessionType
    },
  ): Session
  /**
   * 只读枚举全部会话（不写入）。回合收口的产物收集用它做跨会话去重：
   * 同一工作目录下其他会话已认领的同一次写入不再重复挂卡。
   * 可选方法 —— 旧测试替身没有它时跳过去重，行为退回单会话收集。
   */
  listSessions?(): Session[]
}
