import { ref, computed, readonly } from 'vue'
import type { Ref } from 'vue'

/** 暂存/草稿的载荷形状（ChatInput 与 store 共用的结构契约）。 */
export interface PromptStashData {
  text: string
  attachments: { name: string; path: string; isFolder: boolean }[]
  images: { id: string; name: string; type: 'image'; mimeType: string; previewUrl: string; data: string }[]
  quotes?: { id: string; text: string }[]
  editorHtml: string
}

export interface PromptStateDeps {
  currentSessionId: Ref<string | null>
}

/**
 * 输入框侧的易失状态：Prompt Stash、per-session 草稿、新会话草稿镜像、
 * 会话加载态与 Diff 面板触发计数。
 *
 * 这些状态只活在内存里、不与引擎交互，抽成独立 slice 后 store 本体只保留编排。
 */
export function createPromptStateSlice(deps: PromptStateDeps) {
  const { currentSessionId } = deps

  // ────────────────────────────────────────────────────────────────────
  // Prompt Stash
  // ────────────────────────────────────────────────────────────────────
  const sessionStash = ref<Map<string, PromptStashData>>(new Map())

  function stashPrompt(sessionId: string, data: PromptStashData) {
    sessionStash.value.set(sessionId, data)
  }

  function getStash(sessionId: string): PromptStashData | undefined {
    return sessionStash.value.get(sessionId)
  }

  function clearStash(sessionId: string) {
    sessionStash.value.delete(sessionId)
  }

  function hasStash(sessionId: string): boolean {
    return sessionStash.value.has(sessionId)
  }

  // ── Per-session input drafts ──
  // 未发送的输入框草稿（自动保存），与 sessionStash（Ctrl+S 暂存）分离：
  // stash 会在回合结束后被自动发送，草稿绝不能被自动发送。
  const sessionDrafts = ref<Map<string, PromptStashData>>(new Map())

  function saveDraft(sessionId: string, data: PromptStashData) {
    sessionDrafts.value.set(sessionId, data)
  }

  function getDraft(sessionId: string): PromptStashData | undefined {
    return sessionDrafts.value.get(sessionId)
  }

  function clearDraft(sessionId: string) {
    sessionDrafts.value.delete(sessionId)
  }

  // ── New-chat draft mirror ──
  // "新对话"每次点击都生成新 session id，per-session 草稿无法再被找回。
  // mirror 记录草稿及其归属会话，供后续新建/切回空会话时恢复。
  const newChatDraft = ref<{ ownerSessionId: string | null; data: PromptStashData } | null>(null)

  function setNewChatDraft(ownerSessionId: string | null, data: PromptStashData) {
    newChatDraft.value = { ownerSessionId, data }
  }

  function getNewChatDraft() {
    return newChatDraft.value
  }

  function clearNewChatDraft() {
    newChatDraft.value = null
  }

  // Diff 面板触发
  const diffPanelTrigger = ref(0)
  function triggerDiffPanel() {
    diffPanelTrigger.value++
  }

  // ========== 优化: 即时UI反馈 + 异步数据加载 ==========
  const sessionLoadingStates = ref<Map<string, boolean>>(new Map())

  function setSessionLoading(sessionId: string, loading: boolean) {
    const newMap = new Map(sessionLoadingStates.value)
    if (loading) {
      newMap.set(sessionId, true)
    } else {
      newMap.delete(sessionId)
    }
    sessionLoadingStates.value = newMap
  }

  function isSessionLoading(sessionId: string): boolean {
    return sessionLoadingStates.value.get(sessionId) ?? false
  }

  const isLoading = computed(() =>
    currentSessionId.value ? (sessionLoadingStates.value.get(currentSessionId.value) ?? false) : false
  )

  function getIsLoading(sessionId: string | null | undefined): boolean {
    if (!sessionId) return false
    return sessionLoadingStates.value.get(sessionId) ?? false
  }

  return {
    sessionStash: readonly(sessionStash),
    stashPrompt,
    getStash,
    clearStash,
    hasStash,
    saveDraft,
    getDraft,
    clearDraft,
    newChatDraft: readonly(newChatDraft),
    setNewChatDraft,
    getNewChatDraft,
    clearNewChatDraft,
    diffPanelTrigger: readonly(diffPanelTrigger),
    triggerDiffPanel,
    sessionLoadingStates: readonly(sessionLoadingStates),
    setSessionLoading,
    isSessionLoading,
    isLoading,
    getIsLoading,
  }
}

export type PromptStateSlice = ReturnType<typeof createPromptStateSlice>
