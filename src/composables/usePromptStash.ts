/**
 * usePromptStash - Prompt stash/restore logic extracted from ChatInput.vue
 *
 * Manages:
 * - Stash decision (has content → stash, empty → restore)
 * - Stash data creation
 * - Stash hint display
 */
import { ref } from 'vue'
import { useChatSessionStore } from '@/stores/chatSession'
import type { Attachment, ImageAttachment, TextQuoteAttachment } from '@/composables/types'

// ── Pure logic (exported for testing) ──────────────────────────

export interface StashData {
  text: string
  attachments: Attachment[]
  images: ImageAttachment[]
  quotes?: TextQuoteAttachment[]
  editorHtml: string
}

/** Determine stash action based on current state */
export function resolveStashAction(
  content: string,
  hasAttachments: boolean,
  hasImages: boolean,
  hasExistingStash: boolean
): 'stash' | 'restore' | 'none' {
  const hasContent = content.trim().length > 0 || hasAttachments || hasImages
  if (!hasContent && hasExistingStash) return 'restore'
  if (hasContent) return 'stash'
  return 'none'
}

/** Create stash data from current editor state */
export function createStashData(
  text: string,
  attachments: Attachment[],
  images: ImageAttachment[],
  editorHtml: string,
  quotes: TextQuoteAttachment[] = []
): StashData {
  return {
    text,
    attachments: attachments.map(f => ({ ...f })),
    images: images.map(img => ({ ...img })),
    quotes: quotes.map(q => ({ ...q })),
    editorHtml,
  }
}

// ── Per-session draft save/load decisions ──────────────────────
//
// Drafts (auto-saved unsent input) live in their own storage, separate from
// the Ctrl+S stash: the stash is auto-SENT when a turn completes, a draft
// must never be. Drafts are keyed by the session the editor content belongs
// to, not the global current session (which may already point at the next
// session by the time the draft is saved).
//
// The "new chat" mirror only bridges the one transition that has no session
// slot to live in: text typed BEFORE any session exists (welcome screen, then
// opening a project creates the session). Every "new chat" click creates a
// real session that stays in the sidebar, so its draft is already reachable
// by its own key — mirroring it as well is what made drafts (and their image
// attachments) reappear in unrelated conversations.

export interface DraftSaveDecision {
  saveDraft: boolean
  saveMirror: boolean
  clearMirror: boolean
}

/**
 * Decide where the current editor draft goes when leaving session `sid`.
 * An empty editor always clears the session draft (it was sent or deleted).
 * @param hasContent editor has text or attachments
 * @param sid session the editor content belongs to (null = no session yet)
 * @param existingMirrorOwner owner of the current new-chat mirror
 *   (undefined = no mirror exists)
 */
export function resolveDraftSave(
  hasContent: boolean,
  sid: string | null,
  existingMirrorOwner: string | null | undefined
): DraftSaveDecision {
  const hasMirror = existingMirrorOwner !== undefined
  const mirrorOwner = existingMirrorOwner ?? null
  // 空编辑器：草稿已被发送或删除，属于它的镜像一并作废。
  const mirrorOwnedHere = hasMirror && mirrorOwner === (sid ?? null)
  // 无会话时敲的草稿被某个会话接手后，镜像 owner 仍是 null：离开任何会话都要
  // 作废它，否则它永远"有效"，下一次新建对话还会再冒出来一次。
  const mirrorFromNoSession = hasMirror && mirrorOwner === null

  if (!hasContent) {
    return {
      saveDraft: false,
      saveMirror: false,
      clearMirror: mirrorOwnedHere || mirrorFromNoSession,
    }
  }
  if (!sid) {
    return { saveDraft: false, saveMirror: true, clearMirror: false }
  }
  // 有会话时草稿归 per-session 槽位，不再复制进镜像 —— 否则新建对话会连带
  // 继承上一个对话没发出去的文字和图片附件。
  return { saveDraft: true, saveMirror: false, clearMirror: mirrorFromNoSession }
}

export type DraftLoadAction = 'draft' | 'stash' | 'mirror' | 'clear'

/**
 * Decide what to put in the editor when entering a session.
 * Priority: session draft > Ctrl+S stash (legacy restore) > new-chat mirror > clear.
 * @param mirrorUsable mirror exists AND is valid AND target session is fresh
 */
export function resolveDraftLoad(
  hasDraft: boolean,
  hasStash: boolean,
  mirrorUsable: boolean
): DraftLoadAction {
  if (hasDraft) return 'draft'
  if (hasStash) return 'stash'
  if (mirrorUsable) return 'mirror'
  return 'clear'
}

/**
 * Entering `targetSessionId`, is the mirror's draft allowed to be painted here?
 * Owner null = typed before any session existed (the mirror's only real job);
 * owner === target = coming back to the very session that owns the draft;
 * owner gone = the draft has nowhere else to live.
 *
 * An owner that still exists disqualifies the mirror even when it has no
 * messages yet: its draft sits in its own per-session slot, and copying it
 * here is exactly how an unsent image ended up riding along in a brand-new
 * conversation.
 */
export function isMirrorUsable(
  ownerSessionId: string | null,
  ownerSessionExists: boolean,
  targetSessionId: string | null
): boolean {
  if (!ownerSessionId) return true
  if (ownerSessionId === targetSessionId) return true
  return !ownerSessionExists
}

// ── Composable ─────────────────────────────────────────────────

export function usePromptStash() {
  const sessionStore = useChatSessionStore()
  const showStashHint = ref(false)

  function handleStash(
    content: string,
    attachedFiles: Attachment[],
    attachedImages: ImageAttachment[],
    editorHtml: string,
    onClear: () => void,
    onRestore: () => void,
    attachedQuotes: TextQuoteAttachment[] = []
  ) {
    const sid = sessionStore.currentSessionId
    if (!sid) return

    const action = resolveStashAction(
      content,
      attachedFiles.length > 0,
      attachedImages.length > 0,
      sessionStore.hasStash(sid)
    )

    if (action === 'restore') {
      onRestore()
      return
    }

    if (action === 'stash') {
      const stash = createStashData(content, attachedFiles, attachedImages, editorHtml, attachedQuotes)
      sessionStore.stashPrompt(sid, stash)
      onClear()
      showStashHint.value = true
      setTimeout(() => { showStashHint.value = false }, 2500)
    }
  }

  function restoreStash(
    editorRef: HTMLElement | null,
    onRestoreFiles: (files: Attachment[]) => void,
    onRestoreImages: (images: ImageAttachment[]) => void,
    onRestoreText: (text: string) => void,
    onFocus: () => void,
    onRestoreQuotes?: (quotes: TextQuoteAttachment[]) => void
  ) {
    const sid = sessionStore.currentSessionId
    if (!sid) return

    const stash = sessionStore.getStash(sid)
    if (!stash) return

    if (editorRef && stash.editorHtml) {
      editorRef.innerHTML = stash.editorHtml
    }

    onRestoreFiles(stash.attachments.map(f => ({ ...f })))
    onRestoreImages(stash.images.map(img => ({ ...img })))
    onRestoreQuotes?.(stash.quotes?.map(q => ({ ...q })) ?? [])
    onRestoreText(stash.text)

    sessionStore.clearStash(sid)
    showStashHint.value = false
    onFocus()
  }

  return {
    showStashHint,
    handleStash,
    restoreStash,
  }
}
