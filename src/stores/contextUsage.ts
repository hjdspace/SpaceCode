import { defineStore } from 'pinia'
import { computed, ref } from 'vue'
import type { ContextUsageSnapshot } from '@/types/contextUsage'
import { buildFallbackSnapshot } from '@/utils/contextUsage'
import { useChatSessionStore } from '@/stores/chatSession'
import { useTurnStore } from '@/stores/turn'
import { useSettingsStore } from '@/stores/settings'

export const useContextUsageStore = defineStore('contextUsage', () => {
  const snapshot = ref<ContextUsageSnapshot | null>(null)
  const isCompacting = ref(false)

  /**
   * 压缩结束后的上下文总量（引擎回报的压缩后 token 数）。
   * 压缩刚结束时，最后一条 API usage 仍是压缩前的值；下一次真实 API usage 到达后
   * 由 assistant 域撤掉覆盖。按会话存，切走再切回也还是压缩后的数。
   */
  const compactionTotals = new Map<string, number>()

  const hasData = computed(() => snapshot.value != null)

  /**
   * Start a manual context compaction by sending /compact to the engine.
   * Runs in the background — the modal can be closed while compaction
   * is in progress. When done, refreshes the context snapshot.
   */
  function startCompact() {
    if (isCompacting.value) return
    const turnStore = useTurnStore()
    isCompacting.value = true

    turnStore
      .sendMessage('/compact')
      .then(() => {
        // Compaction completed — refresh context data
        return refresh()
      })
      .catch(() => {
        // Compaction failed — still clear the flag
      })
      .finally(() => {
        isCompacting.value = false
      })
  }

  /**
   * 快照全部由客户端算: 每轮 API 的真实 usage 落在消息 metadata 上, 窗口来自设置页,
   * 分类明细由 buildFallbackSnapshot 用「真实总量 − 对话估算」摊出并标 isEstimated.
   * 这里不发 get_context_usage 控制请求 —— CLI 的 stdin 循环是串行的, 那个请求会占住
   * 循环几分钟, 把用户消息堵在后面.
   */
  function refresh(sessionId?: string) {
    const sid = sessionId ?? useChatSessionStore().currentSessionId
    if (!sid) {
      snapshot.value = null
      return
    }

    snapshot.value = buildSnapshotForSession(sid)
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
    snapshot.value = buildSnapshotForSession(sid)
  }

  return {
    snapshot,
    hasData,
    isCompacting,
    refresh,
    applyFallback,
    applyCompactionResult,
    clearCompactionResult,
    clear,
    startCompact,
  }
})
