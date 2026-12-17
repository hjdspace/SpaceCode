/**
 * 侧栏「等待你处理」集合：把 permissionService 与 pi 扩展对话框的 pending
 * 汇成一份 sessionId 集合，条目据此把转圈换成黄色叹号。
 *
 * Seam: 真实 turn store + chatSession store，引擎事件在模块边界注入。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useChatSessionStore } from '@/stores/chatSession'
import { permissionService } from '@/services/permissionService'
import { extensionDialogService } from '@/services/extensionDialogService'

vi.mock('@/services/waitNotification', () => ({
  notifyWaitingForUser: vi.fn(() => 'sent'),
  notifyExtensionDialogWaiting: vi.fn(() => 'sent'),
}))

const SID = 'sess-awaiting'

function makeFakeApi() {
  const handlers: Record<string, (...args: any[]) => void> = {}
  const subscribe = (key: string) => (cb: any) => {
    handlers[key] = cb
    return () => {}
  }
  return {
    claudeCode: {
      onStreamEvent: subscribe('onStreamEvent'),
      onAssistant: subscribe('onAssistant'),
      onToolUse: subscribe('onToolUse'),
      onToolResult: subscribe('onToolResult'),
      onUser: subscribe('onUser'),
      onSystem: subscribe('onSystem'),
      onResult: subscribe('onResult'),
      onExit: subscribe('onExit'),
      onError: subscribe('onError'),
      onPermissionRequest: subscribe('onPermissionRequest'),
      onPermissionRequestCancelled: subscribe('onPermissionRequestCancelled'),
      sendMessage: vi.fn().mockResolvedValue(undefined),
      abort: vi.fn().mockResolvedValue(undefined),
      allowPermission: vi.fn().mockResolvedValue(undefined),
      denyPermission: vi.fn().mockResolvedValue(undefined),
      submitToolAnswer: vi.fn().mockResolvedValue(undefined),
      skipToolAnswer: vi.fn().mockResolvedValue(undefined),
    },
    image: null,
    trace: { event: vi.fn() },
    _handlers: handlers,
  }
}

describe('useSessionAwaitingInput', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    permissionService.clear()
    extensionDialogService.clear()
  })

  it('marks a session while a permission request is pending and clears it once answered', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('@/stores/turn')
    useTurnStore(fake as any)
    useChatSessionStore().createSession('问答中的会话', undefined, SID)

    const { useSessionAwaitingInput } = await import('../useSessionAwaitingInput')
    const { awaitingInputSessions } = useSessionAwaitingInput()

    expect(awaitingInputSessions.value.has(SID)).toBe(false)

    fake._handlers.onPermissionRequest({
      sessionId: SID,
      data: {
        requestId: 'req-1',
        toolUseId: 'question-1',
        toolName: 'AskUserQuestion',
        input: { questions: [{ question: '走哪条路？', options: [] }] },
      },
    })
    expect(awaitingInputSessions.value.has(SID)).toBe(true)

    permissionService.consumePermissionFor('question-1', SID)
    expect(awaitingInputSessions.value.has(SID)).toBe(false)
  })

  it('marks a session parked on a pi extension dialog', async () => {
    const fake = makeFakeApi()
    const { useTurnStore } = await import('@/stores/turn')
    useTurnStore(fake as any)
    useChatSessionStore().createSession('pi 会话', undefined, SID)

    const { useSessionAwaitingInput } = await import('../useSessionAwaitingInput')
    const { awaitingInputSessions } = useSessionAwaitingInput()

    extensionDialogService.open(SID, {
      dialogId: 'dialog-1',
      method: 'confirm',
      title: '继续执行？',
    })
    expect(awaitingInputSessions.value.has(SID)).toBe(true)

    extensionDialogService.resolve(SID, 'dialog-1', '继续')
    expect(awaitingInputSessions.value.has(SID)).toBe(false)
  })
})
