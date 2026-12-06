/**
 * DM 消息写同步（PA-09 #138）：turn 管线的 SessionSink → 团队域 SQLite。
 *
 * 消息真相落 SQLite：append（用户消息）立即作为单条批量落库；patch（流式
 * 追加）只标脏，落库发生在 persist/turn 收尾时点 —— 同一 message id 重写是
 * upsert，流式收尾后最终内容只落一份。落库 payload 剥离 base64 图片字节但
 * **不截断正文**（截断是旧 localStorage 快照的配额约束，SQLite 是全文真相）。
 *
 * 失败不丢：命令失败时脏标记保留，下一次 flush 重试（脏标记是唯一状态，
 * 与 OpenBot 的 outbox 修复同一思路，但没有引入独立队列 —— persist seam 的
 * 调用频率足够密）。非 DM 会话完全旁路，不产生任何 team 命令。
 */
import { stripMessageAttachmentData } from '@/services/sessionPersistence'
import { TEAM_DM_MESSAGE_MAX_BATCH, type TeamDmAppendMessagesCommand } from '@/shared/channels/team'
import type { Message } from '@/types'

export interface TeamDmMessageTarget {
  sessionId: string
  teammateId: string
  messages: Message[]
}

export interface TeamDmMessageSyncDeps {
  /** null 表示这不是 DM 会话（普通会话不进这条管线）。 */
  getDm: (sessionId: string) => TeamDmMessageTarget | null
  /** 命令发送；失败（reject 或返回错误信封）由实现抛出。 */
  send: (command: TeamDmAppendMessagesCommand) => Promise<void>
}

export interface TeamDmMessageSync {
  /** 消息进入会话（sink.appendMessage 后）：立即落库。 */
  onAppend(sessionId: string, message: Message): void
  /** 流式消息被改写（sink.patchMessage）：标脏，等待 flush。 */
  onPatch(sessionId: string, messageId: string): void
  /** 落库时点（sink.persist / turn 收尾）：upsert 所有脏消息。 */
  flush(sessionId: string): Promise<void>
}

export function createTeamDmMessageSync(deps: TeamDmMessageSyncDeps): TeamDmMessageSync {
  /** sessionId → 待落库的 message id 集合。 */
  const dirty = new Map<string, Set<string>>()
  /** sessionId → 在飞的 flush promise；并发 flush 串行化，不重复发送。 */
  const inFlight = new Map<string, Promise<void>>()

  function onAppend(sessionId: string, message: Message): void {
    if (!deps.getDm(sessionId)) return
    let ids = dirty.get(sessionId)
    if (!ids) {
      ids = new Set()
      dirty.set(sessionId, ids)
    }
    ids.add(message.id)
    // 立即落库：发送后消息即刻持久（fire-and-forget，失败留在脏集合重试）
    void flush(sessionId)
  }

  function onPatch(sessionId: string, messageId: string): void {
    if (!deps.getDm(sessionId)) return
    let ids = dirty.get(sessionId)
    if (!ids) {
      ids = new Set()
      dirty.set(sessionId, ids)
    }
    ids.add(messageId)
  }

  async function runFlush(sessionId: string): Promise<void> {
    const ids = dirty.get(sessionId)
    if (!ids || ids.size === 0) return
    const dm = deps.getDm(sessionId)
    if (!dm) {
      // 会话已消失（关闭/清空）：脏集合随之失效
      dirty.delete(sessionId)
      return
    }
    const snapshot = [...ids]
    const messages = dm.messages
      .filter(msg => ids.has(msg.id))
      .map(msg => stripMessageAttachmentData(msg))
      // 剥离 Vue 响应式 Proxy：stripMessageAttachmentData 只做浅拷贝，
      // 嵌套对象（toolCalls / metadata / reasoning 等）仍是 Proxy，
      // Electron IPC 的结构化克隆无法克隆 Proxy → "An object could not be cloned"
      .map(msg => JSON.parse(JSON.stringify(msg)) as Message)
    if (messages.length === 0) {
      // 脏消息已全部离开内存（单会话 500 条上限淘汰）：这些 id 永远发不出去了
      for (const id of snapshot) ids.delete(id)
      return
    }
    // 单命令有批次上限（请求大小校验）：整段历史回填 / 长任务可能超限，切块发送；
    // 失败的块保留脏标记，下一次 flush 只重试未落地的那部分
    for (let offset = 0; offset < messages.length; offset += TEAM_DM_MESSAGE_MAX_BATCH) {
      const batch = messages.slice(offset, offset + TEAM_DM_MESSAGE_MAX_BATCH)
      const batchIds = new Set(batch.map(msg => msg.id))
      try {
        await deps.send({
          type: 'team.dm.appendMessages',
          sessionId,
          teammateId: dm.teammateId,
          messages: batch,
        })
        for (const id of snapshot) {
          if (batchIds.has(id)) ids.delete(id)
        }
      } catch (err) {
        // 失败保留脏标记：下一次 flush 重试
        console.warn('[teamDm] persist messages failed:', err)
        return
      }
    }
  }

  async function flush(sessionId: string): Promise<void> {
    // 串行化：并发 flush 排队，飞行期间新标的脏消息由后一轮补发
    const previous = inFlight.get(sessionId)
    const gate = previous ? previous.catch(() => {}) : Promise.resolve()
    const own = gate.then(() => runFlush(sessionId))
    inFlight.set(sessionId, own)
    try {
      await own
    } finally {
      if (inFlight.get(sessionId) === own) inFlight.delete(sessionId)
    }
  }

  return { onAppend, onPatch, flush }
}
