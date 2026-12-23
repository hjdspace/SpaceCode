// src/stores/turn/eventHandlers/turnEnd.ts
// 回合收口域：result / error / process exit，以及空转 result 的兜底计时器。

import type { TurnState } from '../types'
import { COMMAND_TOOLS, FILE_TOOLS } from '../types'
import { TRACE_DURATION_KEY } from '@/lib/trace/duration'
import { getEngineDescriptor } from '@/shared/engineDescriptor'
import { needsWorkspaceRootScan } from '@/utils/artifactScope'
import { isImageGenToolCall } from '@/shared/imageGenTools'
import { isAutoPreviewPath } from '@/utils/artifactFormat'
import { normalizeAbsolutePath } from '@/utils/normalizePath'
import { extractErrorCode } from '@/composables/useAutoRetry'
import { playTaskCompleteSound } from '@/utils/notificationSound'
import { api } from '@/services/electronAPI'
import { i18n } from '@/i18n'
import type { EngineResultPayload, EventHandlerContext } from './types'

export function createTurnEndHandlers(ctx: EventHandlerContext) {
  const {
    sink,
    timeline,
    streamingContents,
    loadingSessions,
    logger,
    traceEvent,
    autoRetry,
    initiateAutoRetry,
    contextUsage,
    errorHandler,
    getModel,
    getProvider,
    getBaseUrl,
    getClaudeCode,
    getArtifactsApi,
    getProjectRoot,
    openArtifactPreview,
    isSoundOnTaskComplete,
    isDesktopNotifyOnTaskComplete,
    getSessionTitle,
    onTurnCompleted,
    onTurnOutcome,
    loadTurnCheckpoints,
    userAbortedSessions,
    isObserved,
    autoPreviewedPaths,
    turnStates,
    endTurn,
    flushContentPatch,
    syncCardProjection,
  } = ctx
  const {
    ensureTextTimelineEvent,
    completeCurrentTextEvent,
    completeCurrentReasoningEvent,
    completeRunningCompaction,
    updateTimelineEvent,
  } = timeline

  // 引擎"空转"result（is_error=false、无输出、num_turns=0）的兜底计时器。
  // 正常情况下引擎处理完排队命令后会紧跟第二个 result；若始终没有（例如
  // UserPromptSubmit 钩子拦截了 prompt、或引擎队列意外清空），超时后报一个
  // 准确的错误，而不是让回合永远停在"思考中"。
  const noOpResultTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const NOOP_RESULT_FALLBACK_MS = 120_000

  const disarmNoOpResultFallback = (sessionId: string) => {
    const timer = noOpResultTimers.get(sessionId)
    if (timer) {
      clearTimeout(timer)
      noOpResultTimers.delete(sessionId)
    }
  }

  const armNoOpResultFallback = (sessionId: string, ts: TurnState) => {
    disarmNoOpResultFallback(sessionId)
    const timer = setTimeout(() => {
      noOpResultTimers.delete(sessionId)
      // 回合已结算（后续 result / abort / 进程退出）或已被新 turn 取代 → 无事可做
      if (ts.settled || turnStates.get(sessionId) !== ts) return
      logger.warn('ChatStore', `[${sessionId.slice(0, 8)}] no follow-up result after no-op empty result — engine produced nothing for this send`)
      handleError(
        sessionId,
        ts,
        Object.assign(
          new Error(
            'The engine produced no output for this send. The previous turn was likely interrupted, and its recovery notification consumed this result. Please try resending.',
          ),
          { retryable: false },
        ),
      )
    }, NOOP_RESULT_FALLBACK_MS)
    noOpResultTimers.set(sessionId, timer)
  }

  // 桌面通知去重：记录每个 session 最近一次通知的时间戳，
  // 防止同一 turn 周期内因幽灵 turn 或残留事件触发多次通知。
  const notifiedSessions = new Map<string, number>()
  const NOTIFICATION_DEBOUNCE_MS = 5_000

  const handleResult = (sessionId: string, ts: TurnState, result: EngineResultPayload) => {
    const isError = !!result?.is_error
    const observed = isObserved(sessionId)
    const resultText = typeof result?.result === 'string' ? result.result : ''
    const looksLikeApiError = /^API Error:/i.test(resultText)

    // 回合收口时兜底关闭压缩标记：正常链路 boundary 先到已经收口，这里只处理
    // 「压缩帧没走完、回合就结束了」的边角，避免标记永远转圈。
    completeRunningCompaction(sessionId, ts)

    // Engine 内部 retry 可能在旧 turn 已 settled 后才发出成功 result。
    // 清理必须先于 settled guard，避免晚到事件被丢弃后重试状态残留。
    if (!isError && !looksLikeApiError && autoRetry.retryStates.value.has(sessionId)) {
      logger.info('ChatStore', `[${sessionId.slice(0, 8)}] auto-retry succeeded, clearing retry state`)
      autoRetry.clearOnSuccess(sessionId)
    }

    if (ts.settled) return

    if (typeof result?.model === 'string' && result.model.trim()) {
      ts.model = result.model
    }

    flushContentPatch(sessionId, ts)

    // A successful CLI result can still contain no model output when the
    // upstream API exhausted retries (for example 429/500 responses). Treat
    // that protocol-level success as a visible failure instead of silently
    // settling an empty assistant message.
    const sessionForEmptyCheck = sink.get(sessionId)
    const assistantMessageForEmptyCheck = sessionForEmptyCheck?.messages.find(m => m.id === ts.assistantMessageId)
    const hasVisibleOutput = Boolean(
      resultText.trim() ||
      ts.accumulatedContent.trim() ||
      assistantMessageForEmptyCheck?.content?.trim() ||
      assistantMessageForEmptyCheck?.toolCalls?.length ||
      assistantMessageForEmptyCheck?.reasoning ||
      // 手动 /compact 这一轮没有模型正文：引擎产出就是那条压缩标记。
      // 不认它，压缩完的结果帧会被当成「上游失败后的空响应」报错。
      assistantMessageForEmptyCheck?.timelineEvents?.some(e => e.type === 'compaction'),
    )
    if (!isError && !looksLikeApiError && typeof result?.result === 'string' && !hasVisibleOutput) {
      // 引擎"空转"result：is_error=false、无输出且 num_turns=0 —— 本轮连 API 都没调。
      // 实测链路：会话被中断后重启（--resume），被杀后台任务合成的 task-notification
      // 排在用户 prompt 前面被当作独立命令处理（shouldQuery=false），引擎先吐一个空
      // "成功"result；用户真正的 prompt 还在引擎队列里，紧接着会有第二个 result。
      // 这种 result 不能当失败收口，保持 turn 打开等下一个 result，超时才报错。
      if (result.num_turns === 0) {
        logger.warn('ChatStore', `[${sessionId.slice(0, 8)}] no-op empty result (num_turns=0) — engine likely processed a queued system notification; keeping turn open for the follow-up result`)
        armNoOpResultFallback(sessionId, ts)
        return
      }
      // 上游请求失败后引擎回了个"成功"的空结果。重发同一份历史只会再失败一次，
      // 所以标成不可重试 —— 否则按文本分类会落到 UNKNOWN，自动重发 5 次。
      const emptyResponseError = Object.assign(
        new Error(
          'LLM returned an empty response after the upstream request failed. Please check the API configuration and try again.',
        ),
        { retryable: false },
      )
      logger.warn('ChatStore', `[${sessionId.slice(0, 8)}] empty successful result treated as error`)
      handleError(sessionId, ts, emptyResponseError)
      return
    }

    disarmNoOpResultFallback(sessionId)

    if (isError || looksLikeApiError) {
      const errorText = resultText || 'API error'
      logger.warn('ChatStore', `[${sessionId.slice(0, 8)}] result event has error, routing to handleError | isError=${isError} | looksLikeApiError=${looksLikeApiError} | errorText=${errorText.slice(0, 120)}`)
      // pi 的上游拒绝（429/5xx/网络）由引擎内部退避重试（预算见 piRetrySettings 投影），
      // 全部失败后才以 stop_reason:'error' 收场。这是"引擎已尽力"的最终失败：
      // abort+重发整段历史只会再次撞限速，前端不该再接一轮重发循环。
      const engineRetriesExhausted = result?.stop_reason === 'error'
        && getEngineDescriptor(sink.get(sessionId)?.engineType).internalRetries
      const error = Object.assign(
        new Error(errorText),
        engineRetriesExhausted ? { engineRetriesExhausted: true } : {},
        result?.noAutoRetry ? { noAutoRetry: true } : {},
      )
      handleError(sessionId, ts, error)
      return
    }

    ts.settled = true
    result = result || {}
    const elapsed = Date.now() - ts.sendStartTime
    logger.info('ChatStore', `[${sessionId.slice(0, 8)}] result event (LLM response complete) | totalElapsed=${elapsed}ms | accContentLen=${ts.accumulatedContent.length} | stopReason=${result.stop_reason || '(none)'}`)
    streamingContents.value.set(sessionId, '')
    loadingSessions.value.set(sessionId, false)

    const s = sink.get(sessionId)
    if (s) {
      s.processStatus = 'idle'
      s.lastActivityAt = Date.now()
      const msg = s.messages.find(m => m.id === ts.assistantMessageId)
      if (msg) {
        const finalText = typeof result.result === 'string' ? result.result : ''
        // 比较对象必须是**原始**累计文本：msg.content 是投影后的可见正文（去掉了成卡围栏），
        // 拿它比长度会误判成「还缺一段文本」，把同一段文字重复追加进时间线事件。
        if (finalText && finalText.length > ts.accumulatedContent.length) {
          const textEventId = ensureTextTimelineEvent(sessionId, ts)
          const deltaText = finalText.slice(ts.accumulatedContent.length)
          ts.accumulatedContent = finalText
          ts.currentTextContent += deltaText
          const textEvent = msg.timelineEvents?.find(event => event.id === textEventId)
          updateTimelineEvent(sessionId, ts, textEventId, {
            content: `${textEvent?.content || ''}${deltaText}`,
            status: 'completed'
          })
        }
        // 收口投影：流式期间隐藏的「仍未闭合围栏」这时必须回到正文里当普通代码块显示。
        const settled = syncCardProjection(sessionId, ts, msg, true)
        if (msg.content !== settled.content) msg.content = settled.content
        const settledTextEvent = ts.currentTextEventId
          ? msg.timelineEvents?.find(event => event.id === ts.currentTextEventId)
          : undefined
        if (settledTextEvent && settledTextEvent.content !== settled.blockText) {
          settledTextEvent.content = settled.blockText
        }
        completeCurrentTextEvent(sessionId, ts)
        if (msg.reasoning && !msg.reasoning.endTime) {
          msg.reasoning.endTime = Date.now()
          msg.reasoning.isExpanded = false
        }
        if (ts.currentReasoningEventId) {
          updateTimelineEvent(sessionId, ts, ts.currentReasoningEventId, { status: 'completed' })
        }
        const hasRunningTools = !!msg.toolCalls?.some(tool => tool.status === 'running' || tool.status === 'pending')
        const suspiciousToolStop = result.stop_reason === 'tool_use'
        const resultUsage = result.usage
        const previousApiCallUsage = msg.metadata?.apiCallUsage
        const previousGenUiCards = msg.metadata?.genUiCards
        const previousGenUiFallbacks = msg.metadata?.genUiCardFallbacks
        msg.metadata = {
          model: ts.model || getModel(),
          duration: Date.now() - msg.timestamp,
          // 卡片记录投影在流式期间就已写在 metadata 上，这里整块替换 metadata，
          // 必须把它们带过来 —— 否则一收口卡片就消失。
          ...(previousGenUiCards?.length ? { genUiCards: previousGenUiCards } : {}),
          ...(previousGenUiFallbacks?.length ? { genUiCardFallbacks: previousGenUiFallbacks } : {}),
          ...(resultUsage && {
            inputTokens: resultUsage.input_tokens,
            outputTokens: resultUsage.output_tokens,
            ...(typeof resultUsage.cache_read_input_tokens === 'number'
              ? { cacheReadInputTokens: resultUsage.cache_read_input_tokens }
              : {}),
            ...(typeof resultUsage.cache_creation_input_tokens === 'number'
              ? { cacheCreationInputTokens: resultUsage.cache_creation_input_tokens }
              : {}),
          }),
          ...(previousApiCallUsage ? { apiCallUsage: previousApiCallUsage } : {}),
          warning: suspiciousToolStop
            ? 'Agent 在工具调用状态下提前结束，当前模型可能没有稳定支持多轮工具调用协议。建议重试或切换为更强的工具调用模型。'
            : hasRunningTools
              ? 'Agent 已结束，但仍有工具调用未返回结果。'
              : undefined
        }

        // applyFallback 而非 refresh：后台会话（办公/定时任务）回合收口
        // 不得把全局用量快照抢绑到自己身上 —— 芯片只跟随当前显示的会话。
        if (!observed) contextUsage.applyFallback(sessionId)
        traceEvent({
          sessionId,
          messageId: ts.assistantMessageId,
          actor: 'assistant',
          type: 'assistant_turn',
          status: 'completed',
          title: 'Assistant turn completed',
          output: { content: msg.content },
          metadata: {
            [TRACE_DURATION_KEY]: msg.metadata?.duration,
            model: msg.metadata?.model,
            stopReason: result.stop_reason || '',
            warning: msg.metadata?.warning || '',
          },
        })

        const fileChanges = msg.toolCalls
          ?.filter(tc => ['Write', 'FileWrite', 'Edit', 'FileEdit', 'MultiEdit'].includes(tc.name))
          .map(tc => ({
            kind: tc.name,
            path: (tc.input?.file_path || tc.input?.path || '') as string,
          })) || []
        const verifications = msg.toolCalls
          ?.filter(tc => tc.name === 'Bash' && tc.output)
          .filter(tc => {
            const cmd = typeof tc.input?.command === 'string' ? tc.input.command : ''
            return /^\s*(npm\s+test|bun\s+test|pnpm\s+test|yarn\s+test|pytest|cargo\s+test|go\s+test|jest|vitest|mocha|ruff|eslint|biome|prettier|tsc|vue-tsc|npm\s+run\s+(test|lint|check|build|typecheck))/i.test(cmd)
          })
          .map(tc => ({
            kind: 'verification',
            result: tc.status === 'completed' ? 'pass' : 'fail',
            detail: (tc.output || '').slice(0, 300),
          })) || []
        const errors = msg.toolCalls
          ?.filter(tc => tc.status === 'error')
          .map(tc => ({ kind: tc.name, detail: (tc.output || '').slice(0, 300) })) || []

        traceEvent({
          sessionId,
          messageId: ts.assistantMessageId,
          actor: 'system',
          type: 'final_summary',
          // 走到这里说明回合已成功收口（失败路径早在 handleError 返回了）。
          // 工具级报错由 errorCount / error 字段记账，不能翻成整轮 failed。
          status: 'completed',
          title: 'Session turn summary',
          artifacts: fileChanges.length > 0 ? fileChanges : undefined,
          evidence: verifications.length > 0 ? verifications : undefined,
          error: errors.length > 0 ? { message: errors.map(e => `${e.kind}: ${e.detail}`).join('; ') } : undefined,
          metadata: {
            toolCallCount: msg.toolCalls?.length || 0,
            fileChangeCount: fileChanges.length,
            verificationCount: verifications.length,
            errorCount: errors.length,
            contentLength: msg.content.length,
          },
        })

        // 「本轮什么都没产出」的自主回合消息要删掉，但成卡的消息正文天生是空的
        // （围栏被投影走了），只有卡片记录本身算产出，不能一起删。
        if (
          ts.isAutonomous &&
          !msg.content &&
          !msg.metadata?.genUiCards?.length &&
          !msg.toolCalls?.length &&
          !msg.reasoning
        ) {
          const idx = s.messages.findIndex(m => m.id === ts.assistantMessageId)
          if (idx >= 0) s.messages.splice(idx, 1)
        }

        sink.persist(sessionId)

        // 产物收集按 mtime 时间窗归因，没有归因到会话自身的行为：纯读回合
        // （只 Read/Grep/ToolSearch 等）若工作区里恰好有别的会话/进程在窗口内
        // 写出的交付物（如并行会话生成素材、git 操作刷新 mtime），会被误挂成
        // "本轮产物"。只有本轮真的动过文件（直接写入 / 命令 / 子代理）才扫描。
        // 内置生图工具也算写者：它的结果就是产物本身，主进程直接把图片写进
        // outputs/imagegen/，一轮里可能只有 ToolSearch + 生图两个工具调用 ——
        // 不认它，这一轮的产物卡片永远不出现，文件反而被同目录下一轮收口的
        // 会话按 mtime 窗口抢走。
        const hasPotentialWriter = !!msg.toolCalls?.some(
          tc => FILE_TOOLS.has(tc.name) || COMMAND_TOOLS.has(tc.name)
            || tc.name === 'Agent' || tc.name === 'Task'
            || isImageGenToolCall(tc),
        )
        if (!observed && s.workingDirectory && hasPotentialWriter) {
          const workingDir = s.workingDirectory
          const scanWorkspaceRoot = needsWorkspaceRootScan(s.mode)
          const turnStart = ts.sendStartTime
          const targetMsgId = ts.assistantMessageId
          void (async () => {
            try {
              const artifactsApi = getArtifactsApi()
              if (!artifactsApi?.list) return
              const { artifacts } = await artifactsApi.list(workingDir, { scanWorkspaceRoot, filterGitignored: true })
              const produced = (artifacts || []).filter((a) => a.mtime >= turnStart - 1000)
              // 跨会话去重：mtime 窗口归因是全局的，同一工作目录下并行会话/进程
              // 写出的文件谁收口谁认领，同一份文件会被挂到多个会话的产物卡片上。
              // 同一路径同一 mtime = 同一次写入，只归第一个认领的会话；mtime 变了
              // 说明文件被重新生成，仍归本会话。两个会话几乎同时收口时各自都还
              // 看不到对方（persist 前枚举），属尽力而为的固有竞态。
              // 工作目录比较沿用 chatSession 的口径：normalize + toLowerCase
              // （Windows 盘符大小写、正反斜杠差异都会让去重失效）。
              const dirKey = normalizeAbsolutePath(workingDir || '').toLowerCase()
              const claimed = new Set<string>()
              for (const other of sink.listSessions?.() ?? []) {
                if (other.id === sessionId) continue
                if (normalizeAbsolutePath(other.workingDirectory || '').toLowerCase() !== dirKey) continue
                for (const m of other.messages) {
                  for (const a of m.metadata?.artifacts ?? []) claimed.add(`${a.path}\0${a.mtime}`)
                }
              }
              const owned = claimed.size === 0
                ? produced
                : produced.filter(a => !claimed.has(`${a.path}\0${a.mtime}`))
              if (owned.length === 0) return
              const sess = sink.get(sessionId)
              const target = sess?.messages.find(m => m.id === targetMsgId)
              if (!sess || !target) return
              target.metadata = { ...(target.metadata || {}), artifacts: owned }
              sess.messages = [...sess.messages]
              sink.persist(sessionId)

              // 交付物一出现就送进右侧预览。这段逻辑过去住在 ArtifactsPanel 里，
              // 而那个组件只有产物 tab 挂着时才存在 —— 没挂载就永远不自动预览，
              // 正是 issue #40 问题 4 报的"生成的 Excel 看不到实时预览"。
              // design 模式跳过：它有 DesignFileWorkspace 自己的预览区，不去抢。
              if (s.mode !== 'design' && openArtifactPreview) {
                const previewable = owned
                  .filter((a) => isAutoPreviewPath(a.path) && !autoPreviewedPaths.has(a.path))
                  .sort((a, b) => b.mtime - a.mtime)
                if (previewable.length > 0) {
                  autoPreviewedPaths.add(previewable[0].path)
                  openArtifactPreview(previewable[0].path)
                }
              }
            } catch (err) {
              console.error('[Artifacts] turn summary collect failed:', err)
            }
          })()
        }

        // 回合窗口内被改过、但没有 Write/Edit 事件点名的文件（Bash、格式化、子代理写入）。
        // 判据用 mtime 而不是"前后两次快照求差"：原地编辑行数不变时 numstat 求差会漏，
        // 而 mtime 一定跟着写盘动。只在回合真的跑过命令或子代理时才花这次采样。
        const hasExternalWriter = msg.toolCalls?.some(tc =>
          COMMAND_TOOLS.has(tc.name) || tc.name === 'Agent' || tc.name === 'Task')
        const projectRoot = hasExternalWriter ? getProjectRoot() : null
        if (!observed && hasExternalWriter && projectRoot && !msg.metadata?.commandFiles) {
          const turnStart = ts.sendStartTime
          const targetMsgId = ts.assistantMessageId
          void (async () => {
            try {
              const stats = await api.git.getChangeStats(projectRoot)
              if (!stats) return
              const hits = stats.files
                .filter(file => file.mtimeMs >= turnStart - 1000)
                .map(file => ({ path: file.path, at: file.mtimeMs }))
              if (hits.length === 0) return

              const sess = sink.get(sessionId)
              const target = sess?.messages.find(m => m.id === targetMsgId)
              if (!sess || !target) return
              // 与工具事件重名的文件不在这里判重：collect 侧按 direct 优先合并
              target.metadata = { ...(target.metadata || {}), commandFiles: hits }
              sess.messages = [...sess.messages]
              sink.persist(sessionId)
            } catch (err) {
              console.warn('[SessionChanges] turn window scan failed:', err)
            }
          })()
        }

        if (!observed) void loadTurnCheckpoints(sessionId, s.workingDirectory, true)
      }
    }

    ts.resolve?.()
    endTurn(sessionId, ts)

    // ── Goal 续跑等跨 turn 编排钩子（仅成功结算时触发）──
    // finalText 优先取 result.result，为空时回退到消息累积内容。
    if (!observed && onTurnCompleted) {
      const s = sink.get(sessionId)
      const fallbackText = s?.messages.find(m => m.id === ts.assistantMessageId)?.content || ''
      try {
        onTurnCompleted(sessionId, resultText || fallbackText)
      } catch (e) {
        logger.warn('ChatStore', `[${sessionId.slice(0, 8)}] onTurnCompleted callback failed`, { error: String(e) })
      }
    }

    // ── Turn 结局订阅点 — settled ──
    if (onTurnOutcome) {
      try { onTurnOutcome(sessionId, 'settled') } catch (e) {
        logger.warn('ChatStore', `[${sessionId.slice(0, 8)}] onTurnOutcome(settled) failed`, { error: String(e) })
      }
    }

    // ── Play notification sound when a task completes successfully ──
    const soundEnabled = !observed && isSoundOnTaskComplete()
    logger.info('ChatStore', `[${sessionId.slice(0, 8)}] task complete, soundOnTaskComplete=${soundEnabled}`)
    if (soundEnabled) {
      try { playTaskCompleteSound() } catch (e) {
        logger.warn('ChatStore', `[${sessionId.slice(0, 8)}] failed to play task complete sound`, { error: String(e) })
      }
    }

    // ── Show desktop system notification when a task completes successfully ──
    // 去重：同一 session 在 NOTIFICATION_DEBOUNCE_MS 内只通知一次，
    // 防止残留事件创建幽灵 turn 后再次触发 handleResult 导致重复通知。
    const desktopNotifyEnabled = !observed && isDesktopNotifyOnTaskComplete()
    if (desktopNotifyEnabled) {
      const lastNotified = notifiedSessions.get(sessionId)
      const now = Date.now()
      if (!lastNotified || now - lastNotified > NOTIFICATION_DEBOUNCE_MS) {
        notifiedSessions.set(sessionId, now)
        try {
          api.showNotification({
            title: i18n.global.t('chat.taskCompleteNotificationTitle', { session: getSessionTitle(sessionId) }) as string,
            message: i18n.global.t('chat.taskCompleteNotificationBody') as string,
            sessionId,
          })
        } catch (e) {
          logger.warn('ChatStore', `[${sessionId.slice(0, 8)}] failed to show task complete notification`, { error: String(e) })
        }
      } else {
        logger.info('ChatStore', `[${sessionId.slice(0, 8)}] task complete notification suppressed (debounced)`)
      }
    }
  }

  const handleError = (sessionId: string, ts: TurnState, error: unknown) => {
    if (ts.settled) return
    flushContentPatch(sessionId, ts)
    // 回合以任何非 result 方式终结（报错 / 自动重试挂起 / 中止后错误压制）都要
    // 收口未结束的 thinking：否则 timeline 事件停在 running、
    // msg.reasoning.endTime 永远为空，思考卡片一直转"思考中"。
    completeCurrentReasoningEvent(sessionId, ts)
    // 压缩中被打断 / 报错时 status 结束帧可能永不到来，兜底关闭标记（用户中止记为 aborted）
    completeRunningCompaction(sessionId, ts, userAbortedSessions.has(sessionId) ? { aborted: true } : undefined)
    const elapsed = Date.now() - ts.sendStartTime
    logger.error('ChatStore', `[${sessionId.slice(0, 8)}] error in message flow | elapsed=${elapsed}ms`, { error: String(error) })

    if (userAbortedSessions.has(sessionId)) {
      logger.info('ChatStore', `[${sessionId.slice(0, 8)}] error suppressed after user abort`)
      ts.settled = true
      loadingSessions.value.set(sessionId, false)
      streamingContents.value.set(sessionId, '')
      autoRetry.removeRetryState(sessionId)
      // 中止就是这条消息的终点：再收一次口，把流式期间藏起来的「仍未闭合围栏」放回正文，
      // 否则用户停掉一个正在出卡的回合，那段 schema 就凭空消失了。
      flushContentPatch(sessionId, ts, true)
      const s = sink.get(sessionId)
      if (s) {
        s.processStatus = 'idle'
        sink.persist(sessionId)
      }
      endTurn(sessionId, ts)
      // ── Turn 结局订阅点 — aborted ──
      if (onTurnOutcome) {
        try { onTurnOutcome(sessionId, 'aborted') } catch (e) {
          logger.warn('ChatStore', `[${sessionId.slice(0, 8)}] onTurnOutcome(aborted) failed`, { error: String(e) })
        }
      }
      return
    }

    let classified = errorHandler.classifyError(error, {
      sessionId,
      provider: getProvider(),
      model: ts.model || getModel(),
      baseUrl: getBaseUrl(),
      phase: 'stream',
    })

    // 定时任务调度器托管的回合（ts.noAutoRetry / 主进程补发的终态失败）不做自动重试或模型切换：
    // 调度器已按失败/超时收口并停了引擎，渲染层再重发等于绕过调度器重复执行任务。
    const noAutoRetry = ts.noAutoRetry === true
      || (error as { noAutoRetry?: boolean } | null | undefined)?.noAutoRetry === true

    // 模型失败切换（#170）：只有未产生有效工作且还有没试过的备用模型时接管。
    // 放在自动重试之前 —— 同一个限流模型重试五次不如换一个能用的模型。
    // pi 的 engineRetriesExhausted 只该拦住「同一个模型再重发」，不该拦住换模型。
    // 已经判过的 category 传给切换逻辑兜底，避免两套分类各判各的。
    const failover = isObserved(sessionId) || noAutoRetry
      ? null
      : ctx.tryModelFailover?.(sessionId, ts, error, classified.category) ?? null

    // 备用模型全部失败：用汇总错误代替最后一次的原始错误，且不再自动重试
    // 最后一个备用模型（它刚失败，重试只会再撞一次）。
    if (failover?.status === 'exhausted') {
      classified = {
        ...classified,
        message: i18n.global.t('chat.modelFailover.exhausted', { models: failover.models.join('、') }),
        retryable: false,
      }
    }

    // pi 以 stop_reason:'error' 收场 = 引擎内部重试已全部失败（打标见 handleResult）。
    // 再发起 abort+重发只会重复撞限速，还可能跟 followUp 队列赛跑 —— 直接落错误卡片，
    // 与 claude-code「CLI 内部重试耗尽后报错」的观感对齐。
    const engineRetriesExhausted =
      (error as { engineRetriesExhausted?: boolean }).engineRetriesExhausted === true

    if (failover) {
      autoRetry.removeRetryState(sessionId)
      if (failover.status === 'switched') {
        ts.settled = true
        return
      }
    }

    // 观察会话的重试归主进程流水线：渲染层再 abort+重发会和它抢同一个引擎会话。
    if (!isObserved(sessionId) && !noAutoRetry && !engineRetriesExhausted && !failover && autoRetry.shouldAutoRetry(sessionId, classified.retryable, userAbortedSessions)) {
      const claudeCode = getClaudeCode()
      if (claudeCode) {
        try { claudeCode.abort(sessionId) } catch { /* ignore */ }
      }

      ts.settled = true
      void initiateAutoRetry(
        sessionId,
        ts,
        classified.category,
        classified.title,
        classified.message,
        classified.retryDelay,
        extractErrorCode(classified.technicalDetail, classified.category),
      )
      return
    }

    ts.settled = true
    loadingSessions.value.set(sessionId, false)
    streamingContents.value.set(sessionId, '')

    const hadRetry = autoRetry.retryStates.value.has(sessionId)
    autoRetry.removeRetryState(sessionId)

    errorHandler.handleError(error, {
      sessionId,
      provider: getProvider(),
      model: ts.model || getModel(),
      baseUrl: getBaseUrl(),
      phase: 'stream',
    })

    const failedDurationMs = Date.now() - ts.sendStartTime
    // 失败也是收口（自动重试那条路早在上面 return 了，还会来文本，所以不能在那儿收）：
    // 气泡正文接下来会被错误文案顶掉，但时间线里的文本事件留着，未闭合围栏要在这里回到文本。
    flushContentPatch(sessionId, ts, true)

    traceEvent({
      sessionId,
      messageId: ts.assistantMessageId,
      actor: 'assistant',
      type: 'assistant_turn',
      status: 'failed',
      title: hadRetry ? 'Assistant turn failed (retries exhausted)' : 'Assistant turn failed',
      error: { message: classified.technicalDetail },
      metadata: { [TRACE_DURATION_KEY]: failedDurationMs },
    })

    sink.patchMessage(sessionId, ts.assistantMessageId, {
      content: classified.message,
      metadata: {
        model: ts.model || getModel(),
        duration: failedDurationMs,
        error: classified,
      }
    })

    const s = sink.get(sessionId)
    if (s) {
      // 回合失败（限流 / 网络 / 上游 5xx）不等于引擎进程死了：回合收口后进程只是回到
      // idle，与用户中止路径一致。误标 exited 会让侧边栏把活着的会话显示成已退出，
      // 并让 activateSession 走「重新 init」而不是复用进程。真正的进程退出由
      // handleExit / init 失败负责标记。
      s.processStatus = 'idle'
      sink.persist(sessionId)
    }

    ts.reject?.(error)
    endTurn(sessionId, ts)

    // ── Turn 结局订阅点 — failed ──
    if (onTurnOutcome) {
      try { onTurnOutcome(sessionId, 'failed') } catch (e) {
        logger.warn('ChatStore', `[${sessionId.slice(0, 8)}] onTurnOutcome(failed) failed`, { error: String(e) })
      }
    }
  }

  const handleExit = (sessionId: string, ts: TurnState, data: number | null | { code?: number | null; signal?: string | null; stderr?: string }) => {
    let exitCode: number | null = null
    let stderrTail: string | undefined
    let signal: string | null | undefined
    if (typeof data === 'number' || data === null) {
      exitCode = data
    } else if (data && typeof data === 'object') {
      exitCode = data.code ?? null
      stderrTail = data.stderr || undefined
      signal = data.signal ?? undefined
    }

    logger.warn('ChatStore', `[${sessionId.slice(0, 8)}] process exit event | code=${exitCode}${signal ? ` | signal=${signal}` : ''}${stderrTail ? ` | stderr=${stderrTail.slice(0, 200)}` : ''}`)

    if (exitCode !== null && exitCode !== 0) {
      const detail = stderrTail
        ? stderrTail.split(/\r?\n/).filter(Boolean).slice(-3).join(' | ')
        : undefined
      const msg = detail
        ? `Process exited with code ${exitCode}: ${detail}`
        : `Process exited with code ${exitCode}`
      handleError(sessionId, ts, new Error(msg))
      // 进程真的非零退出 —— 这才是 exited 的来源。handleError 会把回合按失败收口成
      // idle（引擎仍活着的假设），这里必须以 exit 事实覆盖。
      const s = sink.get(sessionId)
      if (s) {
        s.processStatus = 'exited'
        sink.persist(sessionId)
      }
      return
    }
  }

  /**
   * 引擎有任何真实产出（助手消息 / 工具调用 / 流事件）时调用。
   *
   * 「空转 result 后 120s 没有后续 result」只是"引擎这一轮什么都没做"的推断；
   * 一旦有产出就说明推断不成立。长工具（npm build 实测 9 分钟）期间渲染层收不到
   * result，若只按时间判死，会把一个正在跑工具的健康回合误报成
   * "engine produced no output"，并提前结算 turn —— 之后引擎再产出的事件就落到
   * 一个已经结束的回合上，用户重发还会和引擎里排队的 prompt 抢同一个会话。
   */
  const noteTurnActivity = (sessionId: string) => {
    disarmNoOpResultFallback(sessionId)
  }

  return { handleResult, handleError, handleExit, noteTurnActivity }
}
