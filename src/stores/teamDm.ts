/**
 * 队友 DM 会话 store（PA-08 #137）。
 *
 * DM 是特殊类型的 chat session（ADR 0021 #12）：会话按 teammateId 派生稳定
 * UUID（引擎按 id 落转录，跨重启 resume），复用整条聊天管线 —— 发送走
 * turnStore（流式、工具卡、权限卡、停止全部沿用），引擎 spawn 由 init 路径
 * 在首条消息时触发，本 store 只负责会话的按需创建与配置快照：
 *
 * - 打开队友对话不 spawn：ensureDmSession 只建/找会话记录，绝不触碰引擎；
 * - 队友指令 / 档位在每次 ensure 时刷新到会话记录（session.systemPrompt），
 *   变更经 startupFingerprint 漂移检测在下一次 spawn 生效（spawn 期冻结）；
 * - 空闲挂起走 idle sweeper（常量阈值），切换队友由视图调 suspendDm 立即挂起；
 * - DM 全程不产生 Ticket：不经 superAgent 通路；唯一的 team 写命令是
 *   `team.dm.markRead` / `team.dm.markUnread`（#161 读位，由主进程持有计数）。
 *
 * 模型与权限是创建期快照 + 指令刷新：模型一旦建立以 DM 输入框为准（与普通
 * 会话同一口径），权限档位创建时从队友 permissionProfile 落到会话记录，
 * 之后由会话级权限选择器接管。
 */
import { defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { api } from '@/services/electronAPI'
import { createTeammateDmIdleSuspend } from '@/lib/teammateDmIdleSuspend'
import { readAgentWindowTarget } from '@/lib/agentWindowLaunch'
import { createTeamDeliveryOrchestrator, resolveDeliveryReply } from '@/lib/teamAgentDelivery'
import { teammateChannelSessionId, teammateDmSessionId } from '@/utils/teammateDmSessionId'
import { teamAgentAutoResultMessageId, teamAgentDeliveryMessageId } from '@/shared/teamAgentTools'
import { useChatSessionStore } from './chatSession'
import { useTurnStore, type MessageAttachments } from './turn'
import { useAppStore } from './app'
import { useSettingsStore } from './settings'
import { getEngineDescriptor } from '@/shared/engineDescriptor'
import { useTeamStore } from './team'
import { wrapInternalEnginePrompt } from '@/shared/promptEnvelope'
import { i18n } from '@/i18n'
import {
  TEAM_DM_MESSAGE_MAX_BATCH,
  TEAM_DM_MESSAGE_PAGE_SIZE,
  type TeamCommand,
  type TeamDmMessagePage,
  type TeammateSummary,
} from '@/shared/channels/team'
import type { Message, TeamDeliveryMeta } from '@/types'
import type { Session } from '@/types'
import { DEFAULT_TEAM_ID } from '@electron/team/constants'
import type { GenuiCardSubmissionResult } from '@/lib/genui/cardSubmission'
import type { GenuiCardRecord } from '@/types/genui'
import { memoryReviewIdFromCardId } from '@/shared/agentMemoryReviewCard'
import {
  buildAgentMemoryReviewMessage,
  memoryReviewMessageId,
} from '@/lib/team/agentMemoryReviewCards'
import { agentMemoryApi } from '@/lib/team/agentMemoryApi'
import type { AgentMemoryReviewEvent } from '@/shared/channels/team'

export const useTeamDmStore = defineStore('teamDm', () => {
  const sessionStore = useChatSessionStore()
  const turnStore = useTurnStore()
  const settingsStore = useSettingsStore()
  const teamStore = useTeamStore()

  /** ensureDmSession 的 per-teammate single-flight：并发发送共享同一次创建。 */
  const ensureInFlight = new Map<string, Promise<Session>>()

  // ── 未读（PA-12 #141 → #161 持久化）──
  // 计数不再由渲染层持有：主进程按 `conversation_reads` 推导后随投影下发，
  // 同一队友的多窗口共享同一读数。这里只负责「何时触发标记已读/未读」。
  const appStore = useAppStore()
  const readInFlight = new Set<string>()
  const readPending = new Set<string>()

  /** 某队友的未读数（来自团队投影）；缺失表示 0。 */
  function unreadCount(teammateId: string): number {
    return teamStore.dmUnread[teammateId] ?? 0
  }

  /** 标记某队友的全部消息已读（打开 DM tab / 前台收到新回复时调用）。 */
  function markTeammateRead(teammateId: string): void {
    if (unreadCount(teammateId) === 0) return
    if (readInFlight.has(teammateId)) {
      // 在飞的 markRead 期间又来了新回复：排队，等本次落地后再推一次读位。
      readPending.add(teammateId)
      return
    }
    readInFlight.add(teammateId)
    void runTeamCommand({ type: 'team.dm.markRead', teammateId }).finally(() => {
      readInFlight.delete(teammateId)
      if (readPending.delete(teammateId)) markTeammateRead(teammateId)
    })
  }

  /** 手动标为未读：主进程把最近一条回复之前的读位回退一格。 */
  function markTeammateUnread(teammateId: string): void {
    if (unreadCount(teammateId) > 0) return
    void runTeamCommand({ type: 'team.dm.markUnread', teammateId })
  }

  const TOPIC_TAB_PREFIX = 'teammate-topic-'

  /** 该队友的 DM 会话（含其话题 tab）当前是否在前台查看。 */
  function isDmActive(teammateId: string): boolean {
    const tab = appStore.activeCenterTab
    if (tab === `teammate-${teammateId}`) return true
    if (tab.startsWith(TOPIC_TAB_PREFIX)) {
      return sessionStore.getSession(tab.slice(TOPIC_TAB_PREFIX.length))?.dmTeammateId === teammateId
    }
    return false
  }

  /** 该队友的全部 DM 会话（规范 / 话题 / 频道作用域），用于状态与 attention 投影。 */
  function dmSessionsOfTeammate(teammateId: string): Session[] {
    return sessionStore.sessions.filter(
      session =>
        session.sessionType === 'teammateDm' && session.dmTeammateId === teammateId,
    )
  }

  // ── 自动清零：当 DM tab（含话题 tab）被激活时，把读位推进到最新 ──
  watch(
    () => appStore.activeCenterTab,
    (tabId) => {
      if (!tabId) return
      if (tabId.startsWith(TOPIC_TAB_PREFIX)) {
        const session = sessionStore.getSession(tabId.slice(TOPIC_TAB_PREFIX.length))
        if (session?.dmTeammateId) markTeammateRead(session.dmTeammateId)
        return
      }
      const match = /^teammate-(.+)$/.exec(tabId)
      if (match) markTeammateRead(match[1])
    },
  )

  // ── 前台收到新回复：投影带来的未读一旦落在这个队友身上，立即推进读位 ──
  // 放在投影侧而不是流式侧：最终消息落库可能晚于回合收口，晚到的未读也能清掉。
  watch(
    () => teamStore.dmUnread,
    (counts) => {
      for (const [teammateId, count] of Object.entries(counts ?? {})) {
        if (count > 0 && isDmActive(teammateId)) markTeammateRead(teammateId)
      }
    },
  )

  // ── 历史水合与分页（PA-09 #138）──
  // SQLite 是 DM 消息的真相：打开 DM 拉最新一页合并（按 id 去重，内存优先），
  // 翻页用上一页 oldestSeq 作锚点向旧翻。同一会话每次应用运行只水合一次。
  const hydratedHistorySessions = new Set<string>()
  // 响应式：视图的「加载更早」按钮可见性跟随翻页游标变化
  const historyCursors = ref(new Map<string, { hasMore: boolean; oldestSeq: number | null }>())

  /** 团队命令的信封收口：失败与降级（无桥接）一律返回 null，调用方各自降级。 */
  async function runTeamCommand<T>(command: TeamCommand): Promise<T | null> {
    const send = api.team?.command
    if (!send) return null
    try {
      const result = await send(command)
      if (!result?.ok) {
        console.warn('[teamDm] team command failed:', result?.error?.code)
        return null
      }
      return result.value as T
    } catch (err) {
      console.warn('[teamDm] team command threw:', err)
      return null
    }
  }

  /** 把一页（升序）历史合并进会话：内存里已有的 id 不覆盖（在途轮次是活真相）。 */
  function mergeHistoryPage(session: Session, incoming: Message[]): void {
    if (incoming.length === 0) return
    const existing = new Set(session.messages.map(m => m.id))
    const additions = incoming.filter(m => !existing.has(m.id))
    if (additions.length === 0) return
    // DB 页是更早的历史，插到现有消息之前
    session.messages.unshift(...additions)
  }

  /** 打开 DM：从 SQLite 拉最新一页历史（幂等，每次应用运行只拉一次）。 */
  async function hydrateDmHistory(teammateId: string, channelId?: string | null, sessionId?: string | null): Promise<void> {
    const session = dmSessionByTeammate(teammateId, channelId, sessionId)
    if (!session || hydratedHistorySessions.has(session.id)) return
    hydratedHistorySessions.add(session.id)
    const loaded = await runTeamCommand<TeamDmMessagePage>({
      type: 'team.dm.loadMessages',
      sessionId: session.id,
      limit: TEAM_DM_MESSAGE_PAGE_SIZE,
    })
    if (loaded === null) {
      // 命令失败（桥接缺失 / 数据库暂不可用）：不闩上水合标记，下一次打开
      // 同一 DM 时重试 SQLite 路径；本次仍走下面的旧水合兜底，保证历史可见
      hydratedHistorySessions.delete(session.id)
    }
    if (loaded && loaded.messages.length > 0) {
      mergeHistoryPage(session, loaded.messages)
      historyCursors.value.set(session.id, {
        hasMore: loaded.hasMore,
        oldestSeq: loaded.oldestSeq,
      })
      return
    }
    // SQLite 里没有这份会话（PA-09 之前的旧 DM），或命令降级失败：退回旧水合
    // 路径（引擎 JSONL / localStorage 快照）读一次，并把结果回填进 SQLite ——
    // 此后 SQLite 是唯一真相，旧快照路径只走这一趟。
    await sessionStore.refreshSessionHistory(session.id)
    const legacy = session.messages
    if (legacy.length > 0 && session.dmTeammateId) {
      // 回填按单命令上限切块：旧会话可能带 500 条内存上限的历史
      // JSON 序列化剥离 Vue 响应式 Proxy，否则 IPC 结构化克隆报
      // "An object could not be cloned"
      for (let offset = 0; offset < legacy.length; offset += TEAM_DM_MESSAGE_MAX_BATCH) {
        const batch = JSON.parse(JSON.stringify(
          legacy.slice(offset, offset + TEAM_DM_MESSAGE_MAX_BATCH),
        )) as Message[]
        const sent = await runTeamCommand({
          type: 'team.dm.appendMessages',
          sessionId: session.id,
          teammateId: session.dmTeammateId,
          messages: batch,
        })
        if (sent === null) break
      }
    }
  }

  /** 向旧翻一页历史；没有更多或翻完时是安全空操作。 */
  async function loadOlderDmHistory(teammateId: string, channelId?: string | null, sessionId?: string | null): Promise<void> {
    const session = dmSessionByTeammate(teammateId, channelId, sessionId)
    if (!session) return
    const cursor = historyCursors.value.get(session.id)
    if (!cursor?.hasMore || cursor.oldestSeq == null) return
    const loaded = await runTeamCommand<TeamDmMessagePage>({
      type: 'team.dm.loadMessages',
      sessionId: session.id,
      limit: TEAM_DM_MESSAGE_PAGE_SIZE,
      beforeSeq: cursor.oldestSeq,
    })
    if (!loaded) return
    mergeHistoryPage(session, loaded.messages)
    historyCursors.value.set(session.id, {
      hasMore: loaded.hasMore,
      oldestSeq: loaded.oldestSeq ?? cursor.oldestSeq,
    })
  }

  /** 该 DM 的历史是否还有更早的一页（「加载更早」按钮的可见性）。 */
  function dmHistoryHasMore(teammateId: string, channelId?: string | null, sessionId?: string | null): boolean {
    const session = dmSessionByTeammate(teammateId, channelId, sessionId)
    if (!session) return false
    return historyCursors.value.get(session.id)?.hasMore ?? false
  }

  /**
   * 按队友（+频道作用域）找 DM 会话；传 sessionId 时直接按会话 id 寻址（话题线程）。
   *
   * 规范 DM 会话（无 dmTopic 标记）优先：同一队友的多个话题会话不会抢占
   * 「按队友寻址」的默认命中，只有显式 sessionId 才能拿到话题会话。
   */
  function dmSessionByTeammate(
    teammateId: string,
    channelId?: string | null,
    sessionId?: string | null,
  ): Session | null {
    if (sessionId) {
      const session = sessionStore.getSession(sessionId)
      return session?.sessionType === 'teammateDm' ? session : null
    }
    const matches = sessionStore.sessions.filter(
      session =>
        session.sessionType === 'teammateDm' &&
        session.dmTeammateId === teammateId &&
        (session.dmChannelId ?? null) === (channelId ?? null),
    )
    return matches.find(session => !session.dmTopic) ?? matches[0] ?? null
  }

  /** 队友快照刷新：指令与推理档位每次 ensure 都对齐最新（下一次 spawn 生效）。 */
  function refreshTeammateSnapshot(session: Session, teammate: TeammateSummary): void {
    let changed = false
    if (session.systemPrompt !== teammate.instructions) {
      session.systemPrompt = teammate.instructions
      changed = true
    }
    if (session.reasoningEffort !== teammate.reasoningEffort) {
      session.reasoningEffort = teammate.reasoningEffort
      changed = true
    }
    // 备用模型（#170）跟着队友配置走：失败切换读的是会话快照
    if (JSON.stringify(session.backupModels ?? []) !== JSON.stringify(teammate.backupModels ?? [])) {
      session.backupModels = [...(teammate.backupModels ?? [])]
      changed = true
    }
    changed = syncTeammateCapabilities(session, teammate) || changed
    if (changed) sessionStore.saveToStorage()
  }

  /**
   * 同步队友能力白名单（skills / mcpServers）到会话记录。两项都是 spawn 期
   * 一次性下发（--disallowedTools / --mcp-config 裁剪），变更经 startupFingerprint
   * 的 capabilities 漂移检测在下一次 init 时重启生效。
   */
  function syncTeammateCapabilities(session: Session, teammate: TeammateSummary): boolean {
    let changed = false
    if (!arraysEqual(session.skills, teammate.skills)) {
      session.skills = [...teammate.skills]
      changed = true
    }
    if (!arraysEqual(session.mcpServers, teammate.mcpServers)) {
      session.mcpServers = [...teammate.mcpServers]
      changed = true
    }
    return changed
  }

  function arraysEqual(a: string[] | undefined, b: string[] | undefined): boolean {
    if (a === b) return true
    if (!a || !b || a.length !== b.length) return false
    return a.every((value, index) => value === b[index])
  }

  /**
   * 按需创建（或找回）队友的 DM 会话。不 spawn 引擎、不抢主聊天的
   * currentSession；会话 id 由 teammateId 派生，跨重启稳定 —— 引擎按该 id
   * 落转录，重启后打开同一队友即接上历史。
   */
  async function ensureDmSession(
    teammate: TeammateSummary,
    channelId?: string | null,
    dmSessionId?: string | null,
  ): Promise<Session> {
    const scopeId = channelId ?? null
    const existing = dmSessionByTeammate(teammate.id, scopeId, dmSessionId)
    if (existing) {
      refreshTeammateSnapshot(existing, teammate)
      return existing
    }
    const flightKey = JSON.stringify([teammate.id, scopeId, dmSessionId ?? null])
    const inFlight = ensureInFlight.get(flightKey)
    if (inFlight) return inFlight

    const promise = (async () => {
      const sessionId = dmSessionId ?? (scopeId
        ? await teammateChannelSessionId(teammate.id, scopeId)
        : await teammateDmSessionId(teammate.id))
      // 派生期间可能被并发调用抢先建好（同 id 不同入口）；先认领再创建
      const claimed = sessionStore.getSession(sessionId)
      if (claimed?.sessionType === 'teammateDm') {
        refreshTeammateSnapshot(claimed, teammate)
        return claimed
      }
      const session = sessionStore.createSession(
        teammate.name,
        teammate.directoryBindings[0],
        sessionId,
        { sessionType: 'teammateDm', activate: false },
      )
      session.dmTeammateId = teammate.id
      session.dmChannelId = scopeId
      // DM 的人格来自队友指令，不继承全局输入框的 agent 选择
      delete session.agent
      session.systemPrompt = teammate.instructions
      session.reasoningEffort = teammate.reasoningEffort
      session.model = teammate.model
      session.backupModels = [...(teammate.backupModels ?? [])]
      session.permissionMode = teammate.permissionProfile
      session.skills = [...teammate.skills]
      session.mcpServers = [...teammate.mcpServers]
      sessionStore.saveToStorage()
      return session
    })()

    ensureInFlight.set(flightKey, promise)
    try {
      return await promise
    } finally {
      if (ensureInFlight.get(flightKey) === promise) ensureInFlight.delete(flightKey)
    }
  }

  /** 空闲挂起 sweep：进程停止、engineSessionId 与转录保留，下次发送自动 resume。 */
  const idleSuspend = createTeammateDmIdleSuspend({
    isBusy: sessionId => turnStore.getIsLoading(sessionId),
    suspend: sessionId => void suspendEngineSession(sessionId),
  })

  async function suspendEngineSession(sessionId: string): Promise<void> {
    // 桥接缺失（非桌面降级）时没有进程可挂起：不动状态，否则会话记录
    // 谎称 suspended 而实际进程还在（或根本不存在）
    const suspend = api.claudeCode?.suspendSession
    if (!suspend) return
    try {
      await suspend(sessionId)
      const session = sessionStore.getSession(sessionId)
      if (session) {
        session.processStatus = 'suspended'
        sessionStore.saveToStorage()
      }
    } catch (err) {
      console.warn('[teamDm] suspend session failed:', err)
    }
  }

  /**
   * 发送 DM 消息：归档队友拒绝（PA-07 遗留验收项：归档后只读）；
   * 其余走 turn 管线，首条消息触发引擎 spawn。turn 收尾后补一次最终
   * flush —— 管线内的 persist seam 已覆盖常规路径，这里兜住没有触发
   * persist 的收尾分支（PA-09：最终内容只落一份，重复 flush 是幂等 upsert）。
   */
  async function sendDmMessage(
    teammate: TeammateSummary,
    content: string,
    userMessageContent?: string,
    attachments?: MessageAttachments,
    channelId?: string | null,
    dmSessionId?: string | null,
  ): Promise<string | null> {
    if (teammate.archivedAt !== null) return null
    const session = await ensureDmSession(teammate, channelId, dmSessionId)
    if (channelId || dmSessionId) await hydrateDmHistory(teammate.id, channelId, dmSessionId)
    const previousMessageIds = new Set(session.messages.map(message => message.id))
    idleSuspend.touch(session.id)
    // #160：`expectsReply:false` 的交付不唤醒收件人；它留到收件人下一轮开始时
    // 一并进入上下文（与用户自己的消息合成同一轮）。队列由 #162 接管。
    const engineContent = deliveryOrchestrator.withQueuedContext(session.id, content)
    try {
      await turnStore.sendMessage(engineContent, userMessageContent, attachments, {
        sessionId: session.id,
      })
    } finally {
      await turnStore.flushDmMessages?.(session.id)
    }
    return [...session.messages].reverse().find(
      message => message.role === 'assistant' && message.content.trim() && !previousMessageIds.has(message.id),
    )?.content ?? null
  }

  async function sendDmWelcome(teammate: TeammateSummary): Promise<void> {
    if (teammate.archivedAt !== null) return
    const session = await ensureDmSession(teammate)
    if (!sessionStore.markAssistantWelcomeStarted(session.id)) return
    await hydrateDmHistory(teammate.id)
    const engine = session.engineType ?? settingsStore.engineType
    const welcomeInstructions = getEngineDescriptor(engine).welcomeDialect === 'pi'
      ? [
          `Reply in ${i18n.global.locale.value}. Introduce yourself as ${teammate.name} and state your specific role based on the instructions above.`,
          'Then ask what the user wants to start with and offer three short, role-specific task suggestions in your reply.',
          'Do not identify yourself as Claude Code or a general coding assistant unless that is explicitly your teammate role. Do not start work yet.',
        ]
      : [
          `Use ${i18n.global.locale.value} for the question and option text.`,
          'Call AskUserQuestion exactly once as your first response. Do not write text before the tool call and do not call any other tool.',
          'If AskUserQuestion is not available, load it with ToolSearch using query select:AskUserQuestion, then call it.',
          'The question should introduce you by your teammate name and specific role, then ask where the user wants to start.',
          'Offer exactly three short, role-specific first tasks with one-line descriptions. Use single choice.',
          'After the user answers, do the selected or written task. If the answer is empty, reply with one short, friendly sentence saying they can message you when ready.',
          'Do not say you are Claude Code or a general coding assistant unless that is explicitly your teammate role.',
        ]
    const prompt = wrapInternalEnginePrompt([
      'SpaceCode sent this one-time setup instruction. The user does not see it.',
      `You are ${teammate.name}${teammate.title ? `, ${teammate.title}` : ''}. Your role instructions are enclosed below.`,
      '<teammate-instructions>',
      teammate.instructions,
      '</teammate-instructions>',
      ...welcomeInstructions,
    ].join('\n'))
    try {
      await turnStore.sendMessage(prompt, undefined, undefined, {
        sessionId: session.id,
        hideUserMessage: true,
      })
    } finally {
      await turnStore.flushDmMessages?.(session.id)
    }
  }

  /** 停止该 DM 当前这轮回复（用户主动纠正方向）。 */
  async function abortDm(
    teammateId: string,
    channelId?: string | null,
    dmSessionId?: string | null,
  ): Promise<void> {
    const session = dmSessionByTeammate(teammateId, channelId, dmSessionId)
    if (!session) return
    await turnStore.abort(session.id)
  }

  /**
   * 切换队友 / 关闭 DM tab（含话题 tab）时挂起当前 DM：轮次在飞时跳过
   * （砍掉会丢流式回复），由 idle sweeper 在收尾后按空闲阈值挂起。
   */
  function suspendDm(teammateId: string, channelId?: string | null, dmSessionId?: string | null): void {
    const session = dmSessionByTeammate(teammateId, channelId, dmSessionId)
    if (!session) return
    idleSuspend.suspendNow(session.id)
  }

  /**
   * 为队友开启一个新话题（openbot thread 语义）：独立的 teammateDm 会话，
   * 拥有自己的消息历史与引擎进程，不覆盖规范 DM 会话。
   *
   * 创建前先确保规范 DM 会话存在 —— 否则按队友寻址的兜底会先命中话题会话。
   */
  async function createDmTopic(teammate: TeammateSummary): Promise<Session> {
    await ensureDmSession(teammate)
    const session = sessionStore.createSession(
      teammate.name,
      teammate.directoryBindings[0],
      undefined,
      { sessionType: 'teammateDm', activate: false },
    )
    session.dmTeammateId = teammate.id
    session.dmChannelId = null
    session.dmTopic = true
    delete session.agent
    session.systemPrompt = teammate.instructions
    session.reasoningEffort = teammate.reasoningEffort
    session.model = teammate.model
    session.permissionMode = teammate.permissionProfile
    session.skills = [...teammate.skills]
    session.mcpServers = [...teammate.mcpServers]
    sessionStore.saveToStorage()
    return session
  }

  // ── 队友投递（#160）：投递即唤醒 + 回合收口自动回流 ─────────────────
  //
  // 主进程写完 Mailbox 行后广播 `team:delivery`，这里把消息送进收件人的
  // 规范 DM 会话（不抢主聊天、不建话题）。队列由 #162 提供；在那之前，
  // 在飞回合期间到达的投递在编排器里按会话暂存，收口后重放。
  const deliveryOrchestrator = createTeamDeliveryOrchestrator({
    teammateById: (teammateId) => {
      const fromStore = teamStore.teammateById(teammateId)
      if (fromStore) return fromStore
      // 投影可能还没到：从会话记录补齐最小快照（名字与工作目录够建 DM 了）
      const known = sessionStore.sessions.find(s => s.sessionType === 'teammateDm' && s.dmTeammateId === teammateId)
      return known ? teammateSnapshotFromSession(known, teammateId) : null
    },
    ensureDmSession: async (teammate) => {
      const session = await ensureDmSession(teammate)
      return session
    },
    isBusy: (sessionId) => turnStore.getIsLoading(sessionId),
    hasMessage: (sessionId, messageId) =>
      !!sessionStore.getSession(sessionId)?.messages.some(message => message.id === messageId),
    appendMessage: (sessionId, message) => {
      // 走 turn sink 的 append seam：DM 会话在这里同步 SQLite（历史真相）。
      turnStore.appendSessionMessage(sessionId, message)
    },
    markDelivered: (event) => {
      const teammateId = event.toTeammateId
      // 收件人已收到：从「未交付」收件箱里移出，list_agents 的 queuedMessages 才准。
      // 只有真正送达（或 info-only 已进上下文）才标记，排队/失败仍算未交付。
      void runTeamCommand({
        type: 'team.mailbox.markRead',
        teammateId,
        messageIds: [event.messageId],
      })
    },
    dispatch: (sessionId, prompt, onAccepted) => turnStore.sendMessage(
      // 引擎的投递唤醒可能是收件人「下一轮」：把不唤醒的 info-only 交付一并带上。
      deliveryOrchestrator.withQueuedContext(sessionId, prompt),
      undefined,
      undefined,
      {
        sessionId,
        hideUserMessage: true,
        // 投递唤醒是自主回合：超时按正常结算处理，不额外弹错误
        isAutonomous: true,
        onDispatched: (error) => {
          if (!error) onAccepted?.()
        },
      },
    ),
  })

  /** 极简快照：投影未到但 DM 会话已存在时，至少能按队友 id 找回名字与目录。 */
  function teammateSnapshotFromSession(session: Session, teammateId: string): TeammateSummary {
    return {
      id: teammateId,
      teamId: DEFAULT_TEAM_ID,
      name: session.title || teammateId,
      title: '',
      instructions: session.systemPrompt ?? '',
      provider: session.provider ?? 'anthropic',
      model: session.model ?? '',
      reasoningEffort: session.reasoningEffort ?? 'medium',
      avatarSeed: teammateId,
      avatarHue: null,
      avatarColor: null,
      avatarUrl: null,
      avatarShape: null,
      avatarFace: null,
      directoryBindings: session.workingDirectory ? [session.workingDirectory] : [],
      skills: [...(session.skills ?? [])],
      mcpServers: [...(session.mcpServers ?? [])],
      permissionProfile: session.permissionMode ?? 'default',
      status: 'idle',
      archivedAt: null,
      createdAt: '',
      updatedAt: '',
    }
  }

  /** 标记投递已答：走 sink 的 patch seam，DM 会话在这里同步 SQLite。 */
  function markDeliveryAnswered(sessionId: string, deliveryMessageId: string, delivery: TeamDeliveryMeta): void {
    const message = sessionStore.getSession(sessionId)?.messages.find(m => m.id === deliveryMessageId)
    if (!message) return
    const metadata = { ...(message.metadata ?? {}), teamDelivery: { ...delivery, answered: true } }
    turnStore.patchSessionMessage(sessionId, deliveryMessageId, { metadata })
  }
  /**
   * 回合收口：显式 send_message 已经回复过就只标已答；否则把本轮答案按
   * `expectsReply:false` 自动回传给请求方（#160）。回传成功同样标已答，
   * 重放时由确定性消息 id 去重。
   */
  async function onTurnSettled(sessionId: string): Promise<void> {
    const session = sessionStore.getSession(sessionId)
    if (!session || session.sessionType !== 'teammateDm') return
    const decision = resolveDeliveryReply(session.messages)
    if (!decision) return
    const deliveryMessageId = teamAgentDeliveryMessageId(decision.delivery.mailboxMessageId)

    if (decision.kind === 'answered') {
      markDeliveryAnswered(sessionId, deliveryMessageId, decision.delivery)
      return
    }

    const messageId = teamAgentAutoResultMessageId(decision.turnId, decision.delivery.mailboxMessageId)
    if (!session.dmTeammateId) return
    const sent = await runTeamCommand({
      type: 'team.mailbox.send',
      teamId: decision.delivery.teamId,
      fromTeammateId: session.dmTeammateId,
      toTeammateId: decision.recipientTeammateId,
      body: decision.text,
      expectsReply: false,
      replyToMessageId: decision.delivery.mailboxMessageId,
      messageId,
      notifyRecipient: true,
    })
    if (sent === null) return
    markDeliveryAnswered(sessionId, deliveryMessageId, decision.delivery)
  }

  let deliverySubscribed = false
  let unsubscribeTurnOutcome: (() => void) | null = null

  // ── 后台记忆 review（#167）──
  //
  // 主进程整理出候选变更后推事件，这里把审阅卡挂进对应队友的规范 DM 会话。
  // 卡片提交走 submitMemoryReviewCard：确认才落库，取消整批丢弃。

  function locateGenuiCardMessage(cardId: string): {
    session: Session
    messageId: string
    cards: GenuiCardRecord[]
  } | null {
    for (const session of sessionStore.sessions) {
      for (const message of session.messages) {
        const cards = message.metadata?.genUiCards
        if (cards?.some(card => card.id === cardId)) {
          return { session, messageId: message.id, cards }
        }
      }
    }
    return null
  }

  function markMemoryReviewCardSubmitted(
    cardId: string,
    submitted: { summary: string; submittedAt: number },
  ): void {
    const located = locateGenuiCardMessage(cardId)
    if (!located) return
    const message = located.session.messages.find(item => item.id === located.messageId)
    if (!message) return
    turnStore.patchSessionMessage(located.session.id, located.messageId, {
      metadata: {
        ...message.metadata,
        genUiCards: located.cards.map(card => (card.id === cardId ? { ...card, submitted } : card)),
      },
    })
  }

  async function handleMemoryReview(event: AgentMemoryReviewEvent): Promise<void> {
    if (event.operations.length === 0) return
    let teammate = teamStore.teammateById(event.teammateId)
    if (!teammate) {
      await teamStore.ensureLoaded()
      teammate = teamStore.teammateById(event.teammateId)
    }
    if (!teammate) return
    const session = await ensureDmSession(teammate)
    const messageId = memoryReviewMessageId(event.reviewId)
    if (session.messages.some(message => message.id === messageId)) return
    // appendSessionMessage 的 DM sink 会同步 SQLite：重载后卡片仍在。
    turnStore.appendSessionMessage(session.id, buildAgentMemoryReviewMessage(event))
  }

  async function submitMemoryReviewCard(
    card: GenuiCardRecord,
    payload: Record<string, unknown>,
  ): Promise<GenuiCardSubmissionResult> {
    const located = locateGenuiCardMessage(card.id)
    const current = located?.cards.find(item => item.id === card.id) ?? card
    if (current.submitted) return { status: 'ignored' }
    if (!located) return { status: 'failed', reason: 'session-unavailable' }

    const reviewId = typeof payload.reviewId === 'string'
      ? payload.reviewId
      : memoryReviewIdFromCardId(card.id)
    if (!reviewId) return { status: 'failed', reason: 'invalid-payload' }
    const teammateId = located.session.dmTeammateId
    if (!teammateId) return { status: 'failed', reason: 'session-unavailable' }

    const action = payload.action === 'discard' ? 'discard' : 'apply'
    const selected = Array.isArray(payload.selected)
      ? payload.selected.filter((item): item is string => typeof item === 'string')
      : []

    let summary: string
    if (action === 'discard') {
      try {
        await agentMemoryApi.discardReview(teammateId, reviewId)
      } catch {
        return { status: 'failed', reason: 'send-failed' }
      }
      summary = i18n.global.t('team.memory.review.discarded')
    } else {
      try {
        const result = await agentMemoryApi.applyReview(teammateId, reviewId, selected)
        summary = result.applied === 0 && result.skipped === 0
          ? i18n.global.t('team.memory.review.expired')
          : i18n.global.t('team.memory.review.applied', {
              applied: result.applied,
              skipped: result.skipped,
            })
      } catch {
        return { status: 'failed', reason: 'send-failed' }
      }
    }

    markMemoryReviewCardSubmitted(card.id, { summary, submittedAt: Date.now() })
    // 结果只留在卡片的只读摘要里：不再追加第二条聊天行，避免刷屏。
    return { status: 'submitted', summary }
  }

  let memoryReviewSubscribed = false

  /** 应用级接线：投递事件与回合收口各订阅一次（幂等）。 */
  function ensureDeliveryWiring(): void {
    // 只由主窗口接管投递：引擎会话是全局的，多个窗口同时 sendMessage 会把
    // 同一条投递派发两遍。独立助手窗口只看自己的对话（其状态随主窗口刷新）。
    if (readAgentWindowTarget()) return
    if (!deliverySubscribed) {
      deliverySubscribed = true
      // 投影是 teammateById 的来源：投递可能早于任何团队视图挂载。
      // 桥接不完整（非桌面 / 测试桩）时跳过，不阻断 DM 本身的创建。
      if (typeof api.team?.onProjection === 'function') void teamStore.ensureLoaded()
      const subscribe = api.team?.onDelivery
      subscribe?.((event) => {
        // 启动竞态：投影（teammateById 的来源）可能还没到，投递先到了。
        // 等一次投影落地再处理，而不是把这条交付静默丢掉。
        const known = teamStore.teammateById(event.toTeammateId)
          || sessionStore.getSession(event.sessionId)?.dmTeammateId === event.toTeammateId
        if (!known) {
          void teamStore.ensureLoaded().then(() => deliveryOrchestrator.handle(event)).catch(err => {
            console.warn('[teamDm] delivery (after projection) failed:', err)
          })
          return
        }
        void deliveryOrchestrator.handle(event).catch(err => {
          console.warn('[teamDm] delivery failed:', err)
        })
      })
    }
    if (!memoryReviewSubscribed) {
      memoryReviewSubscribed = true
      const subscribeReview = api.team?.onMemoryReview
      subscribeReview?.((event) => {
        void handleMemoryReview(event).catch(err => {
          console.warn('[teamDm] memory review card failed:', err)
        })
      })
    }
    if (!unsubscribeTurnOutcome) {
      // 非桌面 / 测试桩可能没有订阅点：降级为「没有自动回流」，不阻断 store 创建。
      const subscribeOutcome = turnStore.onTurnOutcome
      if (typeof subscribeOutcome === 'function') {
        unsubscribeTurnOutcome = subscribeOutcome((sessionId, outcome) => {
          // 先重放暂存投递再判回流：反过来的话 flush 追加的新投递会抢在
          // resolveDeliveryReply 的快照前面，导致回错或丢掉本轮答案。
          void deliveryOrchestrator.flushPending(sessionId).then(() => {
            if (outcome !== 'settled') return
            return onTurnSettled(sessionId)
          }).catch(err => {
            console.warn('[teamDm] turn outcome handling failed:', err)
          })
        })
      }
    }
  }

  // 应用级接线在 store 首次实例化时完成：投递事件不依赖某个视图是否挂载。
  ensureDeliveryWiring()

  return {
    dmSessionByTeammate,
    ensureDmSession,
    createDmTopic,
    sendDmMessage,
    sendDmWelcome,
    abortDm,
    suspendDm,
    hydrateDmHistory,
    loadOlderDmHistory,
    dmHistoryHasMore,
    // #160 队友工具面：投递即唤醒与自动回流的接线入口
    ensureDeliveryWiring,
    dmSessionsOfTeammate,
    // PA-12 #141 → #161 — 未读读位（主进程持久化）
    unreadCount,
    markTeammateRead,
    markTeammateUnread,
    isDmActive,
    // #167 后台记忆审阅卡：事件落卡 + 确认/取消提交端口
    handleMemoryReview,
    submitMemoryReviewCard,
  }
})
