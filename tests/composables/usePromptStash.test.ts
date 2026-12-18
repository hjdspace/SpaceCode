/**
 * usePromptStash composable tests
 *
 * Tests the prompt stash/restore logic extracted from ChatInput.vue:
 * - Stash decision (has content → stash, empty → restore)
 * - Stash data structure
 * - Per-session draft save/load decisions (session switch / page navigation)
 */
import { describe, it, expect } from 'vitest'
import {
  resolveDraftSave,
  resolveDraftLoad,
  isMirrorUsable,
} from '@/composables/usePromptStash'

// ── Pure logic functions ─────────────────────────────────────────

interface StashData {
  text: string
  attachments: Array<{ name: string; path: string; isFolder: boolean }>
  images: Array<{ id: string; name: string }>
  editorHtml: string
}

/**
 * Determine stash action based on current state
 */
function resolveStashAction(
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

/**
 * Create stash data from current editor state
 */
function createStashData(
  text: string,
  attachments: Array<{ name: string; path: string; isFolder: boolean }>,
  images: Array<{ id: string; name: string }>,
  editorHtml: string
): StashData {
  return {
    text,
    attachments: attachments.map(f => ({ ...f })),
    images: images.map(img => ({ ...img })),
    editorHtml,
  }
}

// ── Tests ────────────────────────────────────────────────────────

describe('usePromptStash - pure logic', () => {
  describe('stash action resolution', () => {
    it('should stash when there is content', () => {
      expect(resolveStashAction('hello', false, false, false)).toBe('stash')
    })

    it('should stash when there are attachments', () => {
      expect(resolveStashAction('', true, false, false)).toBe('stash')
    })

    it('should stash when there are images', () => {
      expect(resolveStashAction('', false, true, false)).toBe('stash')
    })

    it('should restore when empty and stash exists', () => {
      expect(resolveStashAction('', false, false, true)).toBe('restore')
    })

    it('should do nothing when empty and no stash', () => {
      expect(resolveStashAction('', false, false, false)).toBe('none')
    })

    it('should stash when has content even if stash exists (overwrite)', () => {
      expect(resolveStashAction('text', false, false, true)).toBe('stash')
    })

    it('should treat whitespace-only as empty', () => {
      expect(resolveStashAction('   ', false, false, true)).toBe('restore')
    })
  })

  describe('stash data creation', () => {
    it('should create stash data with copies of attachments', () => {
      const attachments = [{ name: 'a.ts', path: '/a.ts', isFolder: false }]
      const images = [{ id: '1', name: 'img.png' }]
      const stash = createStashData('hello', attachments, images, '<p>hello</p>')

      expect(stash.text).toBe('hello')
      expect(stash.attachments).toEqual(attachments)
      expect(stash.images).toEqual(images)
      expect(stash.editorHtml).toBe('<p>hello</p>')

      // Verify copies
      expect(stash.attachments).not.toBe(attachments)
      expect(stash.images).not.toBe(images)
    })
  })

  describe('resolveDraftSave', () => {
    it('saves the session draft only (no mirror) for a real session — even a message-less one', () => {
      // 旧行为会给 0 条消息的会话再复制一份镜像（sessionMessageCount === 0），
      // 正是它让新对话继承上一个对话没发出去的文字和图片附件。
      expect(resolveDraftSave(true, 's1', undefined)).toEqual({
        saveDraft: true,
        saveMirror: false,
        clearMirror: false,
      })
    })

    it('saves only mirror when no session exists yet', () => {
      expect(resolveDraftSave(true, null, undefined)).toEqual({
        saveDraft: false,
        saveMirror: true,
        clearMirror: false,
      })
    })

    it('clears session draft when editor is empty', () => {
      expect(resolveDraftSave(false, 's1', undefined)).toEqual({
        saveDraft: false,
        saveMirror: false,
        clearMirror: false,
      })
    })

    it('clears mirror when editor is empty and mirror belongs to the session being left', () => {
      expect(resolveDraftSave(false, 's1', 's1')).toEqual({
        saveDraft: false,
        saveMirror: false,
        clearMirror: true,
      })
    })

    it('does not clear mirror owned by another session', () => {
      expect(resolveDraftSave(false, 's2', 's1')).toEqual({
        saveDraft: false,
        saveMirror: false,
        clearMirror: false,
      })
    })

    it('clears the no-session mirror once a real session took the draft over', () => {
      expect(resolveDraftSave(false, 's1', null)).toEqual({
        saveDraft: false,
        saveMirror: false,
        clearMirror: true,
      })
      expect(resolveDraftSave(true, 's1', null)).toEqual({
        saveDraft: true,
        saveMirror: false,
        clearMirror: true,
      })
    })

    it('clears mirror owned by null when leaving no session', () => {
      expect(resolveDraftSave(false, null, null)).toEqual({
        saveDraft: false,
        saveMirror: false,
        clearMirror: true,
      })
    })
  })

  describe('resolveDraftLoad', () => {
    it('prefers the session draft', () => {
      expect(resolveDraftLoad(true, true, true)).toBe('draft')
    })

    it('falls back to Ctrl+S stash when no draft', () => {
      expect(resolveDraftLoad(false, true, true)).toBe('stash')
    })

    it('falls back to mirror when no draft/stash and mirror usable', () => {
      expect(resolveDraftLoad(false, false, true)).toBe('mirror')
    })

    it('clears when nothing is available', () => {
      expect(resolveDraftLoad(false, false, false)).toBe('clear')
    })
  })

  describe('isMirrorUsable', () => {
    it('is usable when owner session is null (typed before any session)', () => {
      expect(isMirrorUsable(null, false, 'new')).toBe(true)
    })

    it('is usable when the target is the owner session itself', () => {
      expect(isMirrorUsable('s1', true, 's1')).toBe(true)
    })

    it('is usable when the owner session is gone (draft has nowhere else to live)', () => {
      expect(isMirrorUsable('s1', false, 'new')).toBe(true)
    })

    it('is NOT usable while the owner session still exists — its draft belongs to it', () => {
      // 归属会话还活着（哪怕 0 条消息）时把草稿画到别的会话上，新对话就会继承
      // 上一个对话没发出去的文字/图片。
      expect(isMirrorUsable('s1', true, 'new')).toBe(false)
      expect(isMirrorUsable('s1', true, null)).toBe(false)
    })
  })
})
