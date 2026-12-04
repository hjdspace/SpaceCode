/**
 * useContentEditor - ContentEditable DOM manipulation logic extracted from ChatInput.vue
 *
 * Manages:
 * - Plain text extraction from contenteditable with chip serialization
 * - Mention/command/image chip insertion
 * - Trigger text removal
 * - Paste handling with marker conversion
 * - Cursor management
 * - Auto-resize
 */
import { ref, nextTick } from 'vue'
import { pathBasename, SKILL_CHIP_ICON, TODO_CHIP_ICON } from '@/utils/mention-chips'
import { buildTodoMarker, decodeTodoTitle } from '@/shared/todoReference'
import type { ImageAttachment, Attachment } from '@/composables/types'

// ── Pure logic (exported for testing) ──────────────────────────

/** Get MIME type from file extension */
export function getMimeTypeFromFileName(fileName: string): string {
  const ext = fileName.split('.').pop()?.toLowerCase()
  switch (ext) {
    case 'jpg':
    case 'jpeg': return 'image/jpeg'
    case 'png': return 'image/png'
    case 'gif': return 'image/gif'
    case 'bmp': return 'image/bmp'
    case 'webp': return 'image/webp'
    case 'svg': return 'image/svg+xml'
    default: return 'image/png'
  }
}

/** Parse mention markers from plain text */
export function parseMentionMarkers(text: string): Array<{ kind: 'file' | 'folder' | 'image' | 'todo'; value: string; fullMatch: string; index: number }> {
  const MARKER_RE = /@(file|folder|image|todo):"([^"]+)"/g
  const results: Array<{ kind: 'file' | 'folder' | 'image' | 'todo'; value: string; fullMatch: string; index: number }> = []
  let match: RegExpExecArray | null
  while ((match = MARKER_RE.exec(text)) !== null) {
    results.push({
      kind: match[1] as 'file' | 'folder' | 'image' | 'todo',
      value: match[2],
      fullMatch: match[0],
      index: match.index,
    })
  }
  return results
}

/** SVG innerHTML for chip delete buttons — used by insertMentionChip, insertImageChip, and buildChipElementFromMarker */
const DELETE_BTN_SVG = `<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`

/** Create a chip delete button element with click handler wired to remove the parent chip and sync inputText. */
function createDeleteButton(chip: HTMLElement, onAfterDelete: () => void): HTMLSpanElement {
  const deleteBtn = document.createElement('span')
  deleteBtn.className = 'chip-delete-btn'
  deleteBtn.setAttribute('contenteditable', 'false')
  deleteBtn.innerHTML = DELETE_BTN_SVG
  deleteBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    e.preventDefault()
    const nextSib = chip.nextSibling
    if (nextSib && nextSib.nodeType === Node.TEXT_NODE && nextSib.textContent === '\u00A0') {
      nextSib.remove()
    }
    chip.remove()
    onAfterDelete()
  })
  return deleteBtn
}

/** Serialize a mention chip to its text marker form */
export function serializeMentionChip(path: string, isFolder: boolean): string {
  return isFolder ? `@folder:"${path}" ` : `@file:"${path}" `
}

/** Serialize an image chip to its text marker form */
export function serializeImageChip(imageId: string): string {
  return `@image:"${imageId}" `
}

/** Serialize a todo reference chip to its text marker form */
export function serializeTodoChip(id: string, title: string): string {
  return `${buildTodoMarker(id, title)} `
}

/** Serialize a command chip to its text marker form */
export function serializeCommandChip(name: string, kind: string, source: string): string {
  const cmdName = name.startsWith('/') ? name.slice(1) : name
  return `/cmd:"${cmdName}":${kind}:${source} `
}

/** Serialize quote attachments to blockquote text (sent to the model) */
export function serializeQuoteAttachments(quotes: { text: string }[]): string {
  return quotes
    .map(q => q.text.split('\n').map(line => `> ${line}`).join('\n'))
    .join('\n\n')
}

/** Check if content has meaningful text */
export function hasMeaningfulContent(text: string): boolean {
  return text.trim().length > 0
}

/** Extract display name from path (last segment) */
export function extractDisplayName(path: string): string {
  return path.split(/[/\\]/).pop() || path
}

/**
 * 提交时的文件附件 = 编辑器内联 chip + 输入框卡片里的上传/粘贴文件。
 *
 * 只有 source 为 upload / paste 的卡片附件需要并入：工作区 chip 同时存在于
 * attachedFiles 与 DOM 中，再并一次会重复；而已被删除的 chip 即使还残留
 * 在 attachedFiles 里，也不该继续随消息发出。
 */
export function mergeComposerFiles(mentions: Attachment[], attachedFiles: Attachment[]): Attachment[] {
  const files = mentions.map(f => ({ ...f }))
  for (const file of attachedFiles) {
    if (file.source !== 'upload' && file.source !== 'paste') continue
    if (files.some(f => f.path === file.path)) continue
    files.push({ ...file })
  }
  return files
}

/** Build relative path from working directory and full path */
export function buildRelativePath(workingDirectory: string | undefined, filePath: string): string {
  if (!workingDirectory) return filePath.split(/[/\\]/).pop() || filePath
  return filePath.replace(workingDirectory, '').replace(/^[/\\]/, '')
}

// ── Composable ─────────────────────────────────────────────────

export function useContentEditor(options?: {
  disabled?: () => boolean
}) {
  const editorRef = ref<HTMLElement | null>(null)
  const containerRef = ref<HTMLElement | null>(null)
  const inputText = ref('')

  // ── Text extraction ────────────────────────────────────────────

  /** Extract plain text from contenteditable, replacing chips with markers */
  function getEditorPlainText(): string {
    const editor = editorRef.value
    if (!editor) return ''

    function walkNodes(parent: Node): string {
      let text = ''
      for (const node of Array.from(parent.childNodes)) {
        if (node instanceof Element && node.classList.contains('mention-chip')) {
          const path = node.getAttribute('data-path')
          const imageId = node.getAttribute('data-image-id')
          if (imageId) {
            text += serializeImageChip(imageId)
          } else if (path) {
            const isFolder = node.getAttribute('data-is-folder') === 'true'
            text += serializeMentionChip(path, isFolder)
          }
        } else if (node instanceof Element && node.classList.contains('command-chip')) {
          const command = node.getAttribute('data-command') || ''
          const kind = node.getAttribute('data-kind') || 'slash_command'
          const source = node.getAttribute('data-source') || 'builtin'
          text += serializeCommandChip(command, kind, source)
        } else if (node instanceof Element && node.classList.contains('todo-chip')) {
          const todoId = node.getAttribute('data-todo-id')
          if (todoId) {
            text += serializeTodoChip(todoId, node.getAttribute('data-todo-title') || '')
          }
        } else if (node.nodeType === Node.TEXT_NODE) {
          text += node.textContent || ''
        } else if (node instanceof Element && node.tagName === 'BR') {
          text += '\n'
        } else if (node instanceof Element) {
          text += walkNodes(node)
          if (node.tagName === 'DIV' && node.nextSibling) {
            text += '\n'
          }
        }
      }
      return text
    }

    return walkNodes(editor)
  }

  // ── Cursor management ──────────────────────────────────────────

  /** Extract text before cursor in the contenteditable */
  function getTextBeforeCursor(): string {
    const sel = window.getSelection()
    if (!sel || !sel.rangeCount) return ''
    const range = sel.getRangeAt(0)
    const preRange = range.cloneRange()
    preRange.selectNodeContents(editorRef.value!)
    preRange.setEnd(range.startContainer, range.startOffset)
    return preRange.toString()
  }

  /** Get cursor offset relative to editor text content start */
  function getCursorOffset(): number {
    return getTextBeforeCursor().length
  }

  /** Set cursor to end of editor content */
  function setCursorToEnd() {
    const editor = editorRef.value
    if (!editor) return
    const sel = window.getSelection()
    if (!sel) return
    const range = document.createRange()
    range.selectNodeContents(editor)
    range.collapse(false)
    sel.removeAllRanges()
    sel.addRange(range)
  }

  // ── Chip insertion ─────────────────────────────────────────────

  /** Insert an inline mention chip at current cursor position */
  function insertMentionChip(name: string, path: string, isFolder: boolean) {
    const editor = editorRef.value
    if (!editor) return

    const sel = window.getSelection()
    if (!sel || !sel.rangeCount) return

    const range = sel.getRangeAt(0)
    const chip = document.createElement('span')
    chip.className = `mention-chip${isFolder ? ' is-folder' : ''}`
    chip.setAttribute('contenteditable', 'false')
    chip.setAttribute('data-path', path)
    chip.setAttribute('data-is-folder', String(isFolder))

    const icon = document.createElement('span')
    icon.className = 'chip-icon'
    icon.textContent = isFolder ? '📁' : '📄'

    const nameSpan = document.createElement('span')
    nameSpan.className = 'chip-name'
    nameSpan.textContent = name

    const deleteBtn = createDeleteButton(chip, () => { inputText.value = getEditorPlainText() })

    chip.appendChild(icon)
    chip.appendChild(nameSpan)
    chip.appendChild(deleteBtn)

    range.deleteContents()
    range.insertNode(chip)

    const afterRange = document.createRange()
    afterRange.setStartAfter(chip)
    afterRange.collapse(true)
    sel.removeAllRanges()
    sel.addRange(afterRange)

    const spaceNode = document.createTextNode('\u00A0')
    afterRange.insertNode(spaceNode)

    const finalRange = document.createRange()
    finalRange.setStartAfter(spaceNode)
    finalRange.collapse(true)
    sel.removeAllRanges()
    sel.addRange(finalRange)

    inputText.value = getEditorPlainText()
  }

  /** Todo 引用 chip：标题写进 data 属性，待办被删掉后气泡里仍能显示名字 */
  function buildTodoChipElement(id: string, title: string): HTMLElement {
    const chip = document.createElement('span')
    chip.className = 'todo-chip'
    chip.setAttribute('contenteditable', 'false')
    chip.setAttribute('data-todo-id', id)
    chip.setAttribute('data-todo-title', title)
    chip.setAttribute('title', title)

    const icon = document.createElement('span')
    icon.className = 'chip-icon'
    icon.setAttribute('aria-hidden', 'true')
    icon.innerHTML = TODO_CHIP_ICON

    const nameSpan = document.createElement('span')
    nameSpan.className = 'chip-name'
    nameSpan.textContent = title || id

    chip.appendChild(icon)
    chip.appendChild(nameSpan)
    chip.appendChild(createDeleteButton(chip, () => { inputText.value = getEditorPlainText() }))
    return chip
  }

  /** Insert an inline todo reference chip at current cursor position */
  function insertTodoChip(id: string, title: string) {
    const editor = editorRef.value
    if (!editor) return

    const chip = buildTodoChipElement(id, title)
    const sel = window.getSelection()
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0)
      range.deleteContents()
      range.insertNode(chip)

      const afterRange = document.createRange()
      afterRange.setStartAfter(chip)
      afterRange.collapse(true)
      sel.removeAllRanges()
      sel.addRange(afterRange)

      const spaceNode = document.createTextNode(' ')
      afterRange.insertNode(spaceNode)

      const finalRange = document.createRange()
      finalRange.setStartAfter(spaceNode)
      finalRange.collapse(true)
      sel.removeAllRanges()
      sel.addRange(finalRange)
    } else {
      editor.appendChild(chip)
      editor.appendChild(document.createTextNode(' '))
    }

    inputText.value = getEditorPlainText()
  }

  /** Build a command chip element — shared by slash insertion and paste marker conversion */
  function buildCommandChipElement(name: string, kind: string, source: string): HTMLElement {
    // Text glyphs keep their size and baseline with the editor font better than fixed-size SVGs.
    const sourceIcons: Record<string, string> = {
      builtin: '✦', bundled: '◆', global: '◎', project: '▣', plugin: '⌘', mcp: '⌁',
    }
    const commandIcon = name === 'goal' ? '◎' : (kind === 'agent_skill' ? '✦' : (sourceIcons[source] || sourceIcons.builtin))

    const chip = document.createElement('span')
    chip.className = `command-chip kind-${kind} source-${source}${name === 'goal' ? ' is-goal' : ''}`
    chip.setAttribute('contenteditable', 'false')
    chip.setAttribute('data-command', `/${name}`)
    chip.setAttribute('data-kind', kind)
    chip.setAttribute('data-source', source)

    const iconSpan = document.createElement('span')
    iconSpan.className = 'chip-source-icon'
    if (kind === 'agent_skill') iconSpan.innerHTML = SKILL_CHIP_ICON
    else iconSpan.textContent = commandIcon
    iconSpan.setAttribute('aria-hidden', 'true')

    const labelSpan = document.createElement('span')
    labelSpan.className = 'chip-label'
    labelSpan.textContent = `/${name}`

    chip.appendChild(iconSpan)
    chip.appendChild(labelSpan)
    return chip
  }

  /** Insert an inline command chip at current cursor position */
  function insertCommandChip(
    cmd: { name: string; kind?: string; source?: string },
    options: { replaceBefore?: number } = {},
  ) {
    const editor = editorRef.value
    if (!editor) return

    const sel = window.getSelection()
    if (!sel || !sel.rangeCount) return

    let range = sel.getRangeAt(0)
    if (options.replaceBefore) {
      if (range.startContainer.nodeType !== Node.TEXT_NODE) return
      const endNode = range.startContainer as Text
      const endOffset = range.startOffset
      const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT, null)
      const textNodes: Text[] = []
      let node: Text | null
      while ((node = walker.nextNode() as Text | null)) textNodes.push(node)

      let index = textNodes.indexOf(endNode)
      if (index < 0) return
      let offset = range.startOffset
      let remaining = options.replaceBefore
      while (remaining > 0) {
        const nodeLength = textNodes[index].textContent?.length || 0
        if (offset > nodeLength) return
        const removeLength = Math.min(offset, remaining)
        offset -= removeLength
        remaining -= removeLength
        if (remaining === 0) break
        index -= 1
        if (index < 0) return
        offset = textNodes[index].textContent?.length || 0
      }

      range = document.createRange()
      range.setStart(textNodes[index], offset)
      range.setEnd(endNode, endOffset)
      range.deleteContents()
      range.collapse(true)
      sel.removeAllRanges()
      sel.addRange(range)
    }

    const kind = cmd.kind || 'slash_command'
    const source = cmd.source || 'builtin'

    const chip = buildCommandChipElement(cmd.name, kind, source)

    range.deleteContents()
    range.insertNode(chip)

    let previousNode = chip.previousSibling
    while (previousNode?.nodeType === Node.TEXT_NODE && !previousNode.textContent) {
      const before = previousNode.previousSibling
      previousNode.remove()
      previousNode = before
    }

    let followingNode = chip.nextSibling
    while (followingNode?.nodeType === Node.TEXT_NODE && !followingNode.textContent) {
      const after = followingNode.nextSibling
      followingNode.remove()
      followingNode = after
    }
    if (followingNode?.nodeType === Node.TEXT_NODE && followingNode.textContent?.startsWith(' ')) {
      followingNode.textContent = followingNode.textContent.slice(1)
      if (!followingNode.textContent) followingNode.remove()
    }

    const afterRange = document.createRange()
    afterRange.setStartAfter(chip)
    afterRange.collapse(true)
    sel.removeAllRanges()
    sel.addRange(afterRange)

    const spaceNode = document.createTextNode('\u00A0')
    afterRange.insertNode(spaceNode)

    const finalRange = document.createRange()
    const nodeAfterChip = chip.nextSibling
    if (nodeAfterChip?.nodeType === Node.TEXT_NODE) {
      finalRange.setStart(nodeAfterChip, 1)
    } else {
      finalRange.setStartAfter(chip)
    }
    finalRange.collapse(true)
    sel.removeAllRanges()
    sel.addRange(finalRange)

    inputText.value = getEditorPlainText()
    return chip
  }

  /** Insert image chip with thumbnail preview */
  function insertImageChip(image: ImageAttachment) {
    const editor = editorRef.value
    if (!editor) return

    const chip = document.createElement('span')
    chip.className = 'mention-chip is-image'
    chip.setAttribute('data-image-id', image.id)
    chip.setAttribute('data-image-url', image.previewUrl || image.data)
    chip.setAttribute('contenteditable', 'false')

    // Thumbnail image instead of emoji icon
    const thumb = document.createElement('img')
    thumb.className = 'chip-thumb'
    thumb.src = image.previewUrl || image.data
    thumb.alt = image.name
    thumb.draggable = false

    const name = document.createElement('span')
    name.className = 'chip-name'
    name.textContent = image.name

    const deleteBtn = createDeleteButton(chip, () => { inputText.value = getEditorPlainText() })

    // Click on thumbnail to enlarge
    thumb.addEventListener('click', (e) => {
      e.stopPropagation()
      e.preventDefault()
      window.dispatchEvent(new CustomEvent('chip-image-preview', {
        detail: { url: image.previewUrl || image.data, name: image.name }
      }))
    })

    chip.appendChild(thumb)
    chip.appendChild(name)
    chip.appendChild(deleteBtn)

    const sel = window.getSelection()
    if (sel && sel.rangeCount > 0) {
      const range = sel.getRangeAt(0)
      range.deleteContents()
      range.insertNode(chip)

      const space = document.createTextNode('\u00A0')
      range.collapse(false)
      range.insertNode(space)

      const finalRange = document.createRange()
      finalRange.setStartAfter(space)
      finalRange.collapse(true)
      sel.removeAllRanges()
      sel.addRange(finalRange)
    } else {
      editor.appendChild(chip)
      editor.appendChild(document.createTextNode('\u00A0'))
    }

    inputText.value = getEditorPlainText()
  }

  // ── Trigger text removal ───────────────────────────────────────

  /** Remove trigger text (@query or /query) from contenteditable by character offset */
  function removeTriggerText(triggerOffset: number, length: number) {
    const editor = editorRef.value
    if (!editor) return

    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT, null)
    let charCount = 0
    let node: Text | null
    let remaining = length
    let cursorNode: Text | null = null
    let cursorOffset = 0

    while ((node = walker.nextNode() as Text | null)) {
      const nodeLen = node.textContent?.length || 0

      if (charCount + nodeLen > triggerOffset && remaining > 0) {
        const startInNode = Math.max(0, triggerOffset - charCount)
        const deleteLen = Math.min(remaining, nodeLen - startInNode)

        if (node.textContent) {
          const before = node.textContent.slice(0, startInNode)
          const after = node.textContent.slice(startInNode + deleteLen)
          node.textContent = before + after
          remaining -= deleteLen
        }

        if (!cursorNode) {
          cursorNode = node
          cursorOffset = startInNode
        }

        if (remaining <= 0) break
      }
      charCount += nodeLen
    }

    if (cursorNode) {
      const sel = window.getSelection()
      if (sel) {
        const range = document.createRange()
        range.setStart(cursorNode, cursorOffset)
        range.collapse(true)
        sel.removeAllRanges()
        sel.addRange(range)
      }
    }
  }

  // ── Editor content management ──────────────────────────────────

  function setEditorContent(text: string) {
    const editor = editorRef.value
    if (!editor) return
    editor.textContent = text
    inputText.value = text
  }

  function clearEditor() {
    const editor = editorRef.value
    if (!editor) return
    editor.innerHTML = ''
    // 重置高度，避免多行内容发送后输入框保持扩展状态
    editor.style.height = ''
    inputText.value = ''
  }

  /** Collect all mention chips data from editor */
  function collectMentions(): Attachment[] {
    const editor = editorRef.value
    if (!editor) return []
    const chips = editor.querySelectorAll('.mention-chip')
    return Array.from(chips).map(chip => ({
      name: chip.querySelector('.chip-name')?.textContent || '',
      path: chip.getAttribute('data-path') || '',
      isFolder: chip.getAttribute('data-is-folder') === 'true'
    }))
  }

  /** Collect all attachments (files and images) from editor */
  function collectAllAttachments(attachedFiles: Attachment[], attachedImages: ImageAttachment[]) {
    return {
      files: mergeComposerFiles(collectMentions(), attachedFiles),
      images: [...attachedImages]
    }
  }

  // ── Auto-resize ────────────────────────────────────────────────

  function autoResize() {
    const editor = editorRef.value
    if (editor) {
      editor.style.height = 'auto'
      editor.style.height = Math.min(editor.scrollHeight, 200) + 'px'
    }
  }

  // ── Focus ──────────────────────────────────────────────────────

  function focusEditor() {
    nextTick(() => {
      const editor = editorRef.value
      if (!editor || options?.disabled?.()) return
      editor.focus()
      if (!window.getSelection()?.rangeCount) {
        setCursorToEnd()
      }
      autoResize()
    })
  }

  // ── Paste handling ─────────────────────────────────────────────

  /** Build a chip element from a marker */
  function buildChipElementFromMarker(kind: 'file' | 'folder' | 'image' | 'todo', value: string): HTMLElement {
    if (kind === 'todo') {
      const split = value.indexOf('::')
      const id = split === -1 ? value : value.slice(0, split)
      return buildTodoChipElement(id, split === -1 ? '' : decodeTodoTitle(value.slice(split + 2)))
    }
    const isFolder = kind === 'folder'
    const isImage = kind === 'image'
    const chip = document.createElement('span')
    let className = 'mention-chip'
    if (isFolder) className += ' is-folder'
    if (isImage) className += ' is-image'
    chip.className = className
    chip.setAttribute('contenteditable', 'false')
    if (isImage) {
      chip.setAttribute('data-image-id', value)
    } else {
      chip.setAttribute('data-path', value)
      chip.setAttribute('data-is-folder', String(isFolder))
    }

    // For image chips, render a thumbnail instead of an emoji icon
    if (isImage) {
      const thumb = document.createElement('img')
      thumb.className = 'chip-thumb'
      thumb.src = value
      thumb.alt = value
      thumb.draggable = false
      thumb.addEventListener('click', (e) => {
        e.stopPropagation()
        e.preventDefault()
        window.dispatchEvent(new CustomEvent('chip-image-preview', {
          detail: { url: value, name: value }
        }))
      })
      chip.appendChild(thumb)
    } else {
      const icon = document.createElement('span')
      icon.className = 'chip-icon'
      icon.textContent = isFolder ? '📁' : '📄'
      chip.appendChild(icon)
    }

    const nameSpan = document.createElement('span')
    nameSpan.className = 'chip-name'
    nameSpan.textContent = isImage ? value : (pathBasename(value) || value)

    const deleteBtn = createDeleteButton(chip, () => { inputText.value = getEditorPlainText() })

    chip.appendChild(nameSpan)
    chip.appendChild(deleteBtn)
    return chip
  }

  /** Insert pasted plain text at the cursor, converting any mention markers back into chips */
  function insertPastedTextWithMarkers(text: string) {
    if (!text) return
    // Combined marker regex — mirrors renderContentWithAttachments: @-markers plus /cmd:"name":kind:source
    const MARKER_RE = /@(file|folder|image|todo):"([^"]+)"|\/cmd:"([^"]+)":(\w+):(\w+)/g
    let lastIndex = 0
    let match: RegExpExecArray | null
    let inserted = false

    while ((match = MARKER_RE.exec(text)) !== null) {
      const before = text.slice(lastIndex, match.index)
      if (before) {
        document.execCommand('insertText', false, before)
      }

      // Command chip marker: /cmd:"name":kind:source (from copying a sent message)
      const chip = match[3] !== undefined
        ? buildCommandChipElement(match[3], match[4], match[5])
        : buildChipElementFromMarker(match[1] as 'file' | 'folder' | 'image' | 'todo', match[2])
      const sel = window.getSelection()
      if (sel && sel.rangeCount > 0) {
        const range = sel.getRangeAt(0)
        range.deleteContents()
        range.insertNode(chip)
        const after = document.createRange()
        after.setStartAfter(chip)
        after.collapse(true)
        sel.removeAllRanges()
        sel.addRange(after)
      } else {
        editorRef.value?.appendChild(chip)
      }

      lastIndex = match.index + match[0].length
      inserted = true
    }

    const tail = text.slice(lastIndex)
    if (tail) {
      document.execCommand('insertText', false, tail)
    }

    if (inserted) {
      inputText.value = getEditorPlainText()
    }
  }

  // ── Has content check ──────────────────────────────────────────

  function hasContent(attachedFiles: Attachment[], _attachedImages: ImageAttachment[]): boolean {
    if (inputText.value.trim().length > 0) return true
    if (attachedFiles.length > 0) return true

    const editor = editorRef.value
    if (!editor) return false
    if (editor.textContent?.trim()) return true
    return editor.querySelectorAll('.mention-chip, .command-chip, .todo-chip').length > 0
  }

  // ── Backspace chip deletion ────────────────────────────────────

  function handleSlashTriggerDeletion(event: KeyboardEvent): boolean {
    if (event.key !== 'Backspace' && event.key !== 'Delete') return false
    const editor = editorRef.value
    const sel = window.getSelection()
    if (!editor || !sel || !sel.rangeCount) return false

    const range = sel.getRangeAt(0)
    if (!editor.contains(range.startContainer) || !editor.contains(range.endContainer)) return false

    let targetRange: Range
    if (!sel.isCollapsed) {
      if (!/^\/[\w:-]*$/.test(range.toString())) return false
      targetRange = range.cloneRange()
    } else {
      if (range.startContainer.nodeType !== Node.TEXT_NODE) return false
      const text = range.startContainer as Text
      const offset = range.startOffset
      targetRange = document.createRange()
      if (event.key === 'Backspace') {
        if (offset === 0) return false
        targetRange.setStart(text, offset - 1)
        targetRange.setEnd(text, offset)
      } else {
        if (offset >= (text.textContent?.length || 0)) return false
        targetRange.setStart(text, offset)
        targetRange.setEnd(text, offset + 1)
      }
      if (targetRange.toString() !== '/') return false
    }

    const prefixRange = document.createRange()
    prefixRange.selectNodeContents(editor)
    prefixRange.setEnd(targetRange.startContainer, targetRange.startOffset)
    const prefix = prefixRange.toString()
    if (prefix && !prefix.endsWith('\n')) return false

    event.preventDefault()
    targetRange.deleteContents()

    const caret = document.createRange()
    const startNode = targetRange.startContainer
    if (startNode.nodeType === Node.TEXT_NODE && !startNode.textContent) {
      const textNode = startNode as Text
      const parent = textNode.parentNode
      if (!parent) return false
      const index = Array.from(parent.childNodes).indexOf(textNode)
      textNode.remove()
      caret.setStart(parent, Math.min(index, parent.childNodes.length))
    } else {
      caret.setStart(startNode, targetRange.startOffset)
    }
    caret.collapse(true)
    sel.removeAllRanges()
    sel.addRange(caret)
    inputText.value = getEditorPlainText()
    return true
  }

  /** Handle backspace key - delete whole chip if cursor is right after it.
   *  Returns info about what was deleted so the caller can update their state. */
  function handleBackspaceChip(event: KeyboardEvent): { deleted: true; type: 'mention' | 'command' | 'todo'; path?: string; imageId?: string } | { deleted: false } {
    const sel = window.getSelection()
    if (!sel || !sel.isCollapsed || !sel.rangeCount) return { deleted: false }

    const range = sel.getRangeAt(0)
    const container = range.startContainer
    const offset = range.startOffset

    let nodeBefore: Node | null = null
    if (container.nodeType === Node.TEXT_NODE && offset === 0) {
      nodeBefore = container.previousSibling
    } else if (container.nodeType === Node.ELEMENT_NODE && offset > 0) {
      nodeBefore = container.childNodes[offset - 1]
    }

    if (!nodeBefore || !(nodeBefore instanceof Element)) return { deleted: false }
    const classes = nodeBefore.classList
    if (!classes.contains('mention-chip') && !classes.contains('command-chip') && !classes.contains('todo-chip')) {
      return { deleted: false }
    }

    event.preventDefault()

    // Remove trailing space
    const nextSib = nodeBefore.nextSibling
    if (nextSib && nextSib.nodeType === Node.TEXT_NODE && nextSib.textContent === '\u00A0') {
      nextSib.remove()
    }

    const isMention = nodeBefore.classList.contains('mention-chip')
    const isTodo = nodeBefore.classList.contains('todo-chip')
    const path = nodeBefore.getAttribute('data-path')
    const imageId = nodeBefore.getAttribute('data-image-id')

    nodeBefore.remove()
    inputText.value = getEditorPlainText()

    if (isTodo) return { deleted: true, type: 'todo' }
    if (isMention) {
      return { deleted: true, type: 'mention', path: path || undefined, imageId: imageId || undefined }
    }
    return { deleted: true, type: 'command' }
  }

  return {
    // State
    editorRef,
    containerRef,
    inputText,

    // Text extraction
    getEditorPlainText,
    getTextBeforeCursor,
    getCursorOffset,

    // Cursor management
    setCursorToEnd,
    focusEditor,

    // Chip insertion
    insertMentionChip,
    insertTodoChip,
    insertCommandChip,
    insertImageChip,

    // Trigger text removal
    removeTriggerText,

    // Editor content management
    setEditorContent,
    clearEditor,
    collectMentions,
    collectAllAttachments,

    // Auto-resize
    autoResize,

    // Paste handling
    buildChipElementFromMarker,
    insertPastedTextWithMarkers,

    // Content check
    hasContent,

    // Backspace chip deletion
    handleSlashTriggerDeletion,
    handleBackspaceChip,
  }
}
