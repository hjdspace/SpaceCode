import { ref, readonly } from 'vue'
import type { Ref } from 'vue'
import type { Session } from '@/types'
import type { PendingWorkRouting, RankedCandidate, RoutingSuggestion, WorkAssistantBinding, WorkRoutingFailure } from '@/types/workRouting'

export interface WorkRoutingSliceDeps {
  currentSessionId: Ref<string | null>
  getSession: (sessionId: string | null | undefined) => Session | null
  saveToStorage: () => void
  switchWorkAssistant: (assistant: WorkAssistantBinding, targetSessionId?: string) => Promise<void>
  /** 办公助手路由总开关（settingsStore.routerConfig.enabled）。 */
  isRouterEnabled: () => boolean
}

/**
 * 办公助手首消息路由域：只持有「能不能路由」「等待/候选状态」「绑定并落盘」
 * 三件可观察状态；决策在 services/assistantRouter，编排在 composables/useWorkRouting。
 */
export function createWorkRoutingSlice(deps: WorkRoutingSliceDeps) {
  const { currentSessionId, getSession, saveToStorage, switchWorkAssistant, isRouterEnabled } = deps

  // 扣住的消息与等待 UI 都是易失的：只活在内存里，重启后未决会话下次发送重新路由。
  const pendingWorkRouting = ref<Map<string, PendingWorkRouting>>(new Map())
  /** 从失败形态候选卡打开画廊时记下的会话：画廊点选应就地绑定而非新建会话。 */
  const routingGalleryTarget = ref<string | null>(null)
  // AbortController / 尝试序号 / 完成锁不进响应式状态（不可序列化，也不需要驱动 UI）
  const routingControllers = new Map<string, AbortController>()
  const routingCompletionLocks = new Set<string>()
  let routingAttemptSeq = 0

  function abortRoutingController(sessionId: string) {
    const controller = routingControllers.get(sessionId)
    if (!controller) return
    routingControllers.delete(sessionId)
    controller.abort()
  }

  /** 切走某个会话前的统一动作：中止它的在途路由（卡片留在原会话等待点选）。 */
  function abortRoutingBeforeSwitch(nextSessionId?: string | null) {
    const previous = currentSessionId.value
    if (previous && previous !== nextSessionId) abortWorkRouting(previous)
  }

  function getPendingWorkRouting(sessionId?: string | null): PendingWorkRouting | undefined {
    if (!sessionId) return undefined
    return pendingWorkRouting.value.get(sessionId)
  }

  /**
   * 拦截条件：work 模式 + 空通用会话 + 未绑定助手 + 未决策 + 开关开启。
   * 手动选过助手（画廊/快捷卡）或已有任意消息的会话天然不满足。
   * 遗留空 work 会话（升级前创建、无 workRoutable 标记）同样参与路由——
   * 空会话被路由不会对用户造成任何损害，反而正是用户期望的行为。
   */
  function shouldRouteWorkFirstMessage(sessionId?: string): boolean {
    const id = sessionId ?? currentSessionId.value
    const session = getSession(id)
    if (!session) return false
    if (session.mode !== 'work') return false
    if (session.assistantId || session.workRouting) return false
    if (session.ephemeral || session.observedSession) return false
    if (session.messages.length > 0) return false
    if (id && pendingWorkRouting.value.has(id)) return false
    return isRouterEnabled()
  }

  /** 扣住首消息并进入「正在匹配」；返回本次尝试的取消信号与序号。 */
  function beginWorkRouting(input: {
    sessionId: string
    content: string
    messageContent: string
    userContent?: string
    attachments: PendingWorkRouting['attachments']
  }): { signal: AbortSignal; attempt: number } {
    abortRoutingController(input.sessionId)
    const attempt = ++routingAttemptSeq
    const controller = new AbortController()
    routingControllers.set(input.sessionId, controller)
    pendingWorkRouting.value.set(input.sessionId, {
      sessionId: input.sessionId,
      content: input.content,
      messageContent: input.messageContent,
      userContent: input.userContent,
      attachments: {
        files: input.attachments.files.map(file => ({ ...file })),
        images: input.attachments.images.map(image => ({ ...image })),
      },
      phase: 'matching',
      ranked: [],
      suggestions: [],
      attempt,
      at: Date.now(),
    })
    return { signal: controller.signal, attempt }
  }

  /**
   * 决策收口为候选卡（低置信 ranked / 失败形态）。过期尝试的结果直接丢弃；
   * 已被取消/切换会话置为候选卡的，这里只补充内容（如库序建议），不覆盖既有相位。
   */
  function setWorkRoutingCandidates(
    sessionId: string,
    input: {
      attempt?: number
      ranked?: RankedCandidate[]
      failure?: WorkRoutingFailure
      suggestions?: RoutingSuggestion[]
    },
  ) {
    const pending = pendingWorkRouting.value.get(sessionId)
    if (!pending) return
    if (input.attempt !== undefined && pending.attempt !== input.attempt) return
    pending.phase = 'candidates'
    if (input.ranked) pending.ranked = input.ranked
    if (input.failure) pending.failure = input.failure
    if (input.suggestions) pending.suggestions = input.suggestions
    abortRoutingController(sessionId)
  }

  /**
   * 中止在途路由：用户取消、切换会话、停止都走这里。
   * 卡片留在原位转成失败形态等待点选 —— 不静默丢消息，也不卡死。
   */
  function abortWorkRouting(sessionId: string) {
    const pending = pendingWorkRouting.value.get(sessionId)
    abortRoutingController(sessionId)
    if (!pending || pending.phase !== 'matching') return
    pending.phase = 'candidates'
    pending.failure = 'abort'
  }

  /** 高置信自动绑定 / 卡片点选的共同收口：就地绑定 + 落盘决策快照 + 清掉等待态。 */
  async function completeWorkRouting(
    sessionId: string,
    input: {
      attempt?: number
      outcome: 'auto' | 'picked'
      assistant: WorkAssistantBinding
      ranked?: ReadonlyArray<{ name: string; score: number }>
    },
  ): Promise<boolean> {
    const pending = pendingWorkRouting.value.get(sessionId)
    if (!pending) return false
    if (input.attempt !== undefined && pending.attempt !== input.attempt) return false
    if (input.outcome === 'auto' && pending.phase !== 'matching') return false
    if (input.outcome === 'picked' && pending.phase !== 'candidates') return false

    await switchWorkAssistant(input.assistant, sessionId)
    const session = getSession(sessionId)
    if (!session) return false
    session.workRouting = {
      outcome: input.outcome,
      assistant: input.assistant.name,
      ranked: (input.ranked ?? pending.ranked).map(entry => ({ name: entry.name, score: entry.score })),
      at: Date.now(),
    }
    pendingWorkRouting.value.delete(sessionId)
    abortRoutingController(sessionId)
    if (routingGalleryTarget.value === sessionId) routingGalleryTarget.value = null
    saveToStorage()
    return true
  }

  /** 「通用对话」出口：不绑定助手，会话以无助手配置启动。 */
  function completeGeneralWorkRouting(sessionId: string, input?: { attempt?: number }): boolean {
    const pending = pendingWorkRouting.value.get(sessionId)
    if (!pending) return false
    if (input?.attempt !== undefined && pending.attempt !== input.attempt) return false
    const session = getSession(sessionId)
    if (!session) return false
    session.workRouting = {
      outcome: 'general',
      ...(pending.ranked.length > 0
        ? { ranked: pending.ranked.map(entry => ({ name: entry.name, score: entry.score })) }
        : {}),
      at: Date.now(),
    }
    pendingWorkRouting.value.delete(sessionId)
    abortRoutingController(sessionId)
    if (routingGalleryTarget.value === sessionId) routingGalleryTarget.value = null
    saveToStorage()
    return true
  }

  /** 会话删除/不可路由时的清理：丢弃扣住的消息与在途请求。 */
  function clearWorkRouting(sessionId: string) {
    abortRoutingController(sessionId)
    pendingWorkRouting.value.delete(sessionId)
    if (routingGalleryTarget.value === sessionId) routingGalleryTarget.value = null
  }

  function tryLockWorkRoutingCompletion(sessionId: string): boolean {
    if (routingCompletionLocks.has(sessionId)) return false
    routingCompletionLocks.add(sessionId)
    return true
  }

  function unlockWorkRoutingCompletion(sessionId: string) {
    routingCompletionLocks.delete(sessionId)
  }

  function setRoutingGalleryTarget(sessionId: string | null) {
    routingGalleryTarget.value = sessionId
  }

  return {
    shouldRouteWorkFirstMessage,
    getPendingWorkRouting,
    beginWorkRouting,
    setWorkRoutingCandidates,
    abortWorkRouting,
    abortRoutingBeforeSwitch,
    completeWorkRouting,
    completeGeneralWorkRouting,
    clearWorkRouting,
    tryLockWorkRoutingCompletion,
    unlockWorkRoutingCompletion,
    routingGalleryTarget: readonly(routingGalleryTarget),
    setRoutingGalleryTarget,
  }
}

export type WorkRoutingSlice = ReturnType<typeof createWorkRoutingSlice>
