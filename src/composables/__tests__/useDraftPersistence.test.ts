import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { ref, type Ref } from 'vue'
import { useDraftPersistence } from '@/composables/useDraftPersistence'
import { useChatSessionStore } from '@/stores/chatSession'
import type { ImageAttachment } from '@/composables/types'

/**
 * 草稿跨会话的生命周期 —— 用真实 store 与真实 composable 跑用户报的那两条流程：
 *  1. 新对话输入 → 切历史会话 → 切回新对话：文字和图片都还在
 *  2. 再点新对话：输入框必须是空的，不能继承上一个空会话的文字或图片
 *  3. 还没建会话就敲的草稿：文字搬进第一个会话，附件不搬（镜像只搬文字）
 */

function image(id: string): ImageAttachment {
  return {
    id,
    name: 'image.png',
    type: 'image',
    mimeType: 'image/png',
    previewUrl: `data:image/png;base64,${id}`,
    data: `data:image/png;base64,${id}`,
  }
}

interface Harness {
  save: (sid: string | null) => void
  load: (sid: string | null) => void
  reset: () => void
  text: Ref<string>
  images: Ref<ImageAttachment[]>
}

function setup(): Harness {
  const text = ref('')
  const images = ref<ImageAttachment[]>([])
  const editorRef = ref<HTMLElement | null>(null)

  const persistence = useDraftPersistence({
    editorRef,
    getEditorPlainText: () => text.value,
    setEditorContent: (value: string) => { text.value = value },
    clearEditor: () => { text.value = '' },
    autoResize: () => {},
    focusEditor: () => {},
    inputText: text,
    attachedFiles: ref([]),
    attachedImages: images,
    attachedQuotes: ref([]),
    draftScope: () => 'session',
  })

  return {
    save: persistence.saveDraftForSession,
    load: persistence.loadDraftForSession,
    reset: () => { text.value = ''; images.value = [] },
    text,
    images,
  }
}

describe('useDraftPersistence · 会话切换', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('切到历史会话再切回来：文字和粘贴的图片都还在', () => {
    const store = useChatSessionStore()
    const draftSession = store.createSession('新对话')
    const historySession = store.createSession('历史会话')
    store.addMessage({ role: 'user', content: 'old' }, historySession.id)

    const h = setup()
    h.text.value = '草稿文字'
    h.images.value = [image('img-1')]
    h.save(draftSession.id)

    // 进历史会话：编辑器被清空
    h.load(historySession.id)
    expect(h.text.value).toBe('')
    expect(h.images.value).toEqual([])

    // 切回新对话：完整恢复，可以继续发送
    h.load(draftSession.id)
    expect(h.text.value).toBe('草稿文字')
    expect(h.images.value.map(img => img.id)).toEqual(['img-1'])
  })

  it('再点新对话：输入框是空的，上一个空会话的草稿不会跟过来', () => {
    const store = useChatSessionStore()
    const first = store.createSession('新对话 1')

    const h = setup()
    h.text.value = '还没发的消息'
    h.images.value = [image('img-1')]
    h.save(first.id)

    const second = store.createSession('新对话 2')
    h.reset()
    h.load(second.id)
    expect(h.text.value).toBe('')
    expect(h.images.value).toEqual([])

    // 草稿仍留在它自己的会话里，回去还能继续发
    h.load(first.id)
    expect(h.text.value).toBe('还没发的消息')
    expect(h.images.value.map(img => img.id)).toEqual(['img-1'])
  })

  it('归属会话被删掉后，镜像里的文字还能被下一个新会话接走', () => {
    const store = useChatSessionStore()
    const doomed = store.createSession('会被删的会话')

    const h = setup()
    h.text.value = '要保住的字'
    h.save(null) // 还没建会话就敲的草稿 → 进镜像
    h.load(doomed.id)
    expect(h.text.value).toBe('要保住的字')

    store.deleteSession(doomed.id)
    const next = store.createSession('下一个新对话')
    h.reset()
    h.load(next.id)
    expect(h.text.value).toBe('要保住的字')
  })

  it('镜像的归属会话还在时，不画到别的会话上（历史遗留镜像）', () => {
    const store = useChatSessionStore()
    const owner = store.createSession('残留草稿的空会话')
    store.setNewChatDraft(owner.id, {
      text: '残留草稿',
      attachments: [],
      images: [image('img-old')],
      editorHtml: '',
    })

    const fresh = store.createSession('新对话')
    const h = setup()
    h.load(fresh.id)
    expect(h.text.value).toBe('')
    expect(h.images.value).toEqual([])
  })

  it('镜像只搬文字：没会话时挂的图片不会被带进新会话', () => {
    const store = useChatSessionStore()

    const h = setup()
    h.text.value = '有字也有图'
    h.images.value = [image('img-1')]
    h.save(null)

    const session = store.createSession('第一个会话')
    h.reset()
    h.load(session.id)
    expect(h.text.value).toBe('有字也有图')
    expect(h.images.value).toEqual([])
  })
})
