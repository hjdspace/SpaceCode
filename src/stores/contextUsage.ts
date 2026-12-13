import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { Message } from '@/types'
import type { ContextUsageSnapshot } from '@/types/contextUsage'
import type { ContextUsageRuntimeState } from '@/shared/contextUsage'
import {
  buildFallbackSnapshot,
  buildSnapshotFromRuntimeState,
} from '@/utils/contextUsage'
import { api } from '@/services/electronAPI'
import { useChatSessionStore } from '@/stores/chatSession'
import { useTurnStore } from '@/stores/turn'
import { useSettingsStore } from '@/stores/settings'

export type CompactRequestResult = { ok: true } | { ok: false; reason?: string }

export const useContextUsageStore = defineStore('contextUsage', () => {
  const snapshot = ref<ContextUsageSnapshot | null>(null)
  /** 主进程按会话广播的用量与压缩状态（#166）。 */
  const runtimeStates = ref<Record<string, ContextUsageRuntimeState>>({})
  /** 手动压缩请求在途（主进程的 running 广播会稍后才到）。 */
  const manualCompacting = ref(false)
  let subscribed = false

  /**
   * 压缩结束后的上下文总量（引擎回报的压缩后 token 数）。
   * 压缩刚结束时，最后一条 API usage 仍是压缩前的值；下一次真实 API usage 到达后
   * 由 assistant 域撤掉覆盖。按会话存，切走再切回也还是压缩后的数。
   * 主进程已有记录时不再用这份覆盖（tracker 自己落账压缩后的总量）。
   */
  const compactionTotals = new Map<string, number>()

  const hasData = computed(() => snapshot.value != null)

  /** 当前是否在压缩：主进程的 running 状态优先，其次是本端刚发出的手动请求。 */
  const isCompacting = computed(() => {
    const current = useChatSessionStore().currentSessionId
    if (current && runtimeStates.value[current]?.compaction.status === 'running') return true
    return manualCompacting.value
  })

  function runtimeStateFor(sessionId: string): ContextUsageRuntimeState | null {
    return runtimeStates.value[sessionId] ?? null
  }

  /**
   * 订阅主进程用量广播并拉取已有记录。
   * 桥不存在（H5 / 单元测试 / SSR）时静默退出，芯片退回估算值。
   */
  function ensureRuntimeSubscription() {
    if (subscribed) return
    const claudeCode = api.claudeCode
    if (!claudeCode) return
    subscribed = true
    if (typeof claudeCode.onContextUsage === 'function') {
      claudeCode.onContextUsage(state => applyRuntimeState(state))
    }
    if (typeof claudeCode.getContextUsageStates === 'function') {
      void claudeCode.getContextUsageStates()
        .then(states => {
          for (const state of states) applyRuntimeState(state)
        })
        .catch(() => {
          // 拉取失败不影响估算兜底
        })
    }
  }

  /** 主进程推来一条会话用量：索引它，并同步当前会话的全局快照。 */
  function applyRuntimeState(state: ContextUsageRuntimeState) {
    if (!state?.sessionId) return
    runtimeStates.value = { ...runtimeStates.value, [state.sessionId]: state }
    const current = useChatSessionStore().currentSessionId
    if (state.sessionId === current) {
      snapshot.value = getSnapshot(state.sessionId)
    }
  }

  /**
   * 某会话的用量快照。有主进程的真实读数时以它为准（主聊天与队友 DM 因此拿到同一份数），
   * 主进程尚未测到（新建/恢复会话，totalTokens 为 0 的占位记录）时回退到按消息估算，
   * 并标 isEstimated。
   */
  function getSnapshot(sessionId?: string): ContextUsageSnapshot | null {
    const sid = sessionId ?? useChatSessionStore().currentSessionId
    if (!sid) return null
    const runtime = runtimeStates.value[sid]
    const forcedTotal = compactionTotals.get(sid)
    if (runtime && (forcedTotal != null || !runtime.isEstimated || runtime.totalTokens > 0)) {
      const state = forcedTotal != null
        ? { ...runtime, totalTokens: forcedTotal, isEstimated: false }
        : runtime
      return buildSnapshotFromRuntimeState(state, messagesForSession(sid))
    }
    return buildSnapshotForSession(sid)
  }

  function messagesForSession(sid: string): Message[] {
    const session = useChatSessionStore().sessions.find(s => s.id === sid)
    return session?.messages ?? []
  }

  async function startCompact(): Promise<CompactRequestResult> {
    const sid = useChatSessionStore().currentSessionId
    if (!sid) return { ok: false, reason: 'not-started' }
    if (isCompacting.value) return { ok: false, reason: 'already-running' }

    const claudeCode = api.claudeCode
    manualCompacting.value = true
    try {
      // 受控命令：主进程判定忙碌并回传原因，渲染层不再伪造 /compact 文本。
      if (claudeCode && typeof claudeCode.compactContext === 'function') {
        const result = await claudeCode.compactContext(sid)
        if (result?.ok) return { ok: true }
        return { ok: false, reason: result?.reason }
      }
      // 桥不支持受控命令（H5 / 旧版主进程）时保留原来的路径。
      await useTurnStore().sendMessage('/compact')
      return { ok: true }
    } catch {
      return { ok: false, reason: 'failed' }
    } finally {
      manualCompacting.value = false
    }
  }

  /**
   * 快照全部由主进程记录驱动；没有记录时按消息估算: 每轮 API 的真实 usage 落在消息
   * metadata 上, 窗口来自设置页, 分类明细由 buildFallbackSnapshot 摊出并标 isEstimated.
   * 这里不发 get_context_usage 控制请求 —— CLI 的 stdin 循环是串行的, 那个请求会占住
   * 循环几分钟, 把用户消息堵在后面.
   */
  function refresh(sessionId?: string) {
    const sid = sessionId ?? useChatSessionStore().currentSessionId
    if (!sid) {
      snapshot.value = null
      return
    }
    snapshot.value = getSnapshot(sid)
  }

  function buildSnapshotForSession(sid: string): ContextUsageSnapshot {
    const sessionStore = useChatSessionStore()
    const settingsStore = useSettingsStore()
    const session = sessionStore.sessions.find(s => s.id === sid)
    // 模型优先级与引擎启动解析（chatSession.initClaudeCodeSession）对齐：
    // session.model > lastSelectedModel（输入框最近一次选择，跨重启持久化）> config.model。
    // 引擎链里的 _pendingModelChoice 由 switchModel 与 lastSelectedModel 双写同值，
    // 故此处无需读该私有暂存值。不引入 lastSelectedModel 的话，未发消息的新会话
    // 会跳过输入框选择，直接回退到 config.model 槽位，用量面板与输入框显示的模型不一致。
    const model =
      session?.model ||
      settingsStore.lastSelectedModel ||
      settingsStore.config.model ||
      'claude-sonnet-4-6'
    const userCtxOverride = settingsStore.getContextWindowOverride(model)
    const forcedTotal = compactionTotals.get(sid)
    return buildFallbackSnapshot(session?.messages ?? [], model, userCtxOverride, forcedTotal)
  }

  function clear() {
    snapshot.value = null
  }

  /**
   * 压缩完成：用引擎回报的压缩后 token 数刷新快照，让芯片立即显示压缩后的占用。
   * 只更新当前显示的会话 —— 后台会话压缩不要抢全局芯片。
   */
  function applyCompactionResult(sessionId: string, totalTokens: number) {
    if (!sessionId || !Number.isFinite(totalTokens) || totalTokens <= 0) return
    compactionTotals.set(sessionId, Math.round(totalTokens))
    applyFallback(sessionId)
  }

  /** 新的真实 API usage 已落账：撤掉压缩后的占位值，回到按 usage 计算。 */
  function clearCompactionResult(sessionId: string) {
    compactionTotals.delete(sessionId)
  }

  /**
   * Streaming-time update. Same computation as {@link refresh}, but refuses to
   * adopt a session other than the one currently displayed —— 对照的是
   * chatSession.currentSessionId 而不是"上次 refresh 过的会话"：切换到一个
   * 正在跑任务的会话时若 refresh 被跳过，旧的 lastFetched 绑定会让整个回合
   * 期间的流式更新全部被拒，芯片停在别的会话的用量上。
   */
  function applyFallback(sessionId?: string) {
    const sid = sessionId ?? useChatSessionStore().currentSessionId
    if (!sid) return
    if (useChatSessionStore().currentSessionId !== sid) return
    snapshot.value = getSnapshot(sid)
  }

  ensureRuntimeSubscription()

  return {
    snapshot,
    runtimeStates,
    hasData,
    isCompacting,
    ensureRuntimeSubscription,
    applyRuntimeState,
    getRuntimeState: runtimeStateFor,
    getSnapshot,
    refresh,
    applyFallback,
    applyCompactionResult,
    clearCompactionResult,
    clear,
    startCompact,
  }
})
