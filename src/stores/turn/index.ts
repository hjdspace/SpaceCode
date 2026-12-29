import { defineStore } from 'pinia'
import { ref, computed } from 'vue'
import { api } from '@/services/electronAPI'
import { errorHandler } from '@/services/errorHandler'
import { useChatSessionStore } from '../chatSession'
import { useAppStore } from '../app'
import { isHtmlPreviewPath, isImagePreviewPath, isOfficePreviewPath } from '@/utils/artifactFormat'
import type { TeamCommand, TeamCommandValue, TeamResult } from '@/shared/channels/team'
import { useSettingsStore } from '../settings'
import { useContextUsageStore } from '../contextUsage'
import { useFileWriteLedgerStore } from '../fileWriteLedger'
import type { SessionSink } from '../turnSink'
import { ErrorCategory, type Message, type ModelSwitchMeta, type Session } from '@/types'
import { permissionService, type PermissionRequest, type PermissionUpdate } from '@/services/permissionService'
import { extensionDialogService, type ExtensionDialog } from '@/services/extensionDialogService'
import type { ExtensionDialogAnswer, ExtensionDialogClosedEvent, ExtensionDialogRequest } from '@/shared/channels/claudeCode'
import { isEngineBlockedPayload } from '@/shared/engineErrors'
import {
  classifyModelFailure,
  failoverCooldownMs,
  isFailoverFailure,
  modelKey,
  nextBackupModel,
  shouldRestorePrimary,
  turnProducedWork,
  type ModelRef,
} from '@/shared/modelFailover'
import { notifyExtensionDialogWaiting, notifyWaitingForUser } from '@/services/waitNotification'
import {
  isTeammateRawMessage,
  isSidechainMessage,
} from '@/services/teamTranscriptService'
import { useAutoRetry } from '@/composables/useAutoRetry'
import type { GenuiSubmissionUserMessageMetadata } from '@/types/genui'
import type { ElectronClaudeCodeAPI } from '@/types/electron'
import { TurnInFlightError, type PendingMessage, type ToolPromptDecision, type TurnState } from './types'
import type {
  EngineAssistantPayload,
  EngineResultPayload,
  EngineStreamEventPayload,
  EngineSystemPayload,
  EngineToolResultPayload,
  EngineToolUsePayload,
  EngineUserMessagePayload,
  ModelFailoverResult,
  RemoteUserMessagePayload,
} from './eventHandlers/types'
import { createTimelineAssembler } from './timelineAssembler'
import { createTurnStateMachine } from './turnStateMachine'
import { createTeamDmMessageSync } from '@/lib/teamDmMessageSync'
import { createEventHandlers, isSyntheticApiErrorAssistant, type ArtifactsApi } from './eventHandlers'
import { useGoalStore } from '../goal'
import { buildContinuationPrompt, parseGoalMarkers, MAX_GOAL_TURNS } from '@/lib/goalPrompts'
import { i18n } from '@/i18n'
import { createUuid } from '@/utils/uuid'

// Re-export — 外部模块通过 @/stores/turn 导入这些符号
export type { TurnState } from './types'
export { MAX_INMEMORY_TOOL_OUTPUT, TurnInFlightError } from './types'

/**
 * sendMessage 的附件口径。宿主（主聊天 ChatPanel、队友 DM）共用同一形状，
 * 从前藏在 store 函数体内、宿主只能就地重抄 —— 现提升到模块级导出，
 * 修缝而不是复制（ADR 0011 同一精神）。
 */
export interface MessageAttachments {
  files?: { name: string; path: string; isFolder: boolean }[]
  images?: { id: string; name: string; type: 'image'; mimeType: string; previewUrl: string; data: string }[]
}

// ADR-0003: Turn store 必须在 WebSocket 连接前完成订阅注册。
// 模块级 initialized 标记：store 工厂首次实例化时记录一次初始化日志，
// 用于在启动日志中验证 bootstrap 顺序（事件订阅先于 WS 连接）。
let initialized = false

// 测试可注入 fake api；生产用真实 api。
// 只声明 turn store 实际消费的成员子集：claudeCode 全量事件订阅 + 会话/工具方法，
// artifacts / image 为可选（注入的 fake 往往只实现其中一部分）。
export interface TurnStoreApi {
  claudeCode: ElectronClaudeCodeAPI | null
  artifacts?: ArtifactsApi
  image?: { save?: (id: string, data: string) => Promise<unknown> } | null
  /** 团队域命令桥（DM 消息落 SQLite，PA-09）；缺省 = 非桌面降级，DM 同步旁路。 */
  team?: {
    command?: (command: TeamCommand) => Promise<TeamResult<TeamCommandValue>>
  } | null
}

export function useTurnStore(injectedApi?: unknown) {
  return defineStore('turn', () => {
    if (!initialized) {
      initialized = true
      console.log('[Turn] Turn store initialized — event subscriptions registered')
    }
    // type-assertion: fake api 只实现 TurnStoreApi 的成员子集（事件订阅 + sendMessage 等），
    // 未实现的成员（getSessionStatus / stop 等）在测试路径上不会被触达，且运行时有守卫。
    const resolvedApi = (injectedApi ?? api) as TurnStoreApi
    const sessionStore = useChatSessionStore()
    const settingsStore = useSettingsStore()

    // sink：chatSession 实现 SessionSink。生产中直接绑定到 sessionStore 的方法。
    // DM 会话（PA-09 #138）在 append/patch/persist 三个 seam 上额外同步到团队域
    // SQLite：append 立即落库、patch 标脏、persist/收尾 upsert 最终内容（只落一份）。
    // 普通（非 DM）会话在 dmMessageSync 内部完全旁路，行为不变。
    const dmMessageSync = createTeamDmMessageSync({
      getDm: (sid) => {
        const session = sessionStore.sessions.find(
          s => s.id === sid && s.sessionType === 'teammateDm',
        )
        return session?.dmTeammateId
          ? { sessionId: sid, teammateId: session.dmTeammateId, messages: session.messages }
          : null
      },
      send: (command) => {
        const sendCommand = resolvedApi.team?.command
        if (!sendCommand) return Promise.reject(new Error('team bridge unavailable'))
        return sendCommand(command).then((result) => {
          if (!result.ok) throw new Error(`team command failed: ${result.error.code}`)
        })
      },
    })
    const sink: SessionSink = {
      get: (sid) => sessionStore.sessions.find(s => s.id === sid),
      appendMessage: (sid, msg) => {
        const stored = sessionStore.addMessage(msg, sid)
        dmMessageSync.onAppend(sid, stored)
        return stored
      },
      patchMessage: (sid, mid, patch) => {
        sessionStore.updateMessage(mid, patch, sid)
        dmMessageSync.onPatch(sid, mid)
      },
      patchToolCall: (sid, mid, tid, status) => sessionStore.updateToolCallForSession(sid, mid, tid, status),
      persist: (sid) => {
        sessionStore.saveToStorageForSession(sid)
        void dmMessageSync.flush(sid)
      },
      ensureSession: (sid, hint) => sessionStore.ensureSession(sid, hint),
      // 只读枚举：回合收口的产物收集用它做跨会话去重（同一次写入只归第一个认领的会话）
      listSessions: () => sessionStore.sessions,
    }

    const streamingContents = ref<Map<string, string>>(new Map())
    const loadingSessions = ref<Map<string, boolean>>(new Map())
    // ── 引擎启动阶段反馈 ──
    // 发送时引擎尚未发出 system/init 的会话集合：UI 据此把「正在思考」
    // 换成「正在启动引擎」，让用户知道长等待是冷启动（spawn + MCP 握手）造成的。
    const engineStartingSessions = ref<Set<string>>(new Set())
    // system/init 的 MCP 握手结果：sessionId → 连接失败的 server 名单（空数组 = 全部成功）。
    // Map 中存在该 sessionId 即代表「引擎已完成本轮 init」。
    const engineMcpFailures = ref<Map<string, string[]>>(new Map())
    // 基于 currentSessionId 的便利 computed（从 chatStream.ts 迁移）
    const isLoading = computed(() =>
      sessionStore.currentSessionId ? (loadingSessions.value.get(sessionStore.currentSessionId) ?? false) : false
    )
    const streamingContent = computed(() =>
      sessionStore.currentSessionId ? (streamingContents.value.get(sessionStore.currentSessionId) ?? '') : ''
    )
    /** 该会话的引擎是否处于本轮发送的冷启动阶段（尚未收到 system/init） */
    const isEngineStarting = (sessionId: string | null | undefined): boolean =>
      !!sessionId && engineStartingSessions.value.has(sessionId)
    /** 该会话最近一次 system/init 中连接失败的 MCP server 名单 */
    const getMcpFailures = (sessionId: string | null | undefined): string[] =>
      (sessionId && engineMcpFailures.value.get(sessionId)) || []
    const pendingSendMessages = new Set<string>()
    const userAbortedSessions = new Set<string>()

    // ── 权限请求状态 ──
    // 单一数据源：permissionService。turn store 不再维护本地副本，避免同步不一致。
    const pendingPermissions = computed(() => permissionService.getPendingPermissions())

    /** 会话显示名（无标题时用短 id 兜底），供桌面通知标题使用 */
    const sessionTitle = (sessionId: string) => {
      const s = sessionStore.sessions.find(s => s.id === sessionId)
      return s?.title?.trim() || sessionId.slice(0, 8)
    }

    // ────────────────────────────────────────────────────────────────────
    // Pending Messages（任务 9 从 chatStream.ts 迁移）
    // ────────────────────────────────────────────────────────────────────
    const pendingMessages = ref<Map<string, PendingMessage[]>>(new Map())

    function addPendingMessage(sessionId: string, msg: PendingMessage) {
      const queue = pendingMessages.value.get(sessionId) || []
      queue.push(msg)
      pendingMessages.value.set(sessionId, queue)
    }

    /**
     * 插话消息要排在所有普通排队消息之前 —— 它被请求的是“现在就发”。
     * 多次插话保持先后：排在上一条待插入之后，但仍在普通排队之前。
     */
    function addPendingMessageAtFront(sessionId: string, msg: PendingMessage) {
      const queue = pendingMessages.value.get(sessionId) || []
      let idx = 0
      while (idx < queue.length && queue[idx].priority === 'now') idx++
      queue.splice(idx, 0, msg)
      pendingMessages.value.set(sessionId, queue)
    }

    function removePendingMessage(sessionId: string, msgId: string) {
      const queue = pendingMessages.value.get(sessionId) || []
      const idx = queue.findIndex(m => m.id === msgId)
      if (idx >= 0) queue.splice(idx, 1)
      pendingMessages.value.set(sessionId, queue)
    }

    function recallPendingMessage(sessionId: string, msgId: string): PendingMessage | undefined {
      const queue = pendingMessages.value.get(sessionId) || []
      const idx = queue.findIndex(m => m.id === msgId)
      if (idx < 0) return undefined
      const [msg] = queue.splice(idx, 1)
      pendingMessages.value.set(sessionId, queue)
      return msg
    }

    function getPendingMessages(sessionId: string): PendingMessage[] {
      return pendingMessages.value.get(sessionId) || []
    }

    function clearPendingMessages(sessionId: string) {
      pendingMessages.value.delete(sessionId)
    }

    // ────────────────────────────────────────────────────────────────────
    // auto-retry 状态机（任务 9 从 chatStream.ts 迁移）
    // ────────────────────────────────────────────────────────────────────
    const autoRetry = useAutoRetry({
      maxRetries: 5,
      initialDelayMs: 2_000,
      maxDelayMs: 60_000,
      jitterMs: 1_000,
    })

    /**
     * 放还一条被 auto-retry 停在 turnStates 里的 turn。
     *
     * handleError 的自动重试分支只置 `settled = true` 不 endTurn（重试还要用这个
     * ts），所以重试一旦作废，必须有人把它从 map 里摘掉 —— 否则 sendMessage 的
     * 「已有在飞 turn」检查会永久吞掉这个会话之后的每一条消息：用户消息已经贴上
     * 屏幕，引擎却永远收不到，表现就是「发了没反应」。
     *
     * 只在自己仍然持有这条 turn 时收口：期间可能已被 abort 或新 turn 接管。
     */
    function releaseParkedTurn(sessionId: string, ts: TurnState): void {
      if (turnStates.get(sessionId) !== ts) return
      ts.settled = true
      // parked 的 ts 带着 sendMessage 那次调用的 resolve，不调它那条 Promise 永远悬着
      ts.resolve?.()
      endTurn(sessionId, ts)
      loadingSessions.value.set(sessionId, false)
      streamingContents.value.set(sessionId, '')
      const s = sink.get(sessionId)
      if (s) {
        s.processStatus = 'idle'
        sink.persist(sessionId)
      }
    }

    async function initiateAutoRetry(
      sessionId: string,
      ts: TurnState,
      errorCategory: ErrorCategory,
      errorTitle: string,
      errorMessage: string,
      retryDelayHint?: number,
      errorCode?: string,
    ): Promise<void> {
      const state = autoRetry.recordRetryableError(sessionId, errorCategory, errorTitle, errorMessage, retryDelayHint, ts.assistantMessageId, errorCode)
      const attempt = state.attempt
      const delayMs = state.delayMs

      /** 这条重试作废了：交还 turn，别让它继续挡住后续消息 */
      const giveUp = (): void => {
        autoRetry.removeRetryState(sessionId)
        releaseParkedTurn(sessionId, ts)
      }

      sessionStore.logger.info('ChatStore', `[${sessionId.slice(0, 8)}] auto-retry scheduled | attempt=${attempt}/${state.maxRetries} | delay=${delayMs}ms | category=${errorCategory}`)

      // ① 更新助手消息：显示重试状态（不覆盖已有内容，保留 LLM 中断前的输出）
      const existingMsg = sink.get(sessionId)?.messages.find(m => m.id === ts.assistantMessageId)
      sink.patchMessage(sessionId, ts.assistantMessageId, {
        metadata: {
          ...(existingMsg?.metadata || {}),
          model: (() => {
            const s = sessionStore.sessions.find(x => x.id === sessionId)
            return s?.model || settingsStore.config.model
          })(),
          retryState: { ...state },
        },
      })

      // ② 保持 loading 状态，让用户看到转圈
      loadingSessions.value.set(sessionId, true)

      // ③ 等待退避延迟
      await new Promise<void>(resolve => setTimeout(resolve, delayMs))

      // 检查是否被取消
      const cur = autoRetry.retryStates.value.get(sessionId)
      if (!cur || cur.aborted) {
        sessionStore.logger.info('ChatStore', `[${sessionId.slice(0, 8)}] auto-retry aborted by user`)
        giveUp()
        return
      }

      // ④ 获取上一条用户消息
      const session = sink.get(sessionId)
      if (!session) {
        giveUp()
        return
      }

      const lastUserMsg = [...session.messages].reverse().find(m => m.role === 'user')
      if (!lastUserMsg) {
        giveUp()
        return
      }

      // ⑤ 移除当前失败的助手占位消息（仅当消息无内容时；有内容则保留，让用户看到中断前的 LLM 输出）
      const failedIdx = session.messages.findIndex(m => m.id === ts.assistantMessageId)
      if (failedIdx >= 0) {
        const failedMsg = session.messages[failedIdx]
        if (!failedMsg.content && !failedMsg.toolCalls?.length && !failedMsg.reasoning) {
          session.messages.splice(failedIdx, 1)
        }
      }

      // ⑥ 结束当前 turn（不报错），为重试腾出位置
      turnStates.delete(sessionId)

      // ⑥′ 重发前先等引擎确认停止。Pi 默认自己也做 429 退避重试，两个重试循环并行时
      // 这条重发会撞上仍在 streaming 的 run，被引擎判成 "Agent is already processing"
      // 并整条丢弃 —— 用户看到的就是「发了没反应」。
      const claudeCode = resolvedApi.claudeCode
      try {
        await claudeCode?.abort(sessionId)
      } catch { /* 尽力而为：停不下来仍可由引擎侧排队兜住 */ }

      // ⑦ 确保引擎进程存活：429 等错误会导致子进程退出
      try {
        if (claudeCode) {
          const status = await claudeCode.getSessionStatus(sessionId)
          if (!status?.isRunning || status?.status === 'exited') {
            sessionStore.logger.info('ChatStore', `[${sessionId.slice(0, 8)}] auto-retry: engine process exited, restarting`)
            try { await claudeCode.stop(sessionId) } catch { /* ignore */ }
            session.processStatus = 'none'
            await sessionStore.initClaudeCodeSession(sessionId)
          }
        }
      } catch (e) {
        sessionStore.logger.warn('ChatStore', `[${sessionId.slice(0, 8)}] auto-retry: engine restart failed`, { error: String(e) })
      }

      // ⑧ 重新发送用户消息（不创建用户消息气泡，保留重试计数）
      try {
        await resendForRetry(sessionId, lastUserMsg.content)
      } catch (retryError) {
        sessionStore.logger.error('ChatStore', `[${sessionId.slice(0, 8)}] auto-retry resendForRetry failed`, { error: String(retryError) })
      }
    }

    // resendForRetry：被 initiateAutoRetry 调用，重新发送用户消息以触发重试。
    // 不创建用户消息气泡（已有用户消息），仅重启引擎 IPC。
    async function resendForRetry(sessionId: string, content: string): Promise<void> {
      const session = sink.get(sessionId)
      if (!session) return

      // ★ 清除用户中止标记（防御性：正常流程不应走到这里，但避免竞态）
      userAbortedSessions.delete(sessionId)

      const claudeCode = resolvedApi.claudeCode
      if (!claudeCode) {
        sessionStore.logger.error('ChatStore', `[${sessionId.slice(0, 8)}] resendForRetry: claudeCode API not available`)
        return
      }

      loadingSessions.value.set(sessionId, true)
      if (session.processStatus !== 'active') {
        session.processStatus = 'active'
      }

      pendingSendMessages.add(sessionId)

      await new Promise<void>((resolve, reject) => {
        const ts = beginTurn(sessionId, { isAutonomous: false, resolve, reject })
        ts.prompt = content
        pendingSendMessages.delete(sessionId)

        claudeCode.sendMessage(sessionId, content).catch((error: unknown) => {
          sessionStore.logger.error('ChatStore', `[${sessionId.slice(0, 8)}] retry IPC sendMessage rejected`, { error: String(error) })
          const cur = turnStates.get(sessionId)
          if (cur === ts) handleError(sessionId, ts, error)
        })
      }).catch((error) => {
        sessionStore.logger.error('ChatStore', `[${sessionId.slice(0, 8)}] resendForRetry outer catch`, { error: String(error) })
        loadingSessions.value.set(sessionId, false)
        streamingContents.value.set(sessionId, '')
        pendingSendMessages.delete(sessionId)
      })
    }

    // ────────────────────────────────────────────────────────────────────
    // 模型失败切换（#170）
    // ────────────────────────────────────────────────────────────────────

    /** 会话当前实际使用的模型引用；缺模型时没有可切换的对象。 */
    function currentModelRef(session: Session): ModelRef | null {
      if (!session.model) return null
      return {
        provider: session.provider ?? 'anthropic',
        model: session.model,
        effort: session.reasoningEffort ?? 'high',
      }
    }

    /** 聊天流里的一行系统提示；正文与 metadata 都由这里产出，渲染层只负责折叠。 */
    function appendModelSwitchMessage(sessionId: string, meta: ModelSwitchMeta): void {
      const reason = i18n.global.t(`chat.modelFailover.reasons.${meta.reason}`)
      const content = meta.kind === 'switched'
        ? i18n.global.t('chat.modelFailover.switched', { model: meta.to.model, reason })
        : i18n.global.t('chat.modelFailover.restored', { model: meta.to.model })
      sink.appendMessage(sessionId, {
        role: 'system',
        content,
        metadata: { modelSwitch: meta },
      })
    }

    /**
     * 回合失败后尝试切到下一个备用模型。
     *
     * 返回 'switched' = 已换模型并在异步重放；'exhausted' = 备用模型已全部试过，
     * 由 handleError 落汇总错误；null = 不适用，走原有自动重试 / 错误卡片。
     *
     * 这里只做同步判断（逐个纯函数），真正的 abort / 重启 / 重发交给
     * performModelFailover 异步执行 —— handleError 的其余分支依赖同步返回。
     */
    function tryModelFailover(
      sessionId: string,
      ts: TurnState,
      error: unknown,
      fallbackCategory?: string,
    ): ModelFailoverResult {
      const session = sink.get(sessionId)
      const active = session ? currentModelRef(session) : null
      if (!session || !active) return null
      const backups = session.backupModels ?? []
      if (backups.length === 0) return null

      const kind = classifyModelFailure(
        error instanceof Error ? error.message : error,
        fallbackCategory,
      )
      if (!isFailoverFailure(kind)) return null

      // 已产生有效工作（写过文本 / 跑过工具）：重放会让用户看到同一段回答
      // 重新生成、工具被重复执行。这种情况如实报错，不重放。
      const assistant = session.messages.find(m => m.id === ts.assistantMessageId)
      const producedWork = turnProducedWork({
        text: ts.accumulatedContent,
        messageContent: assistant?.content,
        hasToolCalls: Boolean(assistant?.toolCalls?.length),
      })
      if (producedWork) {
        sessionStore.logger.info('ChatStore', `[${sessionId.slice(0, 8)}] model failover skipped: turn produced work | reason=${kind}`)
        return null
      }

      const primary = session.modelFailover?.primary ?? active
      const tried = [...new Set([
        ...(session.modelFailover?.tried ?? []),
        modelKey(primary),
        modelKey(active),
      ])]
      // provider 由全局连接配置决定（spawn 下发 config.provider），当前版本无法按
      // 备用模型切换 provider。跨 provider 的条目跳过，避免把 openai 的模型发到
      // anthropic 端点后收到 400、卡在一个不可用模型上。
      const eligible = backups.filter(backup => backup.provider === active.provider)
      const next = nextBackupModel(primary, eligible, tried)
      if (!next) {
        if (!session.modelFailover) {
          sessionStore.logger.info('ChatStore', `[${sessionId.slice(0, 8)}] model failover not applicable | reason=${kind}`)
          return null
        }
        sessionStore.logger.warn('ChatStore', `[${sessionId.slice(0, 8)}] model failover exhausted | tried=${tried.join(',')} | reason=${kind}`)
        return { status: 'exhausted', models: tried.map(key => key.slice(key.indexOf('/') + 1)) }
      }

      const cooldown = failoverCooldownMs(kind)
      session.modelFailover = {
        primary,
        active: next,
        reason: kind,
        // 限流会自己恢复，记下到期时间以便切回；账单/鉴权只能由用户重置。
        usageLimitReturnAt: cooldown > 0 ? Date.now() + cooldown : null,
        tried,
      }
      session.model = next.model
      session.reasoningEffort = next.effort
      appendModelSwitchMessage(sessionId, { kind: 'switched', from: active, to: next, reason: kind })
      sink.persist(sessionId)
      sessionStore.logger.warn('ChatStore', `[${sessionId.slice(0, 8)}] model failover | ${active.model} → ${next.model} | reason=${kind}`)

      // 重放的是本回合真正发给引擎的 prompt；自主唤醒 / hideUserMessage 的正文
      // 不在消息列表里，反查聊天记录会重放别的内容。
      void performModelFailover(sessionId, ts, ts.prompt ?? null)
      return { status: 'switched' }
    }

    /** 换模型重放：停进程（模型只在 spawn 时生效）→ 带 resume 重启 → 重发上一条用户消息。 */
    async function performModelFailover(sessionId: string, ts: TurnState, content: string | null): Promise<void> {
      const session = sink.get(sessionId)
      if (!session) return
      autoRetry.removeRetryState(sessionId)

      // 重放会新建助手消息：先移除本回合的空占位（与自动重试 ⑤ 同口径），
      // 避免聊天流里留下一条永远空着的助手气泡。
      const placeholderIdx = session.messages.findIndex(m => m.id === ts.assistantMessageId)
      if (placeholderIdx >= 0) {
        const placeholder = session.messages[placeholderIdx]
        if (!placeholder.content && !placeholder.toolCalls?.length && !placeholder.reasoning) {
          session.messages.splice(placeholderIdx, 1)
        }
      }

      const claudeCode = resolvedApi.claudeCode
      // resume id 必须在 stop 之前取：进程退出后 engineSessionId 可能已被清空。
      const resumeId = session.engineSessionId
      try {
        await claudeCode?.abort(sessionId)
      } catch { /* 停不下来仍由后续 stop 兜底 */ }
      try {
        await claudeCode?.stop(sessionId)
      } catch { /* ignore */ }

      session._resumeSessionId = resumeId || undefined
      session.processStatus = 'none'
      // 释放原 turn：这条 sendMessage Promise 不能永远悬着（同 releaseParkedTurn）
      turnStates.delete(sessionId)
      ts.resolve?.()
      sink.persist(sessionId)

      try {
        await sessionStore.initClaudeCodeSession(sessionId)
      } catch (error) {
        sessionStore.logger.error('ChatStore', `[${sessionId.slice(0, 8)}] model failover restart failed`, { error: String(error) })
        session.processStatus = 'exited'
        const classified = errorHandler.handleError(error, { sessionId, phase: 'init' })
        sink.appendMessage(sessionId, {
          role: 'assistant',
          content: classified.message,
          metadata: { error: classified },
        })
        loadingSessions.value.set(sessionId, false)
        sink.persist(sessionId)
        endTurn(sessionId, ts)
        return
      }

      if (!content) {
        loadingSessions.value.set(sessionId, false)
        endTurn(sessionId, ts)
        return
      }
      await resendForRetry(sessionId, content)
    }

    /** 限流冷却到期：下一条用户消息先切回主模型（需要重启进程，模型只在 spawn 时生效）。 */
    async function maybeRestorePrimaryModel(sessionId: string): Promise<void> {
      const session = sink.get(sessionId)
      const state = session?.modelFailover
      if (!session || !state) return
      if (!shouldRestorePrimary(state, Date.now())) return

      const from = state.active
      const to = state.primary
      session.model = to.model
      session.reasoningEffort = to.effort
      session.modelFailover = undefined
      appendModelSwitchMessage(sessionId, { kind: 'restored', from, to, reason: state.reason })
      sessionStore.logger.info('ChatStore', `[${sessionId.slice(0, 8)}] model failover restored | ${from.model} → ${to.model}`)
      sink.persist(sessionId)

      const claudeCode = resolvedApi.claudeCode
      if (!claudeCode) return
      // 切回主模型不能丢掉引擎上下文：stop 前记下 resume id，重启时带上。
      const resumeId = session.engineSessionId
      try {
        await claudeCode.stop(sessionId)
      } catch { /* 停不下来时 init 仍会按新模型重建 */ }
      session._resumeSessionId = resumeId || undefined
      session.processStatus = 'none'
      sink.persist(sessionId)
    }

    // cancelRetry：用户主动取消正在进行的自动重试。
    async function cancelRetry(): Promise<void> {
      const sid = sessionStore.currentSessionId
      if (!sid) return
      const cancelled = autoRetry.cancelRetry(sid)
      if (!cancelled) return

      // 清理 loading 状态
      loadingSessions.value.set(sid, false)
      streamingContents.value.set(sid, '')

      // 清理 turn
      const ts = turnStates.get(sid)
      if (ts && !ts.settled) {
        ts.settled = true
        ts.resolve?.()
        turnStates.delete(sid)
      }

      autoRetry.removeRetryState(sid)

      const s = sink.get(sid)
      if (s) {
        s.processStatus = 'idle'
        sink.persist(sid)
      }
    }

    // ────────────────────────────────────────────────────────────────────
    // Timeline / message helpers — 委托给 timelineAssembler 深模块
    const timelineAssembler = createTimelineAssembler(sink)

    // ────────────────────────────────────────────────────────────────────
    // Turn 深模块编排：状态机 → 事件处理器。
    // ────────────────────────────────────────────────────────────────────

    const stateMachine = createTurnStateMachine({
      sink,
      traceEvent: sessionStore.traceEvent.bind(sessionStore),
      loadingSessions,
      streamingContents,
      pendingSendMessages,
      userAbortedSessions,
    })

        // ── Turn 结局订阅点 ──
    // 编排引擎等外部模块订阅此信号获取 turn 完成事件。
    const turnOutcomeListeners = new Set<(sessionId: string, outcome: 'settled' | 'failed' | 'aborted') => void>()

    function onTurnOutcome(listener: (sessionId: string, outcome: 'settled' | 'failed' | 'aborted') => void): () => void {
      turnOutcomeListeners.add(listener)
      return () => turnOutcomeListeners.delete(listener)
    }

    const handlers = createEventHandlers({
      sink,
      stateMachine,
      timeline: timelineAssembler,
      streamingContents,
      loadingSessions,
      pendingSendMessages,
      userAbortedSessions,
      logger: sessionStore.logger,
      traceEvent: sessionStore.traceEvent.bind(sessionStore),
      selectSession: (sid: string) => { void sessionStore.selectSession(sid) },
      getCurrentSessionId: () => sessionStore.currentSessionId ?? undefined,
      updateTaskStateFromToolResult: sessionStore.updateTaskStateFromToolResult,
      loadTurnCheckpoints: (sid: string, projectPathOverride?: string, force?: boolean) => {
        void sessionStore.loadTurnCheckpoints(sid, projectPathOverride, force)
      },
      getModel: () => {
        const sid = sessionStore.currentSessionId
        const session = sid ? sessionStore.sessions.find(s => s.id === sid) : undefined
        return session?.model || settingsStore.config.model
      },
      getProvider: () => settingsStore.config.provider,
      getBaseUrl: () => settingsStore.config.baseUrl,
      autoRetry,
      initiateAutoRetry,
      tryModelFailover,
      contextUsage: useContextUsageStore(),
      fileWriteLedger: useFileWriteLedgerStore(),
      errorHandler,
      getClaudeCode: () => resolvedApi.claudeCode ?? null,
      getArtifactsApi: () => resolvedApi.artifacts ?? null,
      getProjectRoot: () => useAppStore().projectRoot,
      openArtifactPreview: (filePath: string) => {
        const appStore = useAppStore()
        if (isOfficePreviewPath(filePath)) appStore.openOfficePreview(filePath)
        else if (isHtmlPreviewPath(filePath)) appStore.openFileInWebview(filePath)
        else if (isImagePreviewPath(filePath)) appStore.openImageFile(filePath)
      },
      isSoundOnTaskComplete: () => !!settingsStore.appearance?.soundOnTaskComplete,
      // 旧存档 appearance 无此键 → 视为默认开启（与 UI 默认值一致），仅显式 false 才关闭
      isDesktopNotifyOnTaskComplete: () => settingsStore.appearance?.desktopNotifyOnTaskComplete !== false,
      getSessionTitle: sessionTitle,
      onTurnCompleted: (sessionId: string, finalText: string) => {
        void handleGoalTurnResult(sessionId, finalText)
      },
      onTurnOutcome: (sessionId: string, outcome: 'settled' | 'failed' | 'aborted') => {
        for (const listener of turnOutcomeListeners) {
          try { listener(sessionId, outcome) } catch { /* listener 错误不影响 turn 流程 */ }
        }
        // 回合收口是最终状态（用时/用量/卡片提交状态等前端 metadata 只在 localStorage）：
        // 立即落盘，不留在后台合批窗口里等待（崩溃/强杀会丢最后一轮收口信息）。
        sessionStore.flushSaveNow()
      },
      // 工具状态变化后判断插话是否已到安全点（工具全部收尾）
      onToolSettled: (sessionId: string) => maybeAbortForSteer(sessionId),
    })

    const {
      turnStates,
      beginTurn,
      endTurn,
      ensureTurn,
    } = stateMachine

    // ────────────────────────────────────────────────────────────────────
    // 「立即发送 / 插话」：把队列消息提到队首，并在安全点（无在跑工具）结束
    // 当前回合；回合收口后宿主侧的队列接棒逻辑把它作为新回合发出。
    // ────────────────────────────────────────────────────────────────────

    /** 等当前工具收尾的最长时限：async Agent 之类可能迟迟不出结果 */
    const STEER_BOUNDARY_TIMEOUT_MS = 15_000
    const steerTimers = new Map<string, ReturnType<typeof setTimeout>>()
    /** 插话触发的收口：宿主 flush 队列前多等一下，别让旧回合迟到的 result 记到新回合头上 */
    const steerAbortFlushes = new Set<string>()

    function clearSteerTimer(sessionId: string): void {
      const timer = steerTimers.get(sessionId)
      if (timer) {
        clearTimeout(timer)
        steerTimers.delete(sessionId)
      }
    }

    /** 当前回合是否还有在跑 / 待授权的工具 */
    function hasRunningTools(sessionId: string): boolean {
      const ts = turnStates.get(sessionId)
      if (!ts) return false
      const msg = sink.get(sessionId)?.messages.find(m => m.id === ts.assistantMessageId)
      return !!msg?.toolCalls?.some(tool => tool.status === 'running' || tool.status === 'pending')
    }

    /** 工具回包后调用：插话请求已到安全点就中止本轮 */
    function maybeAbortForSteer(sessionId: string): void {
      const ts = turnStates.get(sessionId)
      if (!ts || ts.settled || !ts.steerRequested) return
      if (hasRunningTools(sessionId)) return
      ts.steerRequested = false
      clearSteerTimer(sessionId)
      sessionStore.logger.info('ChatStore', `steer boundary reached, aborting current turn | sessionId=${sessionId.slice(0, 8)}`)
      void abort(sessionId, { reason: 'steer' })
    }

    /**
     * 「立即发送」：把消息提到队首并在安全点结束当前回合。
     * 返回 false 表示当前没有在飞回合 —— 调用方应立即按普通发送处理。
     */
    function steerPendingMessage(sessionId: string, msgId: string): boolean {
      const ts = turnStates.get(sessionId)
      if (!ts || ts.settled) return false

      const recalled = recallPendingMessage(sessionId, msgId)
      if (!recalled) return false
      addPendingMessageAtFront(sessionId, { ...recalled, priority: 'now' })

      if (hasRunningTools(sessionId)) {
        // 工具还在跑：等它收尾再打断，别把文件写入 / 命令砍在半路
        ts.steerRequested = true
        clearSteerTimer(sessionId)
        steerTimers.set(sessionId, setTimeout(() => {
          steerTimers.delete(sessionId)
          if (turnStates.get(sessionId) !== ts || !ts.steerRequested) return
          sessionStore.logger.warn('ChatStore', `steer boundary timeout, aborting current turn | sessionId=${sessionId.slice(0, 8)}`)
          ts.steerRequested = false
          void abort(sessionId, { reason: 'steer' })
        }, STEER_BOUNDARY_TIMEOUT_MS))
        sessionStore.logger.info('ChatStore', `steer queued until tool boundary | sessionId=${sessionId.slice(0, 8)}`)
        return true
      }

      void abort(sessionId, { reason: 'steer' })
      return true
    }

    /** 宿主 flush 队列前消费：true = 这次收口是插话触发的 */
    function consumeSteerAbortFlush(sessionId: string): boolean {
      return steerAbortFlushes.delete(sessionId)
    }

    const {
      handleRemoteUserMessage,
      handleStreamEvent,
      handleAssistant,
      handleToolUse,
      handleToolResult,
      handleUser,
      handleResult,
      handleError,
      handleExit,
    } = handlers

    interface SendMessageOptions {
      /** 目标会话 ID（默认 currentSessionId）。显式指定时不自动创建新会话。 */
      sessionId?: string
      /** autonomous turn：使用更长超时，且超时按正常结算处理（goal 续跑使用）。 */
      isAutonomous?: boolean
      /** 不在消息列表中追加用户消息（内容仍会发送给引擎，用于 goal steering 注入）。 */
      hideUserMessage?: boolean
      /**
       * 随用户消息一起落库的 metadata（卡片提交：摘要 / payload / 折叠标记，票 04）。
       * 引擎收到的仍是完整正文，这里只影响前端那条气泡如何展示。
       */
      userMessageMetadata?: GenuiSubmissionUserMessageMetadata
      /**
       * 引擎派发结果回调：IPC 兑现即成功，reject 时带上错误。
       * 与 sendMessage 的 Promise 不同 —— 那条要等整轮回复收口，而卡片只该等「话送出去了」
       * 这一步就解除在飞状态并把摘要与只读标记落库。
       */
      onDispatched?: (error?: unknown) => void
      /**
       * #162 队列联动：本条消息属于某条持久化 delivery 时，把它的 id 与
       * 引擎转录里的 user 消息 uuid（clientMessageId）回传给宿主 —— 派发
       * 兑现时回填 turn_uuid，崩溃恢复的对账输入由此产生。
       */
      onQueuedDeliveryDispatched?: (deliveryId: string, turnUuid: string) => void
      /** #162 队列联动：delivery id（出队重放时由宿主传入）。 */
      deliveryId?: string
    }

    async function sendMessage(content: string, userMessageContent?: string, attachments?: MessageAttachments, options?: SendMessageOptions): Promise<void> {
      let targetSessionId = options?.sessionId ?? sessionStore.currentSessionId
      if (!targetSessionId) {
        sessionStore.createSession()
        targetSessionId = sessionStore.currentSessionId!
      }
      // ★ 清除用户中止标记：用户主动发新消息时恢复正常运行
      userAbortedSessions.delete(targetSessionId)
      steerAbortFlushes.delete(targetSessionId)
      autoRetry.removeRetryState(targetSessionId)
      const session = sink.get(targetSessionId)
      if (!session) {
        options?.onDispatched?.(new Error(`session ${targetSessionId} not found`))
        return
      }

      // 已有在飞回合：这条正文不会被派发。以前是先贴气泡再静默丢弃，屏幕上会留下
      // 一条永远等不到回复的孤儿消息。这里提前拦下，转交“立即发送”或回合后重发。
      const liveTurn = turnStates.get(targetSessionId)
      if (liveTurn && !liveTurn.settled) {
        sessionStore.logger.warn('ChatStore', `sendMessage: turn already in flight, rejecting | sessionId=${targetSessionId.slice(0, 8)}`)
        const inFlightError = new TurnInFlightError(targetSessionId)
        options?.onDispatched?.(inFlightError)
        throw inFlightError
      }

      // 限流冷却到期：先把主模型切回来（模型只在 spawn 时生效，内部会停进程）。
      // 放在在飞检查之后：别为了切模型杀掉一个正在跑的回合。
      await maybeRestorePrimaryModel(targetSessionId)

      loadingSessions.value.set(targetSessionId, true)
      if (session.processStatus !== 'active') {
        session.processStatus = 'active'
      }

      // ── 标记 sendMessage 进行中，防止 ensureTurn 在 addMessage → beginTurn 窗口期 ──
      // 创建 autonomous turn 消费事件或被提前结算。
      // beginTurn 执行后 turnStates 中已有 turn，ensureTurn 会直接返回它，标记可清除。
      pendingSendMessages.add(targetSessionId)

      sessionStore.logger.info('ChatStore', `sendMessage: user message | sessionId=${targetSessionId.slice(0, 8)} | contentLen=${content.length} | preview="${content.slice(0, 80)}"`)
      sessionStore.traceEvent({
        sessionId: targetSessionId,
        actor: 'user',
        type: 'user_message',
        status: 'completed',
        title: 'User submitted message',
        input: { content: userMessageContent ?? content },
        metadata: { contentLength: content.length },
      })

      const userMessage = options?.hideUserMessage
        ? { id: createUuid() }
        : sink.appendMessage(targetSessionId, {
            role: 'user',
            content: userMessageContent ?? content,
            attachments: attachments?.files,
            imageAttachments: attachments?.images,
            ...(options?.userMessageMetadata ? { metadata: options.userMessageMetadata } : {})
          })

      if (attachments?.images?.length) {
        for (const img of attachments.images) {
          if (img.id && img.data) {
            resolvedApi.image?.save?.(img.id, img.data).catch(() => {})
          }
        }
      }

      const claudeCode = resolvedApi.claudeCode
      if (!claudeCode) {
        sessionStore.logger.error('ChatStore', `sendMessage: claudeCode API not available | sessionId=${targetSessionId.slice(0, 8)}`)
        const classified = errorHandler.handleError(new Error('Claude Code CLI is not available. Please check your configuration.'), {
          sessionId: targetSessionId,
          phase: 'init',
        })
        // 这条消息永远到不了引擎：先告知调用方（卡片据此保持可编辑），再走 500ms 的错误气泡。
        options?.onDispatched?.(new Error(classified.message))
        setTimeout(() => {
          sink.appendMessage(targetSessionId, {
            role: 'assistant',
            content: classified.message,
            metadata: { error: classified }
          })
          loadingSessions.value.set(targetSessionId, false)
          pendingSendMessages.delete(targetSessionId)
        }, 500)
        return
      }

      // 引擎尚未完成本轮 system/init（冷启动 / 预热未完成）：这一轮先展示「启动引擎中」。
      // engineMcpFailures 里存在该会话 = 本应用运行期间已收到过 init（预热场景在发送前就绪）。
      if (!engineMcpFailures.value.has(targetSessionId)) {
        engineStartingSessions.value.add(targetSessionId)
      }

      try {
        await sessionStore.initClaudeCodeSession(targetSessionId)
      } catch (error) {
        pendingSendMessages.delete(targetSessionId)
        loadingSessions.value.set(targetSessionId, false)
        const s = sink.get(targetSessionId)
        if (s) s.processStatus = 'idle'
        // 会话起不来，这条正文永远进不了引擎：让提交侧立刻收到失败并恢复可编辑
        options?.onDispatched?.(error)
        throw error
      }

      sessionStore.logger.info('ChatStore', `sendMessage: calling IPC sendMessage | sessionId=${targetSessionId.slice(0, 8)}`)

      const inFlight = turnStates.get(targetSessionId)
      if (inFlight) {
        if (!inFlight.settled) {
          sessionStore.logger.warn('ChatStore', `sendMessage: a turn is already in flight for this session, skipping new turn setup | sessionId=${targetSessionId.slice(0, 8)}`)
          pendingSendMessages.delete(targetSessionId)
          // 撤回上面刚贴上的气泡：它到不了引擎，留着就是一条等不到回复的孤儿
          if (!options?.hideUserMessage) {
            const s = sink.get(targetSessionId)
            const idx = s?.messages.findIndex(m => m.id === userMessage.id) ?? -1
            if (s && idx >= 0) {
              s.messages.splice(idx, 1)
              sink.persist(targetSessionId)
            }
          }
          const inFlightError = new TurnInFlightError(targetSessionId)
          options?.onDispatched?.(inFlightError)
          throw inFlightError
        }
        // settled 的是停在退避里的僵尸（见 releaseParkedTurn）。用户消息此刻已经
        // 贴上屏幕，在这里 return 就等于把它吞掉 —— 收口后照常开新回合。
        sessionStore.logger.warn('ChatStore', `sendMessage: reclaiming a settled turn parked by a cancelled retry | sessionId=${targetSessionId.slice(0, 8)}`)
        releaseParkedTurn(targetSessionId, inFlight)
      }

      await new Promise<void>((resolve, reject) => {
        const ts = beginTurn(targetSessionId, { isAutonomous: options?.isAutonomous ?? false, resolve, reject })
        ts.prompt = content
        // beginTurn 已将 turn 写入 turnStates，ensureTurn 后续会直接返回它，
        // 安全清除 sendMessage 进行中标记。
        pendingSendMessages.delete(targetSessionId)

        const plainImages = attachments?.images?.map(img => ({
          id: img.id,
          name: img.name,
          type: img.type,
          mimeType: img.mimeType,
          previewUrl: img.previewUrl,
          data: img.data,
        }))
        // sendMessage 的第 4 参（提交元数据）已在线上协议里，但 channelMap 的 req 声明未包含，这里按实际签名收窄
        const sendMessageWithMeta = claudeCode.sendMessage as (
          sessionId: string,
          content: string,
          images?: unknown[],
          meta?: { clientMessageId: string; displayContent: string },
        ) => Promise<unknown>
        sendMessageWithMeta(targetSessionId, content, plainImages, {
          clientMessageId: userMessage.id,
          displayContent: userMessageContent ?? content,
        }).then(
          // 派发成功：话已经进引擎。提交中的卡片到此可以落只读状态，不必等整轮回复收口。
          () => {
            options?.onDispatched?.()
            // #162：delivery 的 turn_uuid 回填（引擎转录里这条 user 消息的 uuid）。
            if (options?.deliveryId && options?.onQueuedDeliveryDispatched) {
              options.onQueuedDeliveryDispatched(options.deliveryId, userMessage.id)
            }
          },
          (error: unknown) => {
            // 先通知调用方（卡片据此保持可编辑并给出可重试错误），再走常规错误气泡
            options?.onDispatched?.(error)
            sessionStore.logger.error('ChatStore', `[${targetSessionId.slice(0, 8)}] IPC sendMessage rejected`, { error: String(error) })
            const cur = turnStates.get(targetSessionId)
            if (cur === ts) handleError(targetSessionId, ts, error)
          },
        )
      }).catch((error) => {
        sessionStore.logger.error('ChatStore', `[${targetSessionId.slice(0, 8)}] sendMessage outer catch`, { error: String(error) })
        // 回合在派发之后被 abort/超时等路径结算掉，onDispatched 从未有机会开口：
        // 补一次失败，提交中的卡片才不会一直等在飞状态里。
        options?.onDispatched?.(error)
        loadingSessions.value.set(targetSessionId, false)
        streamingContents.value.set(targetSessionId, '')
        pendingSendMessages.delete(targetSessionId)
      })
    }

    // ────────────────────────────────────────────────────────────────────
    // Goal 续跑编排 — /goal 目标的跨 turn 自动继续。
    //
    // 引擎 headless 模式下 local-jsx /goal 命令被过滤，目标生命周期由应用侧
    // goal store 管理；每轮成功结算后（onTurnCompleted → handleGoalTurnResult）
    // 解析 <goal-complete>/<goal-blocked> 标记并决定：完成 / 阻塞 / 续跑。
    // ────────────────────────────────────────────────────────────────────
    const goalStore = useGoalStore()

    function appendGoalNotice(sessionId: string, content: string): void {
      sink.appendMessage(sessionId, {
        id: createUuid(),
        role: 'assistant',
        content,
        metadata: { kind: 'goal-notice' },
      })
    }

    /** 发送 goal steering 消息（autonomous turn，不显示原始 steering prompt） */
    async function sendGoalSteering(sessionId: string, prompt: string, displayLabel: string): Promise<void> {
      try {
        await sendMessage(prompt, displayLabel, undefined, {
          sessionId,
          isAutonomous: true,
        })
      } catch (error) {
        sessionStore.logger.error('ChatStore', `[${sessionId.slice(0, 8)}] goal steering send failed`, { error: String(error) })
      }
    }

    /** 发送续跑提示词（ChatPanel /goal resume|continue 也复用此入口） */
    async function sendGoalContinuation(sessionId: string): Promise<void> {
      const goal = goalStore.getGoal(sessionId)
      if (!goal || goal.status !== 'active') return
      await sendGoalSteering(
        sessionId,
        buildContinuationPrompt({
          objective: goal.objective,
          status: goal.status,
          turnsExecuted: goal.turnsExecuted,
        }),
        i18n.global.t('chatPanel.goalContinuationLabel', { current: goal.turnsExecuted + 1, max: MAX_GOAL_TURNS }),
      )
    }

    async function handleGoalTurnResult(sessionId: string, finalText: string): Promise<void> {
      const goal = goalStore.getGoal(sessionId)
      if (!goal || goal.status !== 'active') return

      const markers = parseGoalMarkers(finalText)

      if (markers.complete) {
        goalStore.completeGoal(sessionId)
        appendGoalNotice(sessionId, i18n.global.t('chatPanel.goalCompletedNotice'))
        return
      }

      if (markers.blockedReason) {
        const becameBlocked = goalStore.recordBlockedAttempt(sessionId, markers.blockedReason)
        if (becameBlocked) {
          appendGoalNotice(sessionId, i18n.global.t('chatPanel.goalBlockedNotice', { reason: markers.blockedReason }))
          return
        }
      } else {
        goalStore.resetBlockedAttempts(sessionId)
      }

      goalStore.incrementTurns(sessionId)
      const updated = goalStore.getGoal(sessionId)
      if (!updated || updated.status !== 'active') {
        if (updated?.status === 'max_turns') {
          appendGoalNotice(sessionId, i18n.global.t('chatPanel.goalMaxTurnsNotice', { max: MAX_GOAL_TURNS }))
        }
        return
      }

      await sendGoalContinuation(sessionId)
    }

    /**
     * 标记某会话当前轮次是用户主动中止的：随后到达的带错 result（引擎对中断
     * 轮次回 is_error=true）按中止处理，不当成引擎故障弹错误气泡。
     * 主聊天走 abort()（内部自带打标）；会话归主进程的（Super Agent Router）
     * 由各自主管模块在停止动作里显式打标，清理交给 clearUserAborted。
     */
    function markUserAborted(sessionId: string): void {
      userAbortedSessions.add(sessionId)
    }

    /** 清除用户中止标记：新一轮开始时调用，避免其后的真实引擎错误被静默吞掉。 */
    function clearUserAborted(sessionId: string): void {
      userAbortedSessions.delete(sessionId)
    }

    /**
     * 中止指定会话的当前 turn；缺省为目标为全局 currentSessionId。
     * reason='steer' 是“立即发送”在安全点触发的收尾：不动 goal 的暂停状态，
     * 只把这一轮让给排队里的补充消息。
     */
    async function abort(
      targetSessionId?: string,
      options: { reason?: 'user' | 'steer' } = {},
    ): Promise<void> {
      const sid = targetSessionId ?? sessionStore.currentSessionId
      const reason = options.reason ?? 'user'
      sessionStore.logger.info('ChatStore', `abort | sessionId=${sid?.slice(0, 8) || '(none)'} | reason=${reason}`)

      if (sid) {
        // ★ 在 await 之前先标记用户主动中止，防止 await 期间引擎错误事件
        // 到达后通过 handleError → shouldAutoRetry 触发自动重试。
        userAbortedSessions.add(sid)
        clearSteerTimer(sid)
        const current = turnStates.get(sid)
        if (current) current.steerRequested = false
        // 即使回合已在 await 期间被引擎收口，也要让宿主那侧的 flush 等一下：
        // 被中断回合迟到的 result 不能记到紧接着开的新回合头上
        if (reason === 'steer') steerAbortFlushes.add(sid)
      }

      const claudeCode = resolvedApi.claudeCode
      if (claudeCode && sid) {
        try {
          await claudeCode.abort(sid)
        } catch (error) {
          sessionStore.logger.error('ChatStore', `abort failed | sessionId=${sid.slice(0, 8)}`, { error: String(error) })
        }
      }
      if (sid) {
        pendingSendMessages.delete(sid)
        loadingSessions.value.set(sid, false)
        streamingContents.value.set(sid, '')

        autoRetry.cancelRetry(sid)
        autoRetry.removeRetryState(sid)

        const ts = turnStates.get(sid)
        if (ts) {
          // settled 却仍挂在 map 上 = auto-retry 停在退避里的 turn（handleError 只置
          // settled 不 endTurn）。用户按停止就是要它出局，这里必须照样收口 —— 否则
          // 之后每条消息都会被 sendMessage 的在飞检查静默吞掉。
          const wasLive = !ts.settled
          ts.settled = true
          ts.resolve?.()
          // 中止的回合不走 result 事件：未结束的 thinking 必须在此收口
          // （事件状态 + msg.reasoning.endTime），否则思考卡片永远转圈，
          // 且下面 persist 出去的存档也带着 running 状态。
          timelineAssembler.completeCurrentReasoningEvent(sid, ts)
          // 压缩中被打断时 status 结束帧可能不会来，标记必须在这里收口
          timelineAssembler.completeRunningCompaction(sid, ts, { aborted: true })
          endTurn(sid, ts)
          const s = sink.get(sid)
          if (s) {
            s.processStatus = 'idle'
            sink.persist(sid)
          }
          // ── Turn 结局订阅点 — aborted（用户主动中止）──
          // 只通知真正在飞的回合；停在退避里的僵尸从未被订阅方当成活动 turn。
          if (wasLive) {
            for (const listener of turnOutcomeListeners) {
              try { listener(sid, 'aborted') } catch { /* listener 错误不影响 abort 流程 */ }
            }
          }
        }

        // ★ 用户主动中止 → 暂停该会话的 goal，防止结算钩子继续自动续跑。
        // 插话不是放弃目标：它只换一句补充，暂停会让 /goal 的自动续跑断掉。
        if (reason === 'user') goalStore.pauseGoal(sid)
      }
    }

    /**
     * 释放观察镜像的渲染状态：引擎不动（那个会话仍归流水线），
     * 只清掉本地 turn、加载标记与等待中的授权/对话框，
     * 避免面板关掉后还留着幽灵状态。
     */
    function releaseObservedSession(sessionId: string): void {
      pendingSendMessages.delete(sessionId)
      userAbortedSessions.delete(sessionId)
      loadingSessions.value.set(sessionId, false)
      streamingContents.value.set(sessionId, '')
      engineStartingSessions.value.delete(sessionId)
      engineMcpFailures.value.delete(sessionId)
      autoRetry.cancelRetry(sessionId)
      autoRetry.removeRetryState(sessionId)
      permissionService.removeSession(sessionId)
      extensionDialogService.clear(sessionId)
      const ts = turnStates.get(sessionId)
      if (ts) {
        ts.settled = true
        ts.resolve?.()
        endTurn(sessionId, ts)
      }
    }

    async function retryLastMessage(): Promise<void> {
      const sid = sessionStore.currentSessionId
      if (!sid) return
      // ★ 清除用户中止标记：用户主动重试时恢复正常运行
      userAbortedSessions.delete(sid)
      errorHandler.clearInlineError(sid)
      const session = sink.get(sid)
      if (!session) return

      const claudeCode = resolvedApi.claudeCode
      const lastUserMsg = [...session.messages].reverse().find(m => m.role === 'user')
      if (lastUserMsg) {
        const lastAssistantMsg = [...session.messages].reverse().find(m => m.role === 'assistant' && m.metadata?.error)
        if (lastAssistantMsg) {
          const idx = session.messages.findIndex(m => m.id === lastAssistantMsg.id)
          if (idx >= 0) session.messages.splice(idx, 1)
        }

        try {
          if (claudeCode) {
            sessionStore.logger.info('ChatStore', `retryLastMessage: attempting to suspend and resume session | sessionId=${sid.slice(0, 8)}`)
            try {
              if (session.processStatus === 'active' || session.processStatus === 'idle') {
                claudeCode.suspendSession?.(sid)
                session.processStatus = 'suspended'
                sink.persist(sid)
                await new Promise(resolve => setTimeout(resolve, 100))
              }
              const status = await claudeCode.getSessionStatus(sid)
              if (!status?.isRunning || status?.status === 'exited') {
                await claudeCode.stop(sid)
                session.processStatus = 'none'
                sink.persist(sid)
              }
            } catch (e) {
              sessionStore.logger.warn('ChatStore', `retryLastMessage: suspend failed, falling back to stop | sessionId=${sid.slice(0, 8)}`, { error: String(e) })
              try {
                await claudeCode.stop(sid)
              } catch (e2) {
                // 停止失败也不要紧，继续尝试
              }
              session.processStatus = 'none'
              sink.persist(sid)
            }
          }

          const existingUserMsgIndex = session.messages.findIndex(m => m.role === 'user' && m.content === lastUserMsg.content)
          if (existingUserMsgIndex >= 0) {
            session.messages.splice(existingUserMsgIndex, 1)
            sink.persist(sid)
          }

          await sendMessage(lastUserMsg.content)
        } catch (error) {
          sessionStore.logger.error('ChatStore', `retryLastMessage: failed | sessionId=${sid.slice(0, 8)}`, { error: String(error) })
        }
      }
    }

    // ────────────────────────────────────────────────────────────────────
    // 权限裁决（从 chatControl.ts 迁移）
    // 写回走 sink.patchToolCall(sid, ...) 而非 sessionStore.updateToolCall(messageId, ...)：
    // 多 pane 并发场景下，原实现依赖 currentSessionId 会写错会话；迁移后优先使用传入的
    // sessionId，未传入时回退到 currentSessionId。
    // ────────────────────────────────────────────────────────────────────
    function getPendingPermissionForToolUse(toolUseId: string, sessionId?: string): PermissionRequest | undefined {
      const sid = sessionId ?? sessionStore.currentSessionId
      if (!sid) return undefined
      return pendingPermissions.value.get(sid)?.get(toolUseId)
    }

    function hasPendingPermissionForToolUse(toolUseId: string, sessionId?: string): boolean {
      return !!getPendingPermissionForToolUse(toolUseId, sessionId)
    }

    function findPendingPermissionByToolUse(toolUseId: string): PermissionRequest | undefined {
      return permissionService.findPendingPermissionByToolUse(toolUseId)
    }

    function consumePermissionFor(toolUseId: string, sessionId: string): PermissionRequest | undefined {
      return permissionService.consumePermissionFor(toolUseId, sessionId)
    }

    // ── pi 扩展对话框（extension_ui_request，见 #54） ──

    function getExtensionDialogs(sessionId?: string): ExtensionDialog[] {
      const sid = sessionId ?? sessionStore.currentSessionId
      return sid ? extensionDialogService.list(sid) : []
    }

    /** 仍有未决扩展对话框的会话（侧栏「等待你处理」标记读这个，不逐会话现查） */
    function getExtensionAwaitingSessionIds(): string[] {
      return extensionDialogService.pendingSessionIds()
    }

    /**
     * 记下这张卡问出来时时间线走到了哪一步。
     *
     * 扩展对话框不带 toolCallId，也不属于任何一条 message，渲染层没有别的办法判断它该
     * 插在哪个条目之后。这里取当前轮 assistant 消息的最后一个 timeline 事件当游标 ——
     * 那通常正是触发这次提问的工具行。
     *
     * 两种拿不到事件游标的情况都不能退到「消息末尾」或「全局末尾」：
     * - turn 已结算（turnStates 已删）时退到最后一条 assistant 消息，而不是返回空锚；
     * - 该消息还没有任何事件（`/plan` 菜单在首个 token 之前弹出）时记 anchorAtStart，
     *   之后流式产生的输出才会排在卡片下面，而不是把卡片顶到最底 (#54)。
     */
    function captureDialogAnchor(
      sessionId: string,
    ): { anchorMessageId?: string; anchorEventId?: string; anchorAtStart?: boolean } {
      const messages = sink.get(sessionId)?.messages ?? []
      const activeMessageId = turnStates.get(sessionId)?.assistantMessageId
      const message = activeMessageId
        ? messages.find(m => m.id === activeMessageId)
        : [...messages].reverse().find(m => m.role === 'assistant')
      if (!message) return {}
      const lastEvent = message.timelineEvents?.[message.timelineEvents.length - 1]
      return lastEvent
        ? { anchorMessageId: message.id, anchorEventId: lastEvent.id }
        : { anchorMessageId: message.id, anchorAtStart: true }
    }

    /**
     * 答一条扩展对话框。`outcomeText` 是用户在那个按钮上看到的原文，直接留在卡片上当回执，
     * 不再按 method 二次翻译 —— pi 把确认框也拼成 `select([确认项, 取消项])`，
     * 界面对四种方法的记法是同一套。
     *
     * 先落回执再发 IPC，失败时撤回 pending：引擎按 pi 的 UUID 认账，第二次提交它会报
     * "no pending dialog"，所以重复作答只能靠界面先收起卡片来挡；而没送达的那次
     * 不能留在界面上冒充已经答上 (#54)。
     */
    async function answerExtensionDialog(
      sessionId: string,
      dialogId: string,
      answer: ExtensionDialogAnswer,
      outcomeText: string,
    ): Promise<void> {
      const sid = sessionId || sessionStore.currentSessionId
      if (!sid) return
      const claudeCode = resolvedApi.claudeCode
      if (!claudeCode?.respondExtensionDialog) {
        sessionStore.logger.error('ChatStore', 'answerExtensionDialog: claudeCode.respondExtensionDialog not available')
        return
      }

      extensionDialogService.resolve(sid, dialogId, outcomeText)
      try {
        // answer 里的 value 可能取自 reactive 的选项数组：过一遍 JSON 往返剥掉 Proxy，
        // 否则 Electron 的序列化器直接抛 "An object could not be cloned"。
        const safeAnswer = JSON.parse(JSON.stringify(answer)) as ExtensionDialogAnswer
        await claudeCode.respondExtensionDialog(sid, dialogId, safeAnswer)
        sessionStore.logger.info('ChatStore', `extension dialog answered | sessionId=${sid.slice(0, 8)} | dialogId=${dialogId.slice(0, 8)} | kind=${safeAnswer.kind}`)
      } catch (error) {
        extensionDialogService.revertToPending(sid, dialogId)
        sessionStore.logger.error('ChatStore', 'answerExtensionDialog failed', { error: String(error) })
        throw error
      }
    }

    /**
     * @param updatedPermissions 要交回引擎落地的权限规则（"始终允许"）。缺省 = 只放行这一次。
     *        取值应是请求里的 `permissionSuggestions` 原样回传，不要宿主侧自己构造。
     *        注意 `decisionClassification` 只进遥测，不会让授权变持久。
     */
    async function allowPermission(
      messageId: string,
      toolUseId: string,
      updatedInput: Record<string, unknown>,
      decisionClassification?: 'user_temporary' | 'user_permanent',
      updatedPermissions?: PermissionUpdate[],
      sessionId?: string,
    ): Promise<void> {
      const sid = sessionId ?? sessionStore.currentSessionId
      if (!sid) return
      const claudeCode = resolvedApi.claudeCode
      if (!claudeCode?.allowPermission) {
        sessionStore.logger.error('ChatStore', 'allowPermission: claudeCode.allowPermission not available')
        return
      }
      const req = consumePermissionFor(toolUseId, sid)
      if (!req) {
        sessionStore.logger.warn('ChatStore', `allowPermission: no pending request | sessionId=${sid.slice(0, 8)} | toolUseId=${toolUseId.slice(0, 8)}`)
        return
      }
      sessionStore.logger.info('ChatStore', `allowPermission | sessionId=${sid.slice(0, 8)} | tool=${req.toolName} | requestId=${req.requestId.slice(0, 8)} | class=${decisionClassification || '(none)'} | perms=${updatedPermissions?.length ?? 0}`)
      try {
        // 两个参数都要过一遍 JSON 往返：Pinia 的 store 是 reactive 的，动作返回值会被 Vue
        // 的 getter 深度包成 Proxy，而 Electron 的 IPC 序列化器遇到 Proxy 直接抛
        // "An object could not be cloned"。updatedInput 一直这么做，updatedPermissions 同理。
        const safeInput = JSON.parse(JSON.stringify(updatedInput)) as Record<string, unknown>
        const safePermissions = updatedPermissions
          ? (JSON.parse(JSON.stringify(updatedPermissions)) as PermissionUpdate[])
          : undefined
        await claudeCode.allowPermission(sid, req.requestId, safeInput, decisionClassification, safePermissions)
        sink.patchToolCall(sid, messageId, toolUseId, 'completed')
      } catch (error) {
        // consume 已经把条目摘掉，不塞回去的话重试只会得到 "no pending request"，
        // 引擎则永远等不到这次 control_response，整个会话卡在正在写入上。
        permissionService.addPermissionRequest(sid, req)
        sessionStore.logger.error('ChatStore', 'allowPermission failed', { error: String(error) })
        throw error
      }
    }

    async function denyPermission(
      messageId: string,
      toolUseId: string,
      message: string = 'User denied',
      options: { interrupt?: boolean } = {},
      sessionId?: string,
    ): Promise<void> {
      const sid = sessionId ?? sessionStore.currentSessionId
      if (!sid) return
      const claudeCode = resolvedApi.claudeCode
      if (!claudeCode?.denyPermission) {
        sessionStore.logger.error('ChatStore', 'denyPermission: claudeCode.denyPermission not available')
        return
      }
      const req = consumePermissionFor(toolUseId, sid)
      if (!req) {
        sessionStore.logger.warn('ChatStore', `denyPermission: no pending request | sessionId=${sid.slice(0, 8)} | toolUseId=${toolUseId.slice(0, 8)}`)
        return
      }
      sessionStore.logger.info('ChatStore', `denyPermission | sessionId=${sid.slice(0, 8)} | tool=${req.toolName} | requestId=${req.requestId.slice(0, 8)} | interrupt=${!!options.interrupt}`)
      try {
        await claudeCode.denyPermission(sid, req.requestId, message, options)
        sink.patchToolCall(sid, messageId, toolUseId, 'completed')
      } catch (error) {
        sessionStore.logger.error('ChatStore', 'denyPermission failed', { error: String(error) })
        throw error
      }
    }

    // ────────────────────────────────────────────────────────────────────
    // 工具答复（从 chatStream.ts 迁移）
    // 写回走 sink.patchToolCall(sid, ...) 而非 sessionStore.updateToolCall(messageId, ...)：
    // 多 pane 并发场景下，原实现依赖 currentSessionId 会写错会话；迁移后用 handler 闭包内的 sid。
    // ────────────────────────────────────────────────────────────────────
    async function submitToolAnswer(sessionId: string, messageId: string, toolCallId: string, answers: Record<string, string>): Promise<void> {
      const sid = sessionId
      if (!sid) return

      sessionStore.logger.info('ChatStore', `submitToolAnswer: submitting answers | sessionId=${sid.slice(0, 8)} | messageId=${messageId.slice(0, 8)} | toolId=${toolCallId.slice(0, 8)}`)

      const claudeCode = resolvedApi.claudeCode
      if (!claudeCode) {
        sessionStore.logger.error('ChatStore', 'submitToolAnswer: claudeCode API not available')
        return
      }

      try {
        await claudeCode.submitToolAnswer(sid, toolCallId, answers)
        sink.patchToolCall(sid, messageId, toolCallId, 'completed')
        sessionStore.logger.info('ChatStore', `submitToolAnswer: answers submitted successfully`)
      } catch (error) {
        sessionStore.logger.error('ChatStore', 'submitToolAnswer: failed', { error: String(error) })
        throw error
      }
    }

    /**
     * 工具卡「提交 / 跳过」的统一应答入口。
     *
     * 引擎对这类工具先发 `can_use_tool` 询问，只有针对该 requestId 的 control_response
     * （allowPermission / denyPermission）能解除阻塞；submitToolAnswer / skipToolAnswer
     * 是另一条通道（把 tool_result 写回 stdin），在没有待答询问时才成立。两者混用会
     * 表现为「提交成功、卡片不消失、助手不回复」。
     *
     * 寻址必须用面板自己的 sessionId：DM 会话是 activate:false 创建的，从来不是
     * currentSessionId；回退会让 pending 查不到，整条应答错走 tool_result 通道。
     * 会话内查不到时再按 toolUseId 跨会话找回（引擎生成的 id 全局唯一），并按该请求
     * 实际所属的会话作答。
     */
    async function answerToolPrompt(
      sessionId: string | null | undefined,
      messageId: string,
      toolUseId: string,
      decision: ToolPromptDecision,
    ): Promise<void> {
      const sid = sessionId || sessionStore.currentSessionId
      if (!sid) return

      const pending = getPendingPermissionForToolUse(toolUseId, sid)
        ?? findPendingPermissionByToolUse(toolUseId)
      if (pending) {
        if (decision.kind === 'submit') {
          await allowPermission(messageId, toolUseId, decision.updatedInput, undefined, undefined, pending.sessionId)
        } else {
          await denyPermission(
            messageId,
            toolUseId,
            decision.message ?? i18n.global.t('chatPanel.userSkippedQuestions'),
            {},
            pending.sessionId,
          )
        }
        return
      }

      // 引擎已自动批准这次工具调用（没有待答的 can_use_tool）：走工具自答通道。
      if (decision.kind === 'submit') {
        const answers = (decision.updatedInput?.answers as Record<string, string> | undefined) ?? {}
        await submitToolAnswer(sid, messageId, toolUseId, answers)
      } else {
        await skipToolAnswer(sid, messageId, toolUseId)
      }
    }

    async function skipToolAnswer(sessionId: string, messageId: string, toolCallId: string): Promise<void> {
      const sid = sessionId
      if (!sid) return

      sessionStore.logger.info('ChatStore', `skipToolAnswer: skipping tool | sessionId=${sid.slice(0, 8)} | messageId=${messageId.slice(0, 8)} | toolId=${toolCallId.slice(0, 8)}`)

      const claudeCode = resolvedApi.claudeCode
      if (!claudeCode) {
        sessionStore.logger.error('ChatStore', 'skipToolAnswer: claudeCode API not available')
        return
      }

      try {
        await claudeCode.skipToolAnswer(sid, toolCallId)
        sink.patchToolCall(sid, messageId, toolCallId, 'completed')
        sessionStore.logger.info('ChatStore', `skipToolAnswer: tool skipped successfully`)
      } catch (error) {
        sessionStore.logger.error('ChatStore', 'skipToolAnswer: failed', { error: String(error) })
        throw error
      }
    }

    function getIsLoading(sessionId: string | null | undefined): boolean {
      if (!sessionId) return false
      return loadingSessions.value.get(sessionId) ?? false
    }

    function getStreamingContent(sessionId: string | null | undefined): string {
      if (!sessionId) return ''
      return streamingContents.value.get(sessionId) ?? ''
    }

    /**
     * 追加一条会话消息并走 sink（#160）：DM 会话的 append seam 会同步落 SQLite，
     * 所以队友投递的交接消息不能直接 sessionStore.addMessage 绕过它。
     */
    function appendSessionMessage(
      sessionId: string,
      message: Omit<Message, 'id' | 'timestamp'> & { id?: string },
    ): Message | null {
      if (!sink.get(sessionId)) return null
      return sink.appendMessage(sessionId, message)
    }

    /** 原位改写一条会话消息并落库（投递的 answered 标记）。 */
    function patchSessionMessage(sessionId: string, messageId: string, patch: Partial<Message>): void {
      if (!sink.get(sessionId)) return
      sink.patchMessage(sessionId, messageId, patch)
      sink.persist(sessionId)
    }

    // ────────────────────────────────────────────────────────────────────
    // Engine 内部重试状态管理（engine 的 withRetry 机制，非前端 autoRetry）
    // ────────────────────────────────────────────────────────────────────
    // 当 engine 在 API 调用期间遇到 429/529 等可重试错误时，会通过
    // SystemAPIErrorMessage (type='system', subtype='api_error') 通知前端。
    // 这些信息被写入助手消息的 metadata.retryState，让 UI 展示重试提示。
    // 当 engine 重试成功（发出 assistant 消息）或前端 autoRetry 接管时清除。

    function setEngineRetryState(
      sessionId: string,
      attempt: number,
      maxRetries: number,
      retryInMs: number,
      errorText: string,
    ): void {
      const session = sink.get(sessionId)
      if (!session) return
      const ts = turnStates.get(sessionId)
      const assistantMessageId = ts?.assistantMessageId
      const msg = assistantMessageId
        ? session.messages.find(m => m.id === assistantMessageId)
        : undefined
      if (!msg) return
      const isRateLimit = /429|rate.?limit/i.test(errorText)
      // 无 HTTP 状态的连接类失败（超时 / 上游无响应）在引擎里叫 unknown；
      // api_retry 契约明确 error_status=null 即「没有响应」。这类错误不能
      // 归成服务器错误，否则 UI 只会显示一句错误的「服务器暂时不可用」。
      const isUpstreamTimeout = !isRateLimit && (/timed?\s*out|timeout|超时/i.test(errorText) || errorText === 'unknown' || errorText === '')
      const errorCategory = isRateLimit
        ? ErrorCategory.RATE_LIMIT
        : isUpstreamTimeout
          ? ErrorCategory.TIMEOUT
          : ErrorCategory.SERVER_ERROR
      // 'unknown' 是引擎的分类占位符，不是可读摘要；别把它渲染给用户。
      const displayError = errorText === 'unknown' ? '' : errorText
      if (/^\s*API Error:/i.test(msg.content)) {
        msg.content = ''
      }
      msg.metadata = {
        ...(msg.metadata || {}),
        retryState: {
          attempt,
          maxRetries,
          errorCategory,
          errorTitle: isRateLimit ? '请求过于频繁' : isUpstreamTimeout ? '上游超时' : '服务器暂时不可用',
          errorMessage: displayError,
          errorCode: displayError.match(/\b([45]\d{2})\b/)?.[1],
          delayMs: retryInMs,
          startedAt: Date.now(),
          aborted: false,
          ...(assistantMessageId ? { assistantMessageId } : {}),
        },
      }
    }

    function clearEngineRetryState(sessionId: string): void {
      const session = sink.get(sessionId)
      if (!session) return
      const ts = turnStates.get(sessionId)
      const assistantMessageId = ts?.assistantMessageId
      const msg = assistantMessageId
        ? session.messages.find(m => m.id === assistantMessageId)
        : undefined
      if (!msg?.metadata?.retryState) return
      const { retryState, ...rest } = msg.metadata
      msg.metadata = rest
    }

    // ────────────────────────────────────────────────────────────────────
    // 持久订阅（store 初始化时注册一次，按 sessionId 多路复用，永不退订）
    // ────────────────────────────────────────────────────────────────────
    const claudeCodeApi = resolvedApi.claudeCode
    if (claudeCodeApi) {
      // EngineEvent.data 由主进程按 unknown 原样透传；每个 channel 的 payload 形态是稳定的
      // （类型定义见 eventHandlers/types.ts），下面按 channel 语义收窄后分发。
      claudeCodeApi.onStreamEvent((event) => {
        // ★ 不在此处清除重试状态：stream_event 可能是 CLI 初始化 / 系统消息等
        // 非 LLM 事件，过早清除会导致重试计数永远不递增（无限重试 bug）。
        // 引擎在动 → 撤销空转 result 的"无后续"兜底计时器（长工具期间不能按时间判死）。
        handlers.noteTurnActivity(event.sessionId)
        const ts = ensureTurn(event.sessionId)
        if (ts.settled) return
        handleStreamEvent(event.sessionId, ts, event.data as EngineStreamEventPayload)
      })
      claudeCodeApi.onAssistant((event) => {
        const data = event.data as EngineAssistantPayload
        // 助手消息开始流动 = 引擎早已就绪，「启动引擎中」阶段到此为止
        engineStartingSessions.value.delete(event.sessionId)
        // 子智能体的产出同样证明引擎没沉默：先撤销兜底计时器再分流。
        handlers.noteTurnActivity(event.sessionId)
        if (isTeammateRawMessage(data)) {
          sessionStore.recordTeammateMessage(data, event.sessionId)
          return
        }
        // ★ 拦截子智能体（Agent tool）的 sidechain 消息，路由到子智能体转录。
        // 不创建 teamContext，不干扰主时间线，供 AgentToolCard 读取。
        if (isSidechainMessage(data)) {
          sessionStore.recordSubagentMessage(data, event.sessionId)
          return
        }

        // Engine 重试成功后发出真实 assistant 消息 — 清除 engine 重试状态。
        // 合成的 API 错误 assistant 只用于记录失败，不能清除 api_retry 状态。
        if (!isSyntheticApiErrorAssistant(data)) {
          clearEngineRetryState(event.sessionId)
        }

        const ts = ensureTurn(event.sessionId)
        if (ts.settled) return
        handleAssistant(event.sessionId, ts, data)
      })
      claudeCodeApi.onToolUse((event) => {
        const data = event.data as EngineToolUsePayload
        // 工具开始执行 = 引擎在本轮有真实动作；长工具期间不会有 result。
        handlers.noteTurnActivity(event.sessionId)
        if (isTeammateRawMessage(data)) {
          sessionStore.recordTeammateMessage(data, event.sessionId)
          return
        }
        if (isSidechainMessage(data)) {
          sessionStore.recordSubagentMessage(data, event.sessionId)
          return
        }
        // ★ 不在此处清除重试状态：tool_use 只是 assistant 消息的一部分，
        // 并不代表整个请求成功完成。重试状态只在 handleResult 成功时清除。
        const ts = ensureTurn(event.sessionId)
        if (ts.settled) return
        handleToolUse(event.sessionId, ts, data)
      })
      claudeCodeApi.onToolResult((event) => {
        const data = event.data as EngineToolResultPayload
        // 工具回包 = 回合仍在推进，不能按沉默判死。
        handlers.noteTurnActivity(event.sessionId)
        if (isTeammateRawMessage(data)) {
          sessionStore.recordTeammateMessage(data, event.sessionId)
          return
        }
        if (isSidechainMessage(data)) {
          sessionStore.recordSubagentMessage(data, event.sessionId)
          return
        }
        const ts = turnStates.get(event.sessionId)
        if (!ts || ts.settled) return
        handleToolResult(event.sessionId, ts, data)
      })
      if (typeof claudeCodeApi.onToolProgress === 'function') {
        claudeCodeApi.onToolProgress((event) => {
          // 长工具每 30s 的心跳：只用来证明回合还在推进，不产生任何 UI 内容。
          handlers.noteTurnActivity(event.sessionId)
        })
      }
      claudeCodeApi.onUser((event) => {
        // user 帧要么是 h5 远端推送（__h5RemoteUserMessage）要么是引擎 user 消息，
        // 两者字段不相交，取交集承载两种读法。
        const data = event.data as RemoteUserMessagePayload & EngineUserMessagePayload
        if (data?.__h5RemoteUserMessage) {
          handleRemoteUserMessage(event.sessionId, data)
          return
        }
        if (isTeammateRawMessage(data)) {
          sessionStore.recordTeammateMessage(data, event.sessionId)
          return
        }
        if (isSidechainMessage(data)) {
          sessionStore.recordSubagentMessage(data, event.sessionId)
          return
        }
        // /compact 回显（<local-command-stdout>Compacted … Context: ~x → ~y tokens）
        // 带着压缩后的 token 数：渲染层据此校正上下文用量，不能当普通 user 帧丢掉。
        // 上面两道守卫是类型谓词，会把 data 收窄成 never，这里按 user 帧口径重读。
        const userContent = (data as EngineUserMessagePayload | null)?.message?.content
        if (typeof userContent === 'string') {
          handlers.compaction.handleUserOutput(event.sessionId, userContent)
        }
        const ts = turnStates.get(event.sessionId)
        if (!ts || ts.settled) return
        handleUser(event.sessionId, ts, data)
      })
      claudeCodeApi.onSystem?.((event) => {
        const data = event.data as EngineSystemPayload
        // 压缩状态帧与权限模式广播共用 system/status：交由压缩域判断是否存在运行中的标记。
        if (
          data?.subtype === 'status' ||
          data?.subtype === 'compact_boundary' ||
          data?.subtype === 'compaction_start' ||
          data?.subtype === 'compaction_end'
        ) {
          handlers.compaction.handleSystem(event.sessionId, data)
          return
        }
        if (data?.subtype === 'init') {
          // system/init = 引擎就绪的真信号（spawn 成功 ≠ MCP 握手完成）。
          // ① 解析 mcp_servers 的连接结果，失败的名单交给 UI 展示；
          // ② 撤销「启动引擎中」阶段标记；
          // ③ starting → idle：侧边栏状态从转圈变为就绪（轮次进行中是 active，不动）。
          const sid = event.sessionId
          engineStartingSessions.value.delete(sid)
          const servers: Array<{ name?: string; status?: string }> = Array.isArray(data.mcp_servers)
            ? data.mcp_servers
            : []
          const failedMcp = servers
            .filter(s => s?.name && s.status && s.status !== 'connected')
            .map(s => String(s.name))
          engineMcpFailures.value.set(sid, failedMcp)
          const s = sink.get(sid)
          if (s && s.processStatus === 'starting') {
            s.processStatus = 'idle'
            sink.persist(sid)
          }
          sessionStore.logger.info('ChatStore', `[${sid.slice(0, 8)}] engine init | mcpFailed=${failedMcp.length ? failedMcp.join(',') : '(none)'}`)
          return
        }
        if (data?.subtype === 'auto_retry_end') {
          if (data.success === true) {
            sessionStore.logger.info('ChatStore', `[${event.sessionId.slice(0, 8)}] engine auto-retry succeeded, clearing retry state`)
            autoRetry.clearOnSuccess(event.sessionId)
            // 清除助手消息上的 engine 重试状态
            clearEngineRetryState(event.sessionId)
          }
          return
        }
        if (data?.subtype === 'api_error' || data?.subtype === 'api_retry') {
          // Claude engine exposes this as api_retry; older adapters used
          // api_error. Normalize both payload shapes for the same UI state.
          const d = data
          const attempt = typeof d.retryAttempt === 'number' ? d.retryAttempt : d.attempt
          const maxRetries = typeof d.maxRetries === 'number' ? d.maxRetries : d.max_retries
          const retryInMs = typeof d.retryInMs === 'number' ? d.retryInMs : d.retry_delay_ms
          // 从 error 对象中提取友好信息
          const errorObj = d.error
          const errorMsg = typeof errorObj === 'string'
            ? errorObj
            : errorObj?.message || String(errorObj || 'API error')
          const status = errorObj?.status ?? d.error_status
          const errorText = status ? `${status} ${errorMsg}` : errorMsg
          const normalizedAttempt = typeof attempt === 'number' ? attempt : 0
          const normalizedMaxRetries = typeof maxRetries === 'number' ? maxRetries : 0
          const normalizedRetryInMs = typeof retryInMs === 'number' ? retryInMs : 0
          sessionStore.logger.info('ChatStore', `[${event.sessionId.slice(0, 8)}] engine retry | attempt=${normalizedAttempt}/${normalizedMaxRetries} | retryInMs=${normalizedRetryInMs} | error=${errorText.slice(0, 120)}`)
          setEngineRetryState(event.sessionId, normalizedAttempt, normalizedMaxRetries, normalizedRetryInMs, errorText)
          return
        }
        if (data?.subtype === 'task_started' || data?.subtype === 'task_progress') {
          if (typeof data.task_id === 'string' && data.task_id) {
            sessionStore.markSubagentRunningByTaskId(data.task_id, event.sessionId)
          }
          return
        }
        if (data?.subtype === 'task_notification') {
          // status 字段与压缩状态帧共用（string | null）；任务通知只认字符串
          sessionStore.handleTaskNotification(
            { ...data, status: typeof data.status === 'string' ? data.status : undefined },
            event.sessionId,
          )
        }
      })
      claudeCodeApi.onResult((event) => {
        const data = event.data as EngineResultPayload
        // 轮次收口：无论引擎是否发过 system/init，启动阶段状态都不该再挂着
        engineStartingSessions.value.delete(event.sessionId)
        // ★ 拦截 sidechain / teammate 的 result 事件，防止子智能体 turn 结束
        // 被当作主会话 result 处理（提前结算主会话 turn）。
        if (isTeammateRawMessage(data)) {
          sessionStore.recordTeammateMessage(data, event.sessionId)
          return
        }
        if (isSidechainMessage(data)) {
          sessionStore.recordSubagentMessage(data, event.sessionId)
          return
        }

        const ts = turnStates.get(event.sessionId)
        if (!ts) return
        handleResult(event.sessionId, ts, data ?? {})
      })
      claudeCodeApi.onExit((event) => {
        // 进程没了：启动阶段结束，MCP 握手结果作废（下次 spawn 的 init 会重新上报）
        engineStartingSessions.value.delete(event.sessionId)
        engineMcpFailures.value.delete(event.sessionId)
        // 进程没了，它欠的对话框就再也答不了。主进程本来会逐条发 closed 通知，这里再兜一次：
        // 走的是 killSession 那条先摘事件处理器再拆进程的路时，通知是发不出来的 (#54)。
        extensionDialogService.closeAllForSession(event.sessionId, 'process_exit')
        const ts = turnStates.get(event.sessionId)
        if (!ts) return
        handleExit(event.sessionId, ts, event.data)
      })
      if (typeof claudeCodeApi.onError === 'function') {
        claudeCodeApi.onError((event) => {
          // 出错的轮次不会再有 init 来收尾，启动阶段状态到此为止
          engineStartingSessions.value.delete(event.sessionId)
          const ts = turnStates.get(event.sessionId)
          if (!ts) return
          // 错误帧是引擎阻断对象（isEngineBlockedPayload 判定）或普通错误对象 / 字符串；
          // 按对象形态收窄，字符串经 ?.message 兜底到下方 typeof 分支。
          const data = event.data as { message?: string }
          if (isEngineBlockedPayload(data)) {
            // 主进程只给 reason + 结构化上下文，用户可见文案在这里按 i18n 渲染。
            const error = Object.assign(new Error(data.detail), { engineBlocked: data })
            handleError(event.sessionId, ts, error)
            return
          }
          const msg = typeof data?.message === 'string'
            ? data.message
            : typeof data === 'string'
              ? data
              : 'Engine error'
          handleError(event.sessionId, ts, new Error(msg))
        })
      }

      // ── 权限请求订阅（control_request: can_use_tool） ──
      if (typeof claudeCodeApi.onPermissionRequest === 'function') {
        claudeCodeApi.onPermissionRequest((evt) => {
          const sid = evt.sessionId
          // data 按本 channel 的 payload 形态收窄；缺帧时经下方 ?. 兜底丢弃
          const req = evt.data as PermissionRequest
          if (!req?.toolUseId) {
            sessionStore.logger.warn('ChatStore', `permission_request without toolUseId | sessionId=${sid.slice(0, 8)} | requestId=${req?.requestId}`)
            return
          }
          sessionStore.logger.info('ChatStore', `permission_request | sessionId=${sid.slice(0, 8)} | tool=${req.toolName} | toolUseId=${req.toolUseId.slice(0, 8)} | requestId=${req.requestId.slice(0, 8)}`)
          const request = { ...req, sessionId: sid }
          permissionService.addPermissionRequest(sid, request)
          // 会话此刻停住等用户处理，立刻通知（不等本轮 result）
          const notifyResult = notifyWaitingForUser(sid, request, {
            // 旧存档 appearance 无此键 → 视为默认开启（与 UI 默认值一致），仅显式 false 才关闭。
            // 观察会话是只读镜像，用户无法代为授权，通知只会变成噪音。
            enabled: () => settingsStore.appearance?.desktopNotifyOnWaiting !== false && !sink.get(sid)?.observedSession,
            sessionTitle: () => sessionTitle(sid),
          })
          sessionStore.logger.info('ChatStore', `waiting notification | sessionId=${sid.slice(0, 8)} | tool=${req.toolName} | result=${notifyResult}`)
        })
      }
      if (typeof claudeCodeApi.onPermissionRequestCancelled === 'function') {
        claudeCodeApi.onPermissionRequestCancelled((evt) => {
          const sid = evt.sessionId
          const cancelledData = evt.data as { requestId: string; reason?: string }
          const cancelledRequestId = cancelledData?.requestId
          if (!cancelledRequestId) return
          sessionStore.logger.info('ChatStore', `permission_request_cancelled | sessionId=${sid.slice(0, 8)} | requestId=${cancelledRequestId.slice(0, 8)} | reason=${cancelledData?.reason || '(none)'}`)
          permissionService.removePermissionByRequestId(sid, cancelledRequestId)
        })
      }

      // ── pi 扩展对话框订阅（extension_ui_request → 宿主应答，见 #54） ──
      if (typeof claudeCodeApi.onExtensionDialogRequest === 'function') {
        claudeCodeApi.onExtensionDialogRequest((evt) => {
          const sid = evt.sessionId
          // data 按本 channel 的 payload 形态收窄；缺帧时经下方 ?. 兜底丢弃
          const request = evt.data as ExtensionDialogRequest
          // 回帧按 dialogId 匹配，没有它就没人能答这张卡：丢掉并留一行日志，
          // 别用编出来的 id 挂上去——那会造出一张点了必然失败的卡。
          if (!sid || typeof request?.dialogId !== 'string' || !request.dialogId) {
            sessionStore.logger.warn('ChatStore', `extension_dialog_request without dialogId | sessionId=${String(sid).slice(0, 8)}`)
            return
          }
          sessionStore.logger.info('ChatStore', `extension_dialog_request | sessionId=${sid.slice(0, 8)} | dialogId=${request.dialogId.slice(0, 8)} | method=${request.method} | options=${request.options?.length ?? 0}`)
          extensionDialogService.open(sid, { ...request, ...captureDialogAnchor(sid) })
          const notifyResult = notifyExtensionDialogWaiting(sid, request, {
            // 与工具授权共用同一个开关；旧存档没这个键时按默认开启算。
            // 观察会话同样压掉：只读面板答不了 pi 的对话框。
            enabled: () => settingsStore.appearance?.desktopNotifyOnWaiting !== false && !sink.get(sid)?.observedSession,
            sessionTitle: () => sessionTitle(sid),
          })
          sessionStore.logger.info('ChatStore', `waiting notification | sessionId=${sid.slice(0, 8)} | dialog=${request.dialogId.slice(0, 8)} | result=${notifyResult}`)
        })
      }
      if (typeof claudeCodeApi.onExtensionDialogClosed === 'function') {
        claudeCodeApi.onExtensionDialogClosed((evt) => {
          const sid = evt.sessionId
          const closedData = evt.data as ExtensionDialogClosedEvent
          const dialogId = closedData?.dialogId
          if (!sid || !dialogId) return
          sessionStore.logger.info('ChatStore', `extension_dialog_closed | sessionId=${sid.slice(0, 8)} | dialogId=${dialogId.slice(0, 8)} | reason=${closedData?.reason || '(none)'}`)
          extensionDialogService.close(sid, dialogId, closedData.reason)
        })
      }
    }

    return {
      streamingContents,
      loadingSessions,
      isLoading,
      streamingContent,
      pendingPermissions,
      sendMessage,
      abort,
      markUserAborted,
      clearUserAborted,
      releaseObservedSession,
      retryLastMessage,
      sendGoalSteering,
      sendGoalContinuation,
      submitToolAnswer,
      skipToolAnswer,
      answerToolPrompt,
      allowPermission,
      denyPermission,
      getPendingPermissionForToolUse,
      hasPendingPermissionForToolUse,
      findPendingPermissionByToolUse,
      consumePermissionFor,
      getExtensionDialogs,
      getExtensionAwaitingSessionIds,
      answerExtensionDialog,
      getIsLoading,
      getStreamingContent,
      appendSessionMessage,
      patchSessionMessage,
      // ── 引擎启动阶段反馈 ──
      isEngineStarting,
      getMcpFailures,
      pendingMessages,
      addPendingMessage,
      removePendingMessage,
      recallPendingMessage,
      getPendingMessages,
      clearPendingMessages,
      // 立即发送：安全点中止当前回合，队列在收口后接棒
      steerPendingMessage,
      consumeSteerAbortFlush,
      // auto-retry 状态机（任务 9 迁移）
      retryStates: autoRetry.retryStates,
      cancelRetry,
      // turn 结局订阅点（编排引擎等外部模块使用）
      onTurnOutcome,
      // DM 消息收尾兜底落库（PA-09 #138）：turn 管线内的 persist seam 已覆盖，
      // 这里供 DM 发送方（teamDm store）在 sendMessage 返回后补一次最终 flush
      flushDmMessages: (sessionId: string) => dmMessageSync.flush(sessionId),
      // ── 测试用导出：beginTurn/ensureTurn/endTurn 是内部函数，
      // 仅因任务 2 需独立验证状态机而临时暴露；任务 10 删除整个 chatStream.ts
      // 并完成消费方迁移后可移除此导出。 ──
      beginTurn,
      ensureTurn,
      endTurn,
    }
  })()
}
