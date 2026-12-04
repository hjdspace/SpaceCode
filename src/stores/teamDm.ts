/**
 * 队友 DM 会话 store（PA-08 #137）。
 *
 * DM 是特殊类型的 chat session（ADR 0021 #12）：会话按 teammateId 派生稳定
 * UUID（引擎按 id 落转录，跨重启 resume），复用整条聊天管线 —— 发送走
 * turnStore（流式、工具卡、权限卡、停止全部沿用），引擎 spawn 由 init 路径
 * 在首条消息时触发，本 store 只负责会话的按需创建与配置快照：
 *
 * - 打开队友对话不 spawn：ensureDmSession 只建/找会话记录，绝不触碰引擎；
 * - 队友指令 / 档位在每次 ensure 时刷新到会话记录（session.systemPrompt），
 *   变更经 startupFingerprint 漂移检测在下一次 spawn 生效（spawn 期冻结）；
 * - 空闲挂起走 idle sweeper（常量阈值），切换队友由视图调 suspendDm 立即挂起；
 * - DM 全程不产生 Ticket：不经 superAgent 通路，也不发 team 写命令。
 *
 * 模型与权限是创建期快照 + 指令刷新：模型一旦建立以 DM 输入框为准（与普通
 * 会话同一口径），权限档位创建时从队友 permissionProfile 落到会话记录，
 * 之后由会话级权限选择器接管。
 */
import { defineStore } from 'pinia'
import { api } from '@/services/electronAPI'
import { createTeammateDmIdleSuspend } from '@/lib/teammateDmIdleSuspend'
import { teammateDmSessionId } from '@/utils/teammateDmSessionId'
import { useChatSessionStore } from './chatSession'
import { useTurnStore, type MessageAttachments } from './turn'
import type { TeammateSummary } from '@/shared/channels/team'
import type { Session } from '@/types'

export const useTeamDmStore = defineStore('teamDm', () => {
  const sessionStore = useChatSessionStore()
  const turnStore = useTurnStore()

  /** ensureDmSession 的 per-teammate single-flight：并发发送共享同一次创建。 */
  const ensureInFlight = new Map<string, Promise<Session>>()

  function dmSessionByTeammate(teammateId: string): Session | null {
    return (
      sessionStore.sessions.find(
        session => session.sessionType === 'teammateDm' && session.dmTeammateId === teammateId,
      ) ?? null
    )
  }

  /** 队友快照刷新：指令与推理档位每次 ensure 都对齐最新（下一次 spawn 生效）。 */
  function refreshTeammateSnapshot(session: Session, teammate: TeammateSummary): void {
    let changed = false
    if (session.systemPrompt !== teammate.instructions) {
      session.systemPrompt = teammate.instructions
      changed = true
    }
    if (session.reasoningEffort !== teammate.reasoningEffort) {
      session.reasoningEffort = teammate.reasoningEffort
      changed = true
    }
    if (changed) sessionStore.saveToStorage()
  }

  /**
   * 按需创建（或找回）队友的 DM 会话。不 spawn 引擎、不抢主聊天的
   * currentSession；会话 id 由 teammateId 派生，跨重启稳定 —— 引擎按该 id
   * 落转录，重启后打开同一队友即接上历史。
   */
  async function ensureDmSession(teammate: TeammateSummary): Promise<Session> {
    const existing = dmSessionByTeammate(teammate.id)
    if (existing) {
      refreshTeammateSnapshot(existing, teammate)
      return existing
    }
    const inFlight = ensureInFlight.get(teammate.id)
    if (inFlight) return inFlight

    const promise = (async () => {
      const sessionId = await teammateDmSessionId(teammate.id)
      // 派生期间可能被并发调用抢先建好（同 id 不同入口）；先认领再创建
      const claimed = sessionStore.getSession(sessionId)
      if (claimed?.sessionType === 'teammateDm') {
        refreshTeammateSnapshot(claimed, teammate)
        return claimed
      }
      const session = sessionStore.createSession(
        teammate.name,
        teammate.directoryBindings[0],
        sessionId,
        { sessionType: 'teammateDm', activate: false },
      )
      session.dmTeammateId = teammate.id
      // DM 的人格来自队友指令，不继承全局输入框的 agent 选择
      delete session.agent
      session.systemPrompt = teammate.instructions
      session.reasoningEffort = teammate.reasoningEffort
      session.model = teammate.model
      session.permissionMode = teammate.permissionProfile
      sessionStore.saveToStorage()
      return session
    })()

    ensureInFlight.set(teammate.id, promise)
    try {
      return await promise
    } finally {
      if (ensureInFlight.get(teammate.id) === promise) ensureInFlight.delete(teammate.id)
    }
  }

  /** 空闲挂起 sweep：进程停止、engineSessionId 与转录保留，下次发送自动 resume。 */
  const idleSuspend = createTeammateDmIdleSuspend({
    isBusy: sessionId => turnStore.getIsLoading(sessionId),
    suspend: sessionId => void suspendEngineSession(sessionId),
  })

  async function suspendEngineSession(sessionId: string): Promise<void> {
    // 桥接缺失（非桌面降级）时没有进程可挂起：不动状态，否则会话记录
    // 谎称 suspended 而实际进程还在（或根本不存在）
    const suspend = api.claudeCode?.suspendSession
    if (!suspend) return
    try {
      await suspend(sessionId)
      const session = sessionStore.getSession(sessionId)
      if (session) {
        session.processStatus = 'suspended'
        sessionStore.saveToStorage()
      }
    } catch (err) {
      console.warn('[teamDm] suspend session failed:', err)
    }
  }

  /**
   * 发送 DM 消息：归档队友拒绝（PA-07 遗留验收项：归档后只读）；
   * 其余走 turn 管线，首条消息触发引擎 spawn。
   */
  async function sendDmMessage(
    teammate: TeammateSummary,
    content: string,
    userMessageContent?: string,
    attachments?: MessageAttachments,
  ): Promise<void> {
    if (teammate.archivedAt !== null) return
    const session = await ensureDmSession(teammate)
    idleSuspend.touch(session.id)
    await turnStore.sendMessage(content, userMessageContent, attachments, {
      sessionId: session.id,
    })
  }

  /** 停止该 DM 当前这轮回复（用户主动纠正方向）。 */
  async function abortDm(teammateId: string): Promise<void> {
    const session = dmSessionByTeammate(teammateId)
    if (!session) return
    await turnStore.abort(session.id)
  }

  /**
   * 切换队友 / 关闭 DM tab 时挂起当前 DM：轮次在飞时跳过（砍掉会丢流式回复），
   * 由 idle sweeper 在收尾后按空闲阈值挂起。
   */
  function suspendDm(teammateId: string): void {
    const session = dmSessionByTeammate(teammateId)
    if (!session) return
    idleSuspend.suspendNow(session.id)
  }

  return {
    dmSessionByTeammate,
    ensureDmSession,
    sendDmMessage,
    abortDm,
    suspendDm,
  }
})
