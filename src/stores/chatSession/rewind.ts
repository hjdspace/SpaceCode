import { ref, computed, readonly } from 'vue'
import type { Ref, ComputedRef } from 'vue'
import type { Message, Session, SessionTurnCheckpoint, TurnChangeCardData } from '@/types'
import type { RewindOption } from '@/types/rewind'
import { useRewindDialog } from '@/composables/useRewindDialog'
import { findUserMessageForCheckpoint, getCompletedTurnTargets } from '@/utils/turnCheckpointUtils'
import { api } from '@/services/electronAPI'
import type { ChatSessionLogger } from './types'

export interface RewindSliceDeps {
  sessions: Ref<Session[]>
  currentSessionId: Ref<string | null>
  currentMessages: ComputedRef<Message[]>
  workingDirectory: ComputedRef<string>
  saveToStorage: () => void
  logger: ChatSessionLogger
}

/**
 * 回合检查点 + Rewind 域。
 *
 * 持有检查点加载态、Rewind 对话框状态机与「撤销本轮 / 回滚代码」的编排。
 * 对外仍是原来那组函数与只读状态，ChatPanel 的调用口径不变。
 */
export function createRewindSlice(deps: RewindSliceDeps) {
  const { sessions, currentSessionId, currentMessages, workingDirectory, saveToStorage, logger } = deps

  // ── Turn Change Card 状态 ──
  const turnCheckpoints = ref<SessionTurnCheckpoint[]>([])
  const isLoadingTurnCards = ref(false)
  const turnCardsError = ref<string | null>(null)
  const rewindingTurnId = ref<string | null>(null)
  let turnCheckpointLoadGeneration = 0

  // ── Rewind 状态（UI 状态机 module，从 store 中提取）──
  const { rewindState, patchRewindState, resetRewindState } = useRewindDialog()

  const pendingInputText = ref<string>('')

  async function loadTurnCheckpoints(sessionId: string, projectPathOverride?: string, force?: boolean) {
    if (!sessionId || (isLoadingTurnCards.value && !force)) return

    const loadGeneration = ++turnCheckpointLoadGeneration
    isLoadingTurnCards.value = true
    turnCardsError.value = null

    const isCurrentLoad = () =>
      loadGeneration === turnCheckpointLoadGeneration &&
      (!currentSessionId.value || currentSessionId.value === sessionId)

    try {
      const projectPath = projectPathOverride
        || sessions.value.find(s => s.id === sessionId)?.workingDirectory
        || workingDirectory.value
      const result = await api.session.getTurnCheckpoints(sessionId, projectPath)
      if (!isCurrentLoad()) return
      if (result.ok) {
        turnCheckpoints.value = result.checkpoints
      } else {
        turnCardsError.value = result.error || 'Failed to load turn checkpoints'
        turnCheckpoints.value = []
      }
    } catch (err) {
      if (!isCurrentLoad()) return
      turnCardsError.value = err instanceof Error ? err.message : 'Unknown error'
      turnCheckpoints.value = []
    } finally {
      if (loadGeneration === turnCheckpointLoadGeneration) {
        isLoadingTurnCards.value = false
      }
    }
  }

  async function undoTurn(sessionId: string, targetUserMessageId: string, userMessageIndex?: number) {
    if (!sessionId || rewindingTurnId.value) return

    rewindingTurnId.value = targetUserMessageId

    try {
      const projectPath = workingDirectory.value
      const result = await api.session.rewindTurn(sessionId, {
        targetUserMessageId,
        userMessageIndex
      }, projectPath)

      if (!result.ok) {
        throw new Error(result.error || 'Failed to rewind turn')
      }

      await loadTurnCheckpoints(sessionId)
    } catch (err) {
      logger.error('ChatStore', 'Failed to undo turn', { error: err })
      throw err
    } finally {
      rewindingTurnId.value = null
    }
  }

  function clearTurnCheckpoints() {
    turnCheckpointLoadGeneration++
    isLoadingTurnCards.value = false
    turnCheckpoints.value = []
    turnCardsError.value = null
  }

  // ── Rewind 状态管理 ──
  // setter 逻辑已提取到 useRewindDialog composable（patchRewindState / resetRewindState）。
  // 以下薄委托保持 ChatPanel 的现有调用兼容，后续可渐进迁移为直接调用 composable。

  function setShowRewindDialog(show: boolean) {
    patchRewindState({ showDialog: show })
  }

  function setRewindSelectedMessage(messageId: string | null) {
    patchRewindState({ selectedMessageId: messageId })
  }

  function setRewindSelectedOption(option: RewindOption) {
    patchRewindState({ selectedOption: option })
  }

  function setRewindSummarizeFeedback(feedback: string) {
    patchRewindState({ summarizeFeedback: feedback })
  }

  function setRewindError(error: string | null) {
    patchRewindState({ error })
  }

  function setShowCodeConfirm(show: boolean) {
    patchRewindState({ showCodeConfirm: show })
  }

  function setFilesToRewind(files: string[]) {
    patchRewindState({ filesToRewind: files })
  }

  function setPendingInputText(text: string) {
    pendingInputText.value = text
  }

  function clearPendingInputText() {
    pendingInputText.value = ''
  }

  async function loadFilesToRewind(sessionId: string, messageId: string): Promise<string[]> {
    try {
      const projectPath = sessions.value.find(s => s.id === sessionId)?.workingDirectory
        || workingDirectory.value
      const session = sessions.value.find(s => s.id === sessionId)
      const userMessageIndex = session
        ? session.messages.filter(m => m.role === 'user').findIndex(m => m.id === messageId)
        : -1

      const result = await api.session.getTurnRewindPreviewFiles(
        sessionId,
        messageId,
        userMessageIndex >= 0 ? userMessageIndex : undefined,
        projectPath
      )

      if (result.ok && result.files.length > 0) {
        return result.files
      }

      if (session && turnCheckpoints.value.length > 0) {
        const completedTurns = getCompletedTurnTargets(session.messages)
        const turnIndex = completedTurns.findIndex(turn => turn.messageId === messageId)
        if (turnIndex >= 0 && completedTurns.length === turnCheckpoints.value.length) {
          const checkpoint = turnCheckpoints.value[turnIndex]
          if (checkpoint?.code?.filesChanged?.length) {
            return checkpoint.code.filesChanged.map(file => file.path)
          }
        }
      }

      if (!result.ok) {
        logger.warn('ChatStore', 'Failed to load rewind preview files', { error: result.error })
      }

      return result.ok ? result.files : []
    } catch (err) {
      logger.error('ChatStore', 'Failed to load files to rewind', { error: err })
      return []
    }
  }

  async function rewindSession(
    sessionId: string,
    targetUserMessageId: string,
    mode: 'both' | 'conversation' | 'code'
  ): Promise<void> {
    if (!sessionId) {
      patchRewindState({ error: 'Session ID is required' })
      return
    }

    if (rewindState.value.isRewinding) {
      return
    }

    patchRewindState({ isRewinding: true, error: null })

    let codeError: string | null = null
    let conversationError: string | null = null

    try {
      if (mode === 'both' || mode === 'code') {
        try {
          const projectPath = workingDirectory.value
          const session = sessions.value.find(s => s.id === sessionId)
          const userMessageIndex = session
            ? session.messages.filter(m => m.role === 'user').findIndex(m => m.id === targetUserMessageId)
            : -1

          logger.info('ChatStore', 'Rewinding code', { sessionId, targetUserMessageId, userMessageIndex, projectPath })
          const result = await api.session.rewindTurn(sessionId, {
            targetUserMessageId,
            userMessageIndex: userMessageIndex >= 0 ? userMessageIndex : undefined,
          }, projectPath)

          if (!result.ok) {
            codeError = result.error || 'Failed to rewind code'
            logger.error('ChatStore', 'Code rewind failed', { error: codeError })
          } else {
            logger.info('ChatStore', 'Code rewind succeeded')
          }
        } catch (err) {
          codeError = err instanceof Error ? err.message : 'Unknown error during code rewind'
          logger.error('ChatStore', 'Code rewind exception', { error: codeError })
        }

        if (mode === 'both' && codeError) {
          logger.warn('ChatStore', 'Skipping conversation rewind due to code rewind failure', { error: codeError })
        }
      }

      if (mode === 'conversation' || (mode === 'both' && !codeError)) {
        try {
          const session = sessions.value.find(s => s.id === sessionId)
          if (session) {
            const targetIndex = session.messages.findIndex(m => m.id === targetUserMessageId)
            if (targetIndex >= 0) {
              const messagesToRemove = session.messages.slice(targetIndex)
              const targetMessage = session.messages[targetIndex]
              const lastUserMessage = [...messagesToRemove].reverse().find(m => m.role === 'user')

              if (lastUserMessage) {
                pendingInputText.value = lastUserMessage.content || ''
                logger.info('ChatStore', 'Stored user message for input restoration', {
                  messageId: lastUserMessage.id,
                  contentLength: pendingInputText.value.length
                })
              } else if (targetMessage?.role === 'user') {
                pendingInputText.value = targetMessage.content || ''
                logger.info('ChatStore', 'Stored target user message for input restoration', {
                  messageId: targetMessage.id,
                  contentLength: pendingInputText.value.length
                })
              } else {
                pendingInputText.value = ''
              }

              session.messages = session.messages.slice(0, targetIndex)
              saveToStorage()
              logger.info('ChatStore', 'Conversation rewind succeeded', { targetIndex, remainingMessages: session.messages.length })
            } else {
              conversationError = 'Target message not found in session'
              logger.error('ChatStore', conversationError)
            }
          } else {
            conversationError = 'Session not found'
            logger.error('ChatStore', conversationError)
          }
        } catch (err) {
          conversationError = err instanceof Error ? err.message : 'Unknown error during conversation rewind'
          logger.error('ChatStore', 'Conversation rewind exception', { error: conversationError })
        }
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : 'Unknown error during rewind'
      patchRewindState({ error: errMsg, isRewinding: false })
      return
    }

    const combinedError = codeError && conversationError
      ? `Code: ${codeError}\nConversation: ${conversationError}`
      : codeError || conversationError

    if (combinedError) {
      patchRewindState({ error: combinedError, isRewinding: false })
      throw new Error(combinedError)
    }

    patchRewindState({ isRewinding: false })
  }

  async function summarizeTurn(
    _sessionId: string,
    _targetUserMessageId: string,
    _feedback: string
  ): Promise<void> {
    return Promise.resolve()
  }

  const turnChangeCards = computed<TurnChangeCardData[]>(() => {
    if (turnCheckpoints.value.length === 0) return []

    const latestIndex = turnCheckpoints.value.length - 1
    const messages = currentMessages.value
    const currentSessionState = sessions.value.find(session => session.id === currentSessionId.value)
    const currentTurnActive = currentSessionState?.processStatus === 'starting'
      || currentSessionState?.processStatus === 'active'

    return turnCheckpoints.value.map((checkpoint, index) => ({
      checkpoint,
      workDir: checkpoint.workDir ?? null,
      isLatest: index === latestIndex,
      targetUserMessageId: checkpoint.target.targetUserMessageId
    })).filter(card => {
      // 基本条件：有代码改动且可用
      if (!card.checkpoint.code.available || card.checkpoint.code.filesChanged.length === 0) {
        return false
      }

      // 只显示对应轮次已完成的卡片：找到 target user message 之后的第一条 assistant 消息，
      // 如果该消息存在且有实质性内容（content 或 toolCalls），说明轮次已完成。
      // 流式会话中前端 message.id 由渲染进程生成，与 engine 写进 JSONL 的 uuid
      // 不同（hydrate 后才一致），不能只按 id 定位，否则活跃会话的卡片会被整批
      // 过滤掉 —— 沿用 MessageList 归位的定位策略（id → 时间锚点 → 序号）。
      const userMsg = findUserMessageForCheckpoint(messages, card.checkpoint)
      if (!userMsg) return false

      // 找到该 user 消息之后的第一条 assistant 消息
      const userMsgIndex = messages.indexOf(userMsg)

      // 当前轮次仍在运行时，最新用户消息后的 assistant 可能只有部分流式内容；
      // 这类消息不能让检查点卡片提前出现。更早轮次的卡片仍然保留。
      if (
        currentTurnActive &&
        !messages.slice(userMsgIndex + 1).some(message => message.role === 'user' && message.timestamp > 0)
      ) {
        return false
      }

      const assistantMsg = messages.slice(userMsgIndex + 1).find(m => m.role === 'assistant')

      // 如果没有 assistant 消息，说明轮次还没开始，不显示
      if (!assistantMsg) return false

      // 如果 assistant 消息没有内容（空消息或正在 streaming 初始阶段），不显示
      // 我们认为有 content 或有 toolCalls 才算是轮次有实质性进展
      const hasContent = assistantMsg.content && assistantMsg.content.trim().length > 0
      const hasToolCalls = assistantMsg.toolCalls && assistantMsg.toolCalls.length > 0

      if (!hasContent && !hasToolCalls) return false

      return true
    })
  })

  return {
    turnCheckpoints: readonly(turnCheckpoints),
    isLoadingTurnCards,
    turnCardsError,
    rewindingTurnId: readonly(rewindingTurnId),
    turnChangeCards,
    loadTurnCheckpoints,
    undoTurn,
    clearTurnCheckpoints,
    rewindState,
    pendingInputText: readonly(pendingInputText),
    setShowRewindDialog,
    setRewindSelectedMessage,
    setRewindSelectedOption,
    setRewindSummarizeFeedback,
    resetRewindState,
    setRewindError,
    setShowCodeConfirm,
    setFilesToRewind,
    setPendingInputText,
    clearPendingInputText,
    loadFilesToRewind,
    rewindSession,
    summarizeTurn,
  }
}

export type RewindSlice = ReturnType<typeof createRewindSlice>
