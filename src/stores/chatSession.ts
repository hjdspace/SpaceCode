import { defineStore } from 'pinia'
import { ref, computed, reactive, watch } from 'vue'
import type { Session, SessionType, Message, ToolCall, SessionEngineType } from '@/types'
import type { HistorySessionSummary } from '@/shared/channels/claudeCode'
import { ErrorCategory } from '@/types'
import { i18n } from '@/i18n'
import zhCommon from '@/i18n/locales/zh-CN/common'
import enCommon from '@/i18n/locales/en-US/common'
import { useSettingsStore } from './settings'
import { useAppStore } from './app'
import { useTaskManager } from '@/composables/useTaskManager'
import { resolveModelAliasForEngine } from '@/utils/engineModel'
import { getEngineDescriptor } from '@/shared/engineDescriptor'
import { syncTaskStateFromToolCall } from '@/utils/taskToolSync'
import { api } from '@/services/electronAPI'
import { agentMemoryApi } from '@/lib/team/agentMemoryApi'
import { errorHandler } from '@/services/errorHandler'
import { generateSessionTitle } from '@/services/aiSessionTitle'
import { createUuid } from '@/utils/uuid'
import { MAX_MESSAGES_PER_SESSION, hydrateImageAttachments, hydrateSessionsFromJsonl } from './chatSession/hydration'
import {
  selectHydrationEvictions,
  slimSessionForHydrationEviction,
} from './chatSession/hydrationRetention'
import { useSplitLayoutStore } from './splitLayout'
import { normalizeAbsolutePath } from '@/utils/normalizePath'
import { pathsEqual } from '@/utils/recentProjectRoots'
import { collectAutoArchiveIds, getArchivedAt } from '@/utils/sessionArchive'
import { buildStartupFingerprint, diffStartupConfig } from '@/utils/sessionStartup'
import {
  loadSessionsFromStorage,
  saveSessionsToStorage,
  loadDeletedSessionIds,
  saveDeletedSessionIds,
  loadProjectsFromStorage,
  saveProjectsToStorage,
  loadArchivedWorkspacesFromStorage,
  saveArchivedWorkspacesToStorage,
  setPersistenceLogger,
} from '@/services/sessionPersistence'
import { recordAgentToolCall, clearSessionToolUseMappings } from '@/services/teamTranscriptService'
import { createPromptStateSlice } from './chatSession/promptState'
import { createTeammateSlice } from './chatSession/teammate'
import { createRewindSlice } from './chatSession/rewind'
import { createWorkRoutingSlice } from './chatSession/workRouting'
import { createWorkAssistantSlice } from './chatSession/workAssistant'
import { createAgentsSlice } from './chatSession/agents'

const taskManager = useTaskManager()

// 会话占位标题集合：收集所有 locale 下 common.newChat 的取值。
// 自动命名只应对占位标题生效；若只比对硬编码 'New Chat'，中文界面创建的
// 会话标题是「新对话」，条件永远不匹配，首条消息后标题不会更新。
// 直接读各语言 common 小模块，避免为两个词把整包 locale 拖进本 store chunk。
const PLACEHOLDER_SESSION_TITLES = new Set<string>(
  [zhCommon.newChat, enCommon.newChat].filter((v): v is string => !!v),
)
PLACEHOLDER_SESSION_TITLES.add('New Chat')

/**
 * 空草稿会话：刚「新建对话」建出来、还没发过任何消息、标题仍是占位文案。
 *
 * 这种会话不进侧栏列表 —— 用户常常先新建、再切换项目目录，最后才发消息。
 * 首条消息落地时 addMessage 会把标题换成消息摘要，条目这才按当时的项目目录出现。
 * ephemeral / observedSession 有自己的展示通道，不算草稿。
 */
function isDraftSession(session: Session): boolean {
  if (session.ephemeral || session.observedSession) return false
  if ((session.messages?.length ?? 0) > 0) return false
  return PLACEHOLDER_SESSION_TITLES.has(session.title)
}

// AI 标题请求的 in-flight 互斥：结果返回前同一会话不重复发起，避免重发消息反复烧 token。
const aiTitlePendingSessions = new Set<string>()

// ============================================================
// Renderer Logger
// ============================================================
const logger = {
  debug: (scope: string, message: string, data?: unknown) => {
    console.debug(`[${scope}] ${message}`, data ?? '')
    api.trace.event({ source: 'renderer', sessionId: '', actor: 'system', type: 'log', title: `${scope}: ${message}`, metadata: { level: 'debug', data } })
  },
  info: (scope: string, message: string, data?: unknown) => {
    console.log(`[${scope}] ${message}`, data ?? '')
    api.trace.event({ source: 'renderer', sessionId: '', actor: 'system', type: 'log', title: `${scope}: ${message}`, metadata: { level: 'info', data } })
  },
  warn: (scope: string, message: string, data?: unknown) => {
    console.warn(`[${scope}] ${message}`, data ?? '')
    api.trace.event({ source: 'renderer', sessionId: '', actor: 'system', type: 'log', title: `${scope}: ${message}`, metadata: { level: 'warn', data } })
  },
  error: (scope: string, message: string, data?: unknown) => {
    console.error(`[${scope}] ${message}`, data ?? '')
    api.trace.event({ source: 'renderer', sessionId: '', actor: 'system', type: 'log', title: `${scope}: ${message}`, metadata: { level: 'error', data } })
  },
}

setPersistenceLogger(logger)

function traceEvent(event: {
  sessionId: string
  messageId?: string
  actor: 'user' | 'assistant' | 'tool' | 'system'
  type: string
  status?: 'started' | 'running' | 'completed' | 'failed'
  title?: string
  input?: unknown
  output?: unknown
  artifacts?: Array<{ kind: string; path?: string; content?: string }>
  evidence?: Array<{ kind: string; result?: string; detail: string }>
  metadata?: Record<string, unknown>
  error?: { message: string; stack?: string }
}) {
  api.trace.event({
    source: 'renderer',
    ...event,
  })
}

function updateTaskStateFromToolResult(
  toolCalls: ToolCall[],
  // 找不到对应 toolCall 时（id 缺失）直接短路返回，语义与传 undefined 一致
  resultToolUseId: string | undefined,
  resultOutput: string
) {
  const toolCall = toolCalls.find(tc => tc.id === resultToolUseId)
  if (!toolCall) return
  syncTaskStateFromToolCall(taskManager, toolCall, resultOutput)
}

/** 只挑槽位模型字段，避免把 baseUrl/apiKey 随会话配置带过 IPC。 */
function toModelSlots(
  config: { haikuModel: string; sonnetModel: string; opusModel: string } | null,
): { haikuModel: string; sonnetModel: string; opusModel: string } | undefined {
  if (!config) return undefined
  return {
    haikuModel: config.haikuModel,
    sonnetModel: config.sonnetModel,
    opusModel: config.opusModel,
  }
}

/**
 * 队友技能白名单 → 引擎 deny 规则（`Skill(<name>)`，spawn 经 --disallowedTools
 * 一次性下发，引擎 SkillTool.checkPermissions 按规则内容拒绝调用）。
 *
 * 只 deny「可选项中未选中的技能」：可选项 = 全局/项目/插件技能 + CLI 内置技能，
 * 与助手设置选择器的清单同源。不在可选项里的引擎隐藏技能保持可用 —— 宁可少禁，
 * 也不能禁掉用户在界面上无从勾选的。拉取失败时降级为不限制：宁可本次白名单
 * 失效，也不拦住会话启动。
 */
async function resolveDisallowedSkillRules(allowed: string[], cwd: string): Promise<string[]> {
  if (!api.skills) return []
  try {
    const allow = new Set(allowed)
    const [discovered, bundled] = await Promise.all([
      api.skills.getSkills(cwd) as Promise<{ skills?: Array<{ name?: string }> } | null>,
      api.skills.getBundledSkills() as Promise<{ skills?: Array<{ name?: string }> } | null>,
    ])
    const names = new Set<string>()
    for (const skill of [...(discovered?.skills ?? []), ...(bundled?.skills ?? [])]) {
      if (skill.name) names.add(skill.name)
    }
    return [...names].filter(name => !allow.has(name)).map(name => `Skill(${name})`)
  } catch (err) {
    logger.warn('ChatStore', `initClaudeCodeSession: skills allowlist not enforced this spawn (fetch failed)`, { error: String(err) })
    return []
  }
}

export const useChatSessionStore = defineStore('chatSession', () => {
  const appStore = useAppStore()
  const settingsStore = useSettingsStore()

  const sessions = ref<Session[]>(loadSessionsFromStorage())
  // 历史恢复不能把用户刚删掉的会话重新拉回来；显式恢复时 createSession
  // 会清掉对应墓碑。
  const deletedSessionIds = new Set<string>(loadDeletedSessionIds())

  function rememberDeletedSession(sessionId: string) {
    deletedSessionIds.add(sessionId)
    saveDeletedSessionIds([...deletedSessionIds])
  }

  function forgetDeletedSession(sessionId: string) {
    if (deletedSessionIds.delete(sessionId)) {
      saveDeletedSessionIds([...deletedSessionIds])
    }
  }

  // Desktop startup stays on an empty, ready-to-send conversation. Historical
  // sessions remain available in the sidebar and are hydrated only when the
  // user explicitly opens one. H5 mirror mode selects its session explicitly.
  const currentSessionId = ref<string | null>(null)

  // ── 会话懒加载 ──
  // 会话在 selectSession 切换时按需恢复，避免启动阶段读取 JSONL 文件并
  // 解析重建消息阻塞首屏。
  const hydratedSessionIds = new Set<string>()
  /**
   * 已确认引擎转录可读（启动对账命中 / hydrate 成功）的会话。
   * evictHydratedSessions 只淘汰这些会话：开工时打上 transcriptBacked 的运行中会话
   * 只参与落盘瘦身，未验证 JSONL 可读前不得把内存消息体替换成瘦身态（否则转录缺失/
   * 无 workingDirectory 时正文会永久丢失）。
   */
  const transcriptConfirmedIds = new Set<string>()
  const hydratingSessionIds = new Set<string>()
  /** 被 LRU 收敛成瘦身态、等待重新水合的会话（active 期间跳过覆盖，空闲后重试）。 */
  const needsHydrationIds = reactive(new Set<string>())
  /** 当前正在查看某会话的组件引用计数（主 pane / 分屏 / MiniChatPanel / NodeDrawer 等）。 */
  const hydrationPinCounts = new Map<string, number>()
  /** 最近一次水合/访问时间，用于有界收敛时保留最近 K 个会话。 */
  const hydrationAccessAt = new Map<string, number>()

  function touchHydrationAccess(sessionId: string) {
    hydrationAccessAt.set(sessionId, Date.now())
  }

  /** 组件声明正在查看某个会话：钉住不被淘汰，被淘汰过的会话立即补一次水合。 */
  function pinHydrationSession(sessionId: string | null | undefined): void {
    if (!sessionId) return
    hydrationPinCounts.set(sessionId, (hydrationPinCounts.get(sessionId) ?? 0) + 1)
    touchHydrationAccess(sessionId)
    if (needsHydrationIds.has(sessionId) && !hydratedSessionIds.has(sessionId) && !hydratingSessionIds.has(sessionId)) {
      void hydrateSingleSession(sessionId)
    }
  }

  function unpinHydrationSession(sessionId: string | null | undefined): void {
    if (!sessionId) return
    const next = (hydrationPinCounts.get(sessionId) ?? 0) - 1
    if (next > 0) hydrationPinCounts.set(sessionId, next)
    else hydrationPinCounts.delete(sessionId)
  }

  /** 当前视图会直接读取的会话：当前会话 + 分屏 pane 绑定的会话 + 组件显式 pin 的会话。 */
  function pinnedHydrationIds(): Set<string> {
    const pinned = new Set<string>()
    if (currentSessionId.value) pinned.add(currentSessionId.value)
    for (const id of hydrationPinCounts.keys()) pinned.add(id)
    try {
      const split = useSplitLayoutStore()
      for (const leaf of split.leaves) {
        const content = leaf.content
        if (content.kind === 'session' && content.tabId?.startsWith('session-')) {
          pinned.add(content.tabId.slice('session-'.length))
        }
      }
    } catch {
      // store 尚未就绪时只按当前会话钉住
    }
    return pinned
  }

  /**
   * 把不在当前视图、没有转录占用的已水合会话收敛回「持久化瘦身态」，
   * 保持常驻消息量有界；切回时 selectSession 会重新从 JSONL 水合。
   * 只处理有转录真相源的会话（transcriptBacked / engineSessionId）。
   */
  function evictHydratedSessions(): void {
    const pinned = pinnedHydrationIds()
    const candidates = sessions.value.map((s) => ({
      id: s.id,
      hydrated: hydratedSessionIds.has(s.id),
      canRehydrate: transcriptConfirmedIds.has(s.id) || !!s.engineSessionId,
      pinned: pinned.has(s.id)
        || hydratingSessionIds.has(s.id)
        || s.observedSession === true
        || s.processStatus === 'starting'
        || s.processStatus === 'active'
        || s.ephemeral === true
        // 非普通聊天的特殊会话（Super Agent Router/Worker、队友 DM）由各自视图长期持有，不参与普通会话的 LRU 收敛
        || (!!s.sessionType && s.sessionType !== 'chat'),
      lastAccessedAt: hydrationAccessAt.get(s.id) ?? s.lastActivityAt ?? s.updatedAt ?? 0,
    }))
    for (const id of selectHydrationEvictions(candidates)) {
      const session = sessions.value.find(s => s.id === id)
      if (!session) continue
      const snapshot = slimSessionForHydrationEviction(session)
      if (!snapshot) continue
      session.messages = snapshot.messages
      if (snapshot.teammateTranscripts) session.teammateTranscripts = snapshot.teammateTranscripts
      hydratedSessionIds.delete(id)
      hydrationAccessAt.delete(id)
      needsHydrationIds.add(id)
    }
  }

  async function hydrateSingleSession(sessionId: string): Promise<void> {
    if (hydratedSessionIds.has(sessionId) || hydratingSessionIds.has(sessionId)) return
    const session = sessions.value.find((s) => s.id === sessionId)
    if (!session) return
    const wasTrimmed = needsHydrationIds.has(sessionId)
    if (session.processStatus === 'starting' || session.processStatus === 'active') {
      // 回合进行中不能整体覆盖本地最新消息；被瘦身过的会话挂起，等空闲后重试
      if (wasTrimmed) return
    }
    hydratingSessionIds.add(sessionId)
    const hydrateStartedAt = nowMs()
    // ★ 快照 hydrate 启动时的消息 id 集合。hydrate 期间用户可能发送新消息，
    // 这些消息不在后续读取的 JSONL 快照里，回写时必须保留（见 hydrateSessionsFromJsonl）。
    const messageIdsAtStart = new Set(session.messages.map(m => m.id))
    let completed = false
    try {
      // JSONL 重建会整体替换 session.messages，图片附件必须等它落地后再从
      // chat-images 回填，否则回填结果会被覆盖（表现为重开会话后截图消失）。
      const hydrated = await hydrateSessionsFromJsonl([session], messageIdsAtStart)
      completed = hydrated.has(sessionId)
      await hydrateImageAttachments([session])
    } catch (err) {
      console.error('[ChatStore] hydrateSingleSession failed:', err)
    } finally {
      const hydrateCost = nowMs() - hydrateStartedAt
      if (hydrateCost >= 500) {
        logger.warn('ChatStore', `slow session hydrate | id=${sessionId.slice(0, 8)} | cost=${Math.round(hydrateCost)}ms | messages=${session.messages.length}`, {
          costMs: Math.round(hydrateCost),
          messages: session.messages.length,
          completed,
        })
      }
      hydratingSessionIds.delete(sessionId)
      touchHydrationAccess(sessionId)
      if (completed) {
        hydratedSessionIds.add(sessionId)
        needsHydrationIds.delete(sessionId)
        transcriptConfirmedIds.add(sessionId)
      } else {
        // 未被 JSONL 覆盖成功：撤销已水合标记，下次选中还会重试；
        // 因回合/预热进行中跳过或被瘦身过的会话再挂进待水合队列，空闲后自动补一次
        hydratedSessionIds.delete(sessionId)
        if (wasTrimmed || session.processStatus === 'starting' || session.processStatus === 'active') {
          needsHydrationIds.add(sessionId)
        }
      }
      evictHydratedSessions()
    }
  }

  // 被瘦身过的会话在回合结束（active/starting → idle/exited）后，若仍在当前视图或被组件钉住，
  // 自动重试一次水合；避免用户停留在该会话上时一直看到空壳内容。
  watch(
    () => sessions.value
      .filter(s => needsHydrationIds.has(s.id))
      .map(s => `${s.id}:${s.processStatus ?? ''}:${(hydratingSessionIds.has(s.id) || hydratedSessionIds.has(s.id)) ? '1' : '0'}`)
      .join('|'),
    () => {
      for (const id of [...needsHydrationIds]) {
        if (hydratedSessionIds.has(id) || hydratingSessionIds.has(id)) continue
        const s = sessions.value.find(x => x.id === id)
        if (!s) { needsHydrationIds.delete(id); continue }
        if (s.processStatus === 'starting' || s.processStatus === 'active') continue
        if (id !== currentSessionId.value && !hydrationPinCounts.has(id)) continue
        void hydrateSingleSession(id)
      }
    },
  )

  /**
   * 重新读取一条会话的历史。
   *
   * Super Agent 的 Router/Worker 会话由主进程用稳定 id 建在引擎侧：应用重启后
   * 渲染端只是把这条 id 登记进列表（登记即被标记为已水合），transcript 里其实
   * 有内容。这里显式撤销标记再水一次，让 IM 视图与 Worker 面板重开就接上历史。
   */
  async function refreshSessionHistory(sessionId: string): Promise<void> {
    hydratedSessionIds.delete(sessionId)
    await hydrateSingleSession(sessionId)
  }

  // Prompt Stash / 草稿 / 新会话草稿镜像 / 会话加载态 / Diff 触发
  // 已抽到 chatSession/promptState.ts（见底部装配）。
  // Turn Checkpoints + Rewind 状态已抽到 chatSession/rewind.ts（见底部装配）。


  /**
   * 对账后端 permission mode 与**该会话自己**的模式：若不一致则下发会话模式。
   * 统一了 initClaudeCodeSession / selectSession / activateSession 三处的对账逻辑。
   *
   * 口径刻意不是「全局偏好」：多会话并发时，在会话 B 里切模式不得改写会话 A 正在跑的
   * 模式（那会把 A 的实现中轮次推进 plan 模式，或反向把 A 提升到完全信任）。
   *
   * status.permissionMode 是宿主记下的**意图**，不代表引擎真跑在这个模式上 ——
   * 引擎在 system/init 里回报过不符（permissionModeVerified === false）时，即便意图
   * 看起来一致也要重新下发。下发之后的重试与"重启到意图模式"兜底在进程池里
   * （claudeCodeProcessPool.reconcilePermissionMode），这里不再自己排一遍重试。
   */
  async function syncPermissionMode(
    sessionId: string,
    status: { permissionMode?: string | null; permissionModeVerified?: boolean | null } | null,
    callerName: string,
  ): Promise<void> {
    if (!status?.permissionMode) return
    const { usePermissionPolicyStore } = await import('./permissionPolicy')
    const policyStore = usePermissionPolicyStore()
    const intent = policyStore.getPermissionMode(sessionId)
    if (status.permissionMode === intent && status.permissionModeVerified !== false) return
    try {
      await api.claudeCode?.setPermissionMode?.(sessionId, intent)
    } catch (e) {
      logger.warn('ChatStore', `${callerName}: failed to apply session mode | id=${sessionId.slice(0, 8)}`, { error: String(e) })
    }
  }

  // 全局默认 agent / 可用名单已抽到 chatSession/agents.ts（见底部装配）。

  const projects = ref<string[]>(loadProjectsFromStorage())
  const currentProjectRoot = ref<string>('')

  const archivedWorkspaces = ref<Record<string, number>>(loadArchivedWorkspacesFromStorage())

  const archivedWorkspaceKeys = computed(() =>
    new Set(Object.keys(archivedWorkspaces.value).map(k => k.toLowerCase())),
  )

  function isWorkspaceArchived(path?: string): boolean {
    if (!path) return false
    return archivedWorkspaceKeys.value.has(normalizeAbsolutePath(path).toLowerCase())
  }

  function saveArchivedWorkspaces() {
    saveArchivedWorkspacesToStorage(archivedWorkspaces.value)
  }

  const currentSession = computed(() =>
    sessions.value.find(s => s.id === currentSessionId.value) || null
  )

  /**
   * 普通聊天会话（不含 Super Agent Router、不含已归档、不含已归档工作区、不含空草稿）：
   * 侧边栏与模式切换只消费这份列表。空草稿见 isDraftSession —— 它要等首条消息落地后
   * 才以正式条目出现。
   */
  const normalSessions = computed(() =>
    sessions.value.filter(s =>
      (s.sessionType ?? 'chat') === 'chat'
      && !s.archived
      && !isWorkspaceArchived(s.workingDirectory)
      && !isDraftSession(s),
    )
  )

  /** 已归档会话：只有设置里的归档管理页消费，按归档时间倒序。 */
  const archivedSessions = computed(() =>
    sessions.value
      .filter(s => s.archived && !s.ephemeral && (s.sessionType ?? 'chat') === 'chat')
      .sort((a, b) => getArchivedAt(b) - getArchivedAt(a))
  )

  /** 已归档工作区：设置归档管理页的工作区 tab 消费，按归档时间倒序。 */
  const archivedWorkspaceList = computed(() => {
    const entries = Object.entries(archivedWorkspaces.value).map(([path, archivedAt]) => {
      const key = path.toLowerCase()
      const sessionCount = sessions.value.filter(s =>
        !s.ephemeral
        && !s.observedSession
        && normalizeAbsolutePath(s.workingDirectory || '').toLowerCase() === key,
      ).length
      return {
        path,
        displayName: path.split(/[\\/]/).filter(Boolean).pop() || path,
        sessionCount,
        archivedAt,
      }
    })
    return entries.sort((a, b) => b.archivedAt - a.archivedAt)
  })

  const currentMessages = computed(() =>
    currentSession.value?.messages || []
  )

  const currentTeamContext = computed(() => currentSession.value?.teamContext || null)

  const currentViewedAgentTaskId = computed(() => currentSession.value?.viewingAgentTaskId)

  const viewedTeammate = computed(() => {
    const taskId = currentViewedAgentTaskId.value
    if (!taskId) return null
    return currentTeamContext.value?.teammates[taskId] || null
  })

  const displayMessages = computed(() => {
    const session = currentSession.value
    const teammateId = session?.viewingAgentTaskId
    if (!session || !teammateId) return session?.messages || []
    return session.teammateTranscripts?.[teammateId] || []
  })

  const isViewingTeammate = computed(() => !!currentSession.value?.viewingAgentTaskId)

  const workingDirectory = computed(() =>
    currentSession.value?.workingDirectory || currentProjectRoot.value || ''
  )

  // ── By-id selectors（供分屏多 pane 场景按 sessionId 直接读取，不依赖全局 current）──
  // 这些函数都是「响应式安全」的：内部读取 sessions.value，包在 computed 里使用即可。
  function getSession(sessionId: string | null | undefined): Session | null {
    if (!sessionId) return null
    return sessions.value.find(s => s.id === sessionId) || null
  }

  function getSessionMessages(sessionId: string | null | undefined): Message[] {
    return getSession(sessionId)?.messages || []
  }

  /** 等价于 displayMessages，但作用于任意 sessionId（包括队友转录回退） */
  function getDisplayMessages(sessionId: string | null | undefined): Message[] {
    const s = getSession(sessionId)
    if (!s) return []
    const teammateId = s.viewingAgentTaskId
    if (!teammateId) return s.messages || []
    return s.teammateTranscripts?.[teammateId] || []
  }

  function getWorkingDirectory(sessionId: string | null | undefined): string {
    return getSession(sessionId)?.workingDirectory || currentProjectRoot.value || ''
  }

  /**
   * 会话的工作目录只在它还是空会话时可换。引擎的 JSONL 按项目目录存放
   * （~/.claude/projects/&lt;sanitized-cwd&gt;/&lt;sessionId&gt;.jsonl），一旦有过消息，
   * 历史记录就落在旧项目目录下，换目录等于把会话挪到引擎找不到的项目里 —— 丢上下文。
   * 尚未创建会话（sid 为空或查不到）算可换：那就是新会话。
   */
  function canSwitchWorkingDirectory(sessionId: string | null | undefined): boolean {
    const session = getSession(sessionId)
    if (!session) return true
    return session.messages.length === 0
  }

  function getTeamContext(sessionId: string | null | undefined) {
    return getSession(sessionId)?.teamContext || null
  }

  function getViewedAgentTaskId(sessionId: string | null | undefined): string | undefined {
    return getSession(sessionId)?.viewingAgentTaskId
  }

  function getViewedTeammate(sessionId: string | null | undefined) {
    const taskId = getViewedAgentTaskId(sessionId)
    if (!taskId) return null
    return getTeamContext(sessionId)?.teammates[taskId] || null
  }

  function getIsViewingTeammate(sessionId: string | null | undefined): boolean {
    return !!getViewedAgentTaskId(sessionId)
  }

  const allProjects = computed(() => {
    const projectSet = new Set<string>()
    for (const session of sessions.value) {
      if (session.workingDirectory) {
        projectSet.add(session.workingDirectory)
      }
    }
    for (const project of projects.value) {
      projectSet.add(project)
    }
    return Array.from(projectSet)
  })

  function getCurrentConfig() {
    return settingsStore.config
  }

  // 节流持久化
  let _saveTimer: ReturnType<typeof setTimeout> | null = null
  let _saveTimerDueAt = 0
  let _saveScheduled = false
  let _saveTrailing = false
  let _lastSaveAt = 0
  // 流式响应期间（text_delta/thinking_delta）会频繁调用 saveToStorage，
  // 每次 saveSessionsToStorage 都会同步遍历所有会话+消息、JSON.stringify、
  // 压缩并 localStorage.setItem（同步阻塞主线程）。
  // 600ms 节流在长会话中仍会导致明显卡顿，提升到 2000ms 可将写入频率降低 3 倍。
  const SAVE_INTERVAL_MS = 2000
  /** 回合/流式事件（sink.persist）触发的后台落盘间隔：合并成批，不在事件风暴中抢占主线程。 */
  const BACKGROUND_SAVE_INTERVAL_MS = 5_000
  /** 后台落盘的延迟上限：自适应间隔只防连续长保存饿死渲染，不该把回合态推迟到几十秒。 */
  const BACKGROUND_SAVE_MAX_INTERVAL_MS = 10_000
  const MAX_SAVE_INTERVAL_MS = 30_000
  /** 单次落盘耗时达到该阈值即自适应拉长间隔，避免长保存首尾相接把主线程钉死（饿死渲染 → UI 冻结）。 */
  const SLOW_SAVE_MS = 250
  let _saveIntervalMs = SAVE_INTERVAL_MS

  function nowMs(): number {
    return typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now()
  }

  function runSave(trigger: string) {
    const startedAt = nowMs()
    let ok = false
    try {
      ok = saveSessionsToStorage(sessions.value)
    } finally {
      const cost = nowMs() - startedAt
      if (cost >= SLOW_SAVE_MS) {
        const next = Math.min(MAX_SAVE_INTERVAL_MS, Math.max(SAVE_INTERVAL_MS, Math.ceil(cost * 3)))
        if (next > _saveIntervalMs) _saveIntervalMs = next
        const activeCount = sessions.value.filter(
          s => s.processStatus === 'active' || s.processStatus === 'starting',
        ).length
        logger.warn('ChatStore', `slow persistence save | trigger=${trigger} | cost=${Math.round(cost)}ms | nextInterval=${_saveIntervalMs}ms | sessions=${sessions.value.length} | active=${activeCount} | ok=${ok}`, {
          costMs: Math.round(cost),
          nextIntervalMs: _saveIntervalMs,
          activeCount,
        })
      } else if (cost < 80 && _saveIntervalMs > SAVE_INTERVAL_MS) {
        _saveIntervalMs = Math.max(SAVE_INTERVAL_MS, Math.floor(_saveIntervalMs / 2))
      }
    }
  }

  /**
   * 流式正文更新（updateMessage）的落盘延迟。
   *
   * text_delta 每 50ms 合并一次，每次都触发全量会话序列化（深拷贝 + JSON.stringify
   * + localStorage.setItem）。会话总量到几十 MB 时，这条路径是渲染线程上最稳定的
   * 卡顿来源。正文不是必须实时持久化的数据：轮次收口、切会话、退出都会 flush，
   * 中途崩溃最多丢最后 30s 的流式文本。
   */
  const DEFERRED_SAVE_MS = 30_000
  let _deferredSaveTimer: ReturnType<typeof setTimeout> | null = null

  function clearDeferredSave() {
    if (_deferredSaveTimer) {
      clearTimeout(_deferredSaveTimer)
      _deferredSaveTimer = null
    }
  }

  function clearSaveTimer() {
    if (_saveTimer) {
      clearTimeout(_saveTimer)
      _saveTimer = null
    }
    _saveTimerDueAt = 0
  }

  function scheduleDeferredSave() {
    if (_deferredSaveTimer) return
    _deferredSaveTimer = setTimeout(() => {
      _deferredSaveTimer = null
      if (_saveScheduled) return
      _lastSaveAt = Date.now()
      runSave('deferred')
    }, DEFERRED_SAVE_MS)
  }

  function flushSaveNow() {
    clearSaveTimer()
    _saveScheduled = false
    _saveTrailing = false
    clearDeferredSave()
    _lastSaveAt = Date.now()
    runSave('flush')
  }

  function scheduleTrailingSave(wait: number) {
    _saveTrailing = true
    const dueAt = Date.now() + wait
    if (_saveTimer) {
      // 已排的后台落盘等待更长时，前景操作触发的更早落盘要能把它提前
      if (dueAt >= _saveTimerDueAt) return
      clearTimeout(_saveTimer)
      _saveTimer = null
    }
    _saveScheduled = true
    _saveTimerDueAt = dueAt
    _saveTimer = setTimeout(() => {
      _saveTimer = null
      _saveTimerDueAt = 0
      _saveScheduled = false
      if (!_saveTrailing) return
      _saveTrailing = false
      _lastSaveAt = Date.now()
      runSave('trailing')
    }, wait)
  }

  function saveToStorage(options?: { background?: boolean }) {
    clearDeferredSave()
    const now = Date.now()
    const elapsed = now - _lastSaveAt
    // 后台路径（turn sink 事件）不做同步前导落盘，统一进定时器合批执行，
    // 让当前事件循环先把流式更新/交互渲染让出去。
    if (!options?.background && elapsed >= _saveIntervalMs && !_saveScheduled) {
      _lastSaveAt = now
      runSave('sync')
      return
    }
    const interval = options?.background
      ? Math.min(BACKGROUND_SAVE_MAX_INTERVAL_MS, Math.max(_saveIntervalMs, BACKGROUND_SAVE_INTERVAL_MS))
      : _saveIntervalMs
    scheduleTrailingSave(Math.max(0, interval - elapsed))
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', flushSaveNow)
  }

  function saveProjects() {
    saveProjectsToStorage(projects.value)
  }

  /**
   * Rebuild missing sidebar entries from Claude's durable JSONL history.
   * The renderer list lives in localStorage, which can be reset by an
   * uninstall/reinstall even though ~/.claude/projects is still present.
   */
  async function recoverSessionsFromHistory(): Promise<number> {
    const listAllSessions = api.claudeCode?.listAllSessions
    if (!listAllSessions) return 0

    try {
      const history = await listAllSessions() as HistorySessionSummary[]
      if (!Array.isArray(history) || history.length === 0) return 0

      const historyById = new Map<string, HistorySessionSummary>()
      for (const entry of history) {
        if (!entry?.sessionId) continue
        const existing = historyById.get(entry.sessionId)
        if (!existing || (entry.lastMessageTimestamp ?? 0) > (existing.lastMessageTimestamp ?? 0)) {
          historyById.set(entry.sessionId, entry)
        }
      }

      const knownIds = new Set(sessions.value.map(session => session.id))
      let recovered = 0
      let backfilled = false

      // 已存在的行按历史源补归属：旧记录可能缺 engineType（左栏会当成“未知引擎”），
      // 也可能是修复前以普通聊天身份建出来的 Super Agent Router/Worker 会话 ——
      // 那两类不该出现在左栏，认出来就地改回，不等用户点开 Super Agent 页才生效。
      for (const session of sessions.value) {
        const entry = historyById.get(session.id)
        if (!entry) continue
        // 历史清单来自引擎转录目录：命中的会话都有 JSONL 真相源，打标后落盘
        // 走转录瘦身（老会话可能没有 engineSessionId，但转录按会话 id 存在）。
        session.transcriptBacked = true
        transcriptConfirmedIds.add(session.id)
        if (!session.engineType && entry.engineType) {
          session.engineType = entry.engineType
          if (entry.engineSessionId) session.engineSessionId = entry.engineSessionId
          backfilled = true
        }
        if (entry.sessionType && session.sessionType !== entry.sessionType) {
          session.sessionType = entry.sessionType
          backfilled = true
        }
      }

      for (const entry of historyById.values()) {
        const id = entry.sessionId!
        if (knownIds.has(id) || deletedSessionIds.has(id)) continue

        const lastMessageAt = entry.lastMessageTimestamp
          || (entry.metadata?.timestamps?.lastMessageAt
            ? Date.parse(entry.metadata.timestamps.lastMessageAt)
            : undefined)
        const createdAt = entry.metadata?.timestamps?.createdAt
          ? Date.parse(entry.metadata.timestamps.createdAt)
          : undefined
        const timestamp = Number.isFinite(lastMessageAt) ? lastMessageAt! : Date.now()
        const title = entry.title || entry.metadata?.customTitle || entry.firstUserMessage || `Chat ${id.slice(0, 8)}`
        // JSONL 里的 cwd 可能带有重复反斜杠等历史坏格式（如 `D:\\AI\SpaceCode`），
        // 不归一化会导致侧边栏出现重复项目组且"打开文件夹"失败
        const projectPath = entry.projectPath ? normalizeAbsolutePath(entry.projectPath) : undefined

        sessions.value.push({
          id,
          title,
          messages: [],
          createdAt: Number.isFinite(createdAt) ? createdAt! : timestamp,
          updatedAt: timestamp,
          workingDirectory: projectPath,
          // 恢复出的条目必须带上引擎归属；否则打开 pi 历史会被全局引擎
          // （通常是 claude-code）接管，续聊接不到原来的 pi 会话文件。
          engineType: entry.engineType,
          engineSessionId: entry.engineSessionId,
          // 从转录目录恢复出的条目天然有 JSONL 真相源
          transcriptBacked: true,
          processStatus: 'none',
          isTabOpen: false,
          lastActivityAt: timestamp,
          mode: 'code',
          // 恢复出来的 Super Agent 会话从建出来那刻就不属于侧边栏；不带归属
          // 等于把刚修好的泄漏从这里重新灌回去。
          sessionType: entry.sessionType,
        })
        knownIds.add(id)
        transcriptConfirmedIds.add(id)
        recovered++

        if (projectPath && !projects.value.includes(projectPath)) {
          projects.value.push(projectPath)
        }
      }

      if (recovered > 0 || backfilled) {
        sessions.value.sort((a, b) => b.updatedAt - a.updatedAt)
        saveSessionsToStorage(sessions.value)
        if (recovered > 0) saveProjects()
      }
      return recovered
    } catch (error) {
      logger.warn('ChatStore', 'Failed to recover sessions from Claude history', { error: String(error) })
      return 0
    }
  }

  // 注意：不使用 deep watch 监听 sessions 变化来触发持久化。
  // deep watch 会在每次响应式变化时深度遍历整个 sessions 树（所有会话的所有消息的所有属性），
  // 在流式响应期间（每秒数十次 delta），这会导致 O(n×m) 的遍历开销，严重卡死 UI。
  // 所有修改 sessions 的方法（addMessage、updateMessage、handleResult 等）都已显式调用 saveToStorage，
  // 因此这个 deep watch 是冗余的，移除它可消除流式期间最大的性能瓶颈。

  function addProject(projectPath: string) {
    const normalized = normalizeAbsolutePath(projectPath)
    if (!projects.value.includes(normalized)) {
      projects.value.push(normalized)
      saveProjects()
    }
    currentProjectRoot.value = normalized
  }

  function removeProject(projectPath: string) {
    const index = projects.value.indexOf(projectPath)
    if (index > -1) {
      projects.value.splice(index, 1)
      saveProjects()
    }
    if (currentProjectRoot.value === projectPath) {
      currentProjectRoot.value = ''
    }
  }

  /**
   * 切换「当前项目指针」。空会话跟着指针走：主聊天页与「+」工作区选择器读的是会话快照
   * （workingDirectory computed 优先取快照），指针换了而快照不动，新设的工作目录
   * 就在这两处“看不见”。
   * 两道闸门：canSwitchWorkingDirectory 挡住本地已有消息的会话；engineSessionId 挡住
   * 从引擎 JSONL 恢复但尚未 hydrate 的会话 —— 那种会话本地 messages 恒为空，
   * 历史却已经落在旧项目目录下，换目录等于 --resume 找不到历史。
   */
  function switchProject(projectPath: string) {
    const next = projectPath ? normalizeAbsolutePath(projectPath) : projectPath
    currentProjectRoot.value = next
    // 项目组头部的「+」和标题点击都只改这个指针；输入框底部工具栏、文件树、SCM
    // 读的是 appStore.projectRoot，指针换了但全局根目录不动，新会话会显示上一个
    // 项目的目录。
    appStore.setProjectRoot(next)
    if (!next) return

    const session = getSession(currentSessionId.value)
    if (!session || session.engineSessionId) return
    if (!canSwitchWorkingDirectory(session.id)) return

    if (session.workingDirectory === next) return

    session.workingDirectory = next
    saveToStorage()
  }

  function createSession(
    title = 'New Chat',
    workingDirectory?: string,
    sessionId?: string,
    options?: { ephemeral?: boolean; activate?: boolean; sessionType?: SessionType },
  ): Session {
    const id = sessionId || createUuid()
    // 显式恢复历史会话时清掉删除墓碑；随机 id 不可能命中。
    if (sessionId) forgetDeletedSession(sessionId)
    // activate=false 供侧边任务使用：主会话必须保持 current，否则新建侧边任务
    // 会把中间区域切走并清掉主会话的 turn checkpoints
    const activate = options?.activate !== false

    const session: Session = {
      id,
      title,
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      workingDirectory: workingDirectory || currentProjectRoot.value || undefined,
      processStatus: 'none',
      isTabOpen: true,
      lastActivityAt: Date.now(),
      mode: appStore.mode,
      // 只有升级后的新建入口（无历史 id、非临时会话）才参与首消息路由；
      // 遗留会话没有这个标记，拦截逻辑不得追溯改变它们的行为。
      workRoutable: appStore.mode === 'work' && !sessionId && !options?.ephemeral ? true : undefined,
      agent: currentAgent.value || undefined,
      ephemeral: options?.ephemeral || undefined,
      sessionType: options?.sessionType,
    }
    sessions.value.unshift(session)
    if (activate) {
      // 新建并切走也属于「切换会话」：中止旧会话的在途路由，卡片留在原会话。
      abortRoutingBeforeSwitch(session.id)
      currentSessionId.value = session.id
      clearTurnCheckpoints()
    }
    // 新建的会话没有 JSONL 历史，标记为已 hydrate 避免无意义的恢复尝试
    hydratedSessionIds.add(session.id)
    saveToStorage()
    traceEvent({
      sessionId: session.id,
      actor: 'system',
      type: sessionId ? 'session_restored' : 'session_created',
      status: 'completed',
      title: sessionId ? 'Chat session restored from history' : 'Chat session created',
      metadata: { title: session.title, workingDirectory: session.workingDirectory },
    })
    return session
  }

  /**
   * 把流水线阶段会话挂成只读镜像：会话只存在于内存，引擎由主进程流水线持有。
   * 消息只在首次挂载时灌入转录快照，之后由 turn store 的持久订阅按同一 sessionId
   * 实时追加 —— 轮询不会覆盖已经流式写入的内容。
   */
  function attachObservedSession(input: {
    sessionId: string
    title: string
    engineType?: SessionEngineType
    model?: string
    messages: Message[]
    running?: boolean
  }): Session | null {
    const existing = sessions.value.find(s => s.id === input.sessionId)
    // 同 id 的真实会话不归观察面板管：宁可只读旧内容，也不把它变成临时镜像。
    if (existing && !existing.observedSession) return existing

    const session = existing ?? createSession(
      input.title,
      undefined,
      input.sessionId,
      { ephemeral: true, activate: false },
    )
    session.ephemeral = true
    session.observedSession = true
    if (input.engineType) session.engineType = input.engineType
    if (input.model) session.model = input.model
    if (session.messages.length === 0 && input.messages.length > 0) {
      session.messages = input.messages
    } else if (input.messages.length > session.messages.length) {
      session.messages.push(...input.messages.slice(session.messages.length))
    }
    session.processStatus = input.running ? 'active' : 'idle'
    session.lastActivityAt = Date.now()
    return session
  }

  /** 释放观察镜像：只摘本地条目，绝不停引擎（那个会话属于流水线）。 */
  function detachObservedSession(sessionId: string): void {
    const index = sessions.value.findIndex(s => s.id === sessionId)
    if (index < 0) return
    const removed = sessions.value[index]
    if (!removed?.observedSession) return
    sessions.value.splice(index, 1)
    hydratedSessionIds.delete(sessionId)
    needsHydrationIds.delete(sessionId)
    hydrationPinCounts.delete(sessionId)
    hydrationAccessAt.delete(sessionId)
    clearDraft(sessionId)
    if (currentSessionId.value === sessionId) {
      currentSessionId.value = normalSessions.value.find(s => !s.ephemeral)?.id || null
    }
    saveToStorage()
  }

  // initClaudeCodeSession 的 per-session single-flight：预热与首条消息并发时共享同一次
  // 初始化，防止两侧各拉一个引擎进程（double-spawn / --session-id already in use）。
  const initInFlight = new Map<string, Promise<void>>()

  async function initClaudeCodeSession(
    sessionId: string,
    overrides?: { systemPrompt?: string; agent?: string; cwd?: string },
    opts?: { warmup?: boolean },
  ): Promise<void> {
    const inFlight = initInFlight.get(sessionId)
    if (inFlight) {
      await inFlight.catch(() => {})
      // 在飞那次可能带着不同的 overrides / 目的；它此刻已收口（map 在 promise 链内部
      // 清理），重走一遍自身逻辑 —— 通常直接命中「已在运行」早退。
      return initClaudeCodeSession(sessionId, overrides, opts)
    }
    const p = doInitClaudeCodeSession(sessionId, overrides, opts).finally(() => {
      if (initInFlight.get(sessionId) === p) initInFlight.delete(sessionId)
    })
    initInFlight.set(sessionId, p)
    return p
  }

  async function doInitClaudeCodeSession(
    sessionId: string,
    overrides?: { systemPrompt?: string; agent?: string; cwd?: string },
    opts?: { warmup?: boolean },
  ): Promise<void> {
    const claudeCode = api.claudeCode
    if (!claudeCode) {
      logger.warn('ChatStore', `initClaudeCodeSession: claudeCode API not available`)
      return
    }

    const session = sessions.value.find(s => s.id === sessionId)
    if (!session) {
      logger.warn('ChatStore', `initClaudeCodeSession: session not found | id=${sessionId.slice(0, 8)}`)
      return
    }

    // 启动参数只认本会话的 agent；全局 currentAgent 只负责给新会话播种 (#57)。
    // 显式传了 agent（含空串 = 清空）时即使会话已在运行也先记账，供切会话/重启回读。
    const agentOverride = overrides?.agent
    const hasAgentOverride = agentOverride !== undefined
    const desiredAgent = hasAgentOverride ? agentOverride : session.agent
    if (hasAgentOverride) {
      if (desiredAgent) session.agent = desiredAgent
      else delete session.agent
      saveToStorage()
    }
    const appliedAgent = desiredAgent || undefined

    // systemPrompt 同口径：显式 overrides 优先（设计会话等既有调用方），否则用
    // 会话记录上自带的（PA-08 队友 DM：队友指令由 ensureDmSession 刷新，
    // 指令变更经 startupFingerprint 漂移检测在下一次 spawn 生效）。
    const resolvedSystemPrompt = overrides?.systemPrompt ?? session.systemPrompt

    // 会话自己的引擎优先：历史 pi 会话不能因为全局引擎被切回 Claude 就用错引擎。
    // 全局设置只负责给「还没有 engineType 的新会话」播种，与 Session.agent 同口径。
    const desiredEngine = session.engineType ?? settingsStore.engineType
    const desiredEngineSource = session.engineSource ?? settingsStore.engineSource
    const status = await claudeCode.getSessionStatus(sessionId)
    // 引擎只在 spawn 那一刻认工作目录：进程起来之后再改会话记录，它收不到。
    // 记录与进程实际目录一旦不一致（新建会话时指针漂移、切项目、恢复历史），
    // 必须在这里对账 —— 否则接下来的工具会一直读写旧项目，界面却写着新项目。
    // 只认「用户选过 / 本次显式指定」的目录：currentProjectRoot 只是指针，兜底算出的
    // 目录（api.getCwd()、'/'）不参与对账，也不回写进记录（与下方 cwd 兜底链同口径）。
    const intendedCwd = normalizeAbsolutePath(overrides?.cwd || session.workingDirectory || '')
    const engineCwd = typeof status?.cwd === 'string' ? normalizeAbsolutePath(status.cwd) : ''
    const cwdDrifted = !!intendedCwd && !!engineCwd && !pathsEqual(intendedCwd, engineCwd)
    if (status?.isRunning) {
      const currentEngine = session.engineType
      const currentEngineSource = session.engineSource
      const engineChanged = currentEngine && currentEngine !== desiredEngine
      const engineSourceChanged = currentEngineSource && currentEngineSource !== desiredEngineSource
      const configuredConnection = settingsStore.config
      // Older persisted sessions have no connection snapshot; restart once so
      // they cannot continue using an engine started with a different provider.
      const providerChanged = !session.provider || session.provider !== configuredConnection.provider
      const baseUrlChanged = (session.baseUrl || '') !== (configuredConnection.baseUrl || '')
      // systemPrompt / agent 只在 startSession 时下发、凭据只在 spawn 时注入环境变量，
      // 运行中的进程收不到更新，只能重启（带 resume 恢复历史）。代理模式例外：引擎侧
      // 只拿占位 Key，真实 Key 属于本地代理，保存设置时由 reconcileProxyWithSettings
      // 对齐；代理不可用的兜底回落到真实 Key，那条路径不在本票范围（见代理不自愈缺陷）。
      const desiredStartup = {
        systemPrompt: resolvedSystemPrompt,
        agent: desiredAgent,
        apiKey: configuredConnection.apiKey,
        usesProxy: configuredConnection.provider !== 'anthropic',
        // 队友 DM 的能力白名单与 systemPrompt 同口径：只在 spawn 时经 CLI 参数下发。
        skills: session.skills,
        mcpServers: session.mcpServers,
        // 队友工具面（#160）：只有 teammateDm 会话注入，随 spawn 冻结；
        // 会话类型变化（理论上不会）也会触发一次重启对齐。
        teamAgentTeammateId: session.sessionType === 'teammateDm' ? session.dmTeammateId : undefined,
      }
      // 换目录能不能安全重起，只看进程有没有真正跑过用户消息：预热进程的转录
      // 还是空的，换个目录重起不丢东西；调用方显式指定了 cwd 也一样 —— 那是它
      // 自己已经承担了「旧目录的历史带不过去」的判断（见 useDesignSession）。
      // 跑过回合的会话转录落在旧项目目录下，--resume 在新目录找不到它 ——
      // 那种情况记录服从引擎，不再硬搬，界面据此显示引擎的真实目录。
      let cwdRestart = false
      if (cwdDrifted) {
        if (opts?.warmup) {
          // 预热只做顺势拉起，对账留给真正发送时。
          logger.info('ChatStore', `initClaudeCodeSession: warmup skipped, running session is in another cwd (${engineCwd} → ${intendedCwd}) | id=${sessionId.slice(0, 8)}`)
          return
        }
        if (status.warmed === true || overrides?.cwd) {
          cwdRestart = true
          logger.info('ChatStore', `initClaudeCodeSession: running session is in another cwd (${engineCwd} → ${intendedCwd}), restarting | id=${sessionId.slice(0, 8)}`)
        } else {
          logger.warn('ChatStore', `initClaudeCodeSession: running session has history in another cwd (${engineCwd} ≠ ${intendedCwd}), aligning the record to the engine | id=${sessionId.slice(0, 8)}`)
          session.workingDirectory = engineCwd
          saveToStorage()
        }
      }
      const restartReasons = [
        engineChanged ? `engine(${currentEngine}→${desiredEngine})` : '',
        engineSourceChanged ? `engineSource(${currentEngineSource}→${desiredEngineSource})` : '',
        providerChanged ? 'provider' : '',
        baseUrlChanged ? 'baseUrl' : '',
        cwdRestart ? `cwd(${engineCwd}→${intendedCwd})` : '',
        ...diffStartupConfig(session.startupFingerprint, desiredStartup),
      ].filter(Boolean)
      if (restartReasons.length > 0) {
        if (opts?.warmup) {
          // 预热只做「顺势拉起」：绝不因配置漂移停掉一个正在运行的会话 ——
          // 那是对账行为，留给用户真正发送时发生。
          logger.info('ChatStore', `initClaudeCodeSession: warmup skipped, running session has config drift (${restartReasons.join(', ')}) | id=${sessionId.slice(0, 8)}`)
          return
        }
        logger.info('ChatStore', `initClaudeCodeSession: startup config changed (${restartReasons.join(', ')}), restarting | id=${sessionId.slice(0, 8)}`)
        const resumeId = (status.engineSessionId as string) || session.engineSessionId
        try {
          await claudeCode.stop(sessionId)
        } catch (e) {
          logger.warn('ChatStore', `initClaudeCodeSession: stop failed before engine switch | id=${sessionId.slice(0, 8)}`, { error: String(e) })
        }
        // 换目录时不能带旧目录的 resume id：CLI 按 cwd 找项目目录，新目录下没有那份转录。
        session._resumeSessionId = cwdRestart ? undefined : (resumeId || undefined)
      } else {
        logger.info('ChatStore', `initClaudeCodeSession: session already running | id=${sessionId.slice(0, 8)}`)
        // 进程已在运行 = 引擎侧有转录真相源：打标让落盘走转录瘦身，
        // 避免运行中的大会话每次保存都全量深拷贝/序列化。
        if (!session.transcriptBacked) {
          session.transcriptBacked = true
          saveToStorage()
        }
        // 已在运行的会话：若后端模式与用户偏好不一致，则下发用户偏好
        await syncPermissionMode(sessionId, status, 'initClaudeCodeSession')
        return
      }
    }

    try {
      const config = settingsStore.config
      // 归一化后同时用于 spawn cwd 与会话记录：两侧必须是同一个字符串，
      // 否则引擎按 raw cwd 建项目目录、历史记录却按另一种写法找。
      const cwd = normalizeAbsolutePath(
        overrides?.cwd || session.workingDirectory || currentProjectRoot.value || await api.getCwd() || '/'
      )

      // ★ 模型别名解析：将实际模型名映射为 claude-code 的 haiku/sonnet/opus 别名。
      // 引擎的 --model 参数和 set_model control_request 都通过别名解析机制
      // （parseUserSpecifiedModel → getDefaultHaikuModel/getDefaultSonnetModel/
      // getDefaultOpusModel）读取 ANTHROPIC_DEFAULT_*_MODEL 环境变量，路由到
      // 用户配置的实际模型。直接传实际模型名会绕过此机制。
      // _overrideModelForNextInit 已经是别名（由 ChatPanel.handleModelChange 传入）。
      // config.model 是 sonnetModel 的实际值（如 deepseek-v4-pro），需要映射回 'sonnet'。
      // _pendingModelChoice 是无会话时暂存的输入框选择（sendMessage 刚新建了会话）。
      // settingsStore.lastSelectedModel 是跨重启持久化的输入框最近选择，
      // 优先级低于显式会话模型，但高于默认的 sonnet 槽位（config.model）。
      const selectedModel = session.model || _pendingModelChoice || settingsStore.lastSelectedModel || config.model
      const effectiveModel = _overrideModelForNextInit ?? resolveModelAliasFromConfig(selectedModel)

      // modelContextWindows 以实际模型名（如 kimi-k3）为键，而 effectiveModel 是别名。
      // sessionProcess 用 config.model 查 [1m] 后缀与 CLAUDE_CODE_AUTO_COMPACT_WINDOW，
      // 别名查不到会导致槽位模型的自定义上下文窗口不生效。这里为别名补一份同值键。
      const modelContextWindowsForEngine: Record<string, number> = { ...settingsStore.contextWindowOverrides }
      const actualModel = actualModelForAlias(effectiveModel)
      if (effectiveModel && actualModel && modelContextWindowsForEngine[actualModel] !== undefined) {
        modelContextWindowsForEngine[effectiveModel] = modelContextWindowsForEngine[actualModel]
      }

      // 最大输出 token 同理：以实际模型名为键，为引擎别名补一份同值键
      const modelMaxOutputTokensForEngine: Record<string, number> = { ...settingsStore.modelMaxOutputTokens }
      if (effectiveModel && actualModel && modelMaxOutputTokensForEngine[actualModel] !== undefined) {
        modelMaxOutputTokensForEngine[effectiveModel] = modelMaxOutputTokensForEngine[actualModel]
      }

      session.processStatus = 'starting'
      saveToStorage()

      // 延迟导入获取本会话的权限模式
      const { usePermissionPolicyStore } = await import('./permissionPolicy')
      const policyStore = usePermissionPolicyStore()

      logger.info('ChatStore', `initClaudeCodeSession: starting session | id=${sessionId.slice(0, 8)} | engine=${desiredEngine} | cwd=${cwd} | provider=${config.provider} | model=${effectiveModel} | baseUrl=${config.baseUrl || '(empty)'} | apiKey=${config.apiKey ? '***set' : '(empty)'} | agent=${appliedAgent || '(none)'}`)
      traceEvent({
        sessionId,
        actor: 'system',
        type: 'engine_session_start',
        status: 'started',
        title: 'Starting engine session',
        metadata: {
          cwd,
          engineType: desiredEngine,
          provider: config.provider,
          model: effectiveModel,
          baseUrl: config.baseUrl || '',
          agent: appliedAgent || '',
        },
      })

      await claudeCode.startSession(sessionId, {
        cwd,
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
        provider: config.provider,
        model: effectiveModel,
        // Anthropic 直连要靠 spawn env 的槽位变量解析 haiku/sonnet/opus 别名；
        // OAuth 登录没有槽位（null），交给 CLI 内置默认。只挑模型字段，别把
        // baseUrl/apiKey 一起带过 IPC。
        modelSlots: toModelSlots(getActiveProviderSlotConfig()),
        effortLevel: session.reasoningEffort ?? config.effortLevel,
        permissionMode: policyStore.getPermissionMode(sessionId),
        agent: appliedAgent,
        thinkingEnabled: settingsStore.thinkingEnabled,
        engineType: desiredEngine,
        engineSource: settingsStore.engineSource,
        installedCliPath: settingsStore.installedCliPath ?? undefined,
        resumeSessionId: session._resumeSessionId,
        sideTaskSourceSessionId: session._sideTaskSourceSessionId,
        sideTaskSourceEngine: session._sideTaskSourceEngine,
        systemPrompt: resolvedSystemPrompt,
        // 队友 DM 的能力白名单（PA-08）：MCP 按清单裁剪 --mcp-config 注入；
        // 技能白名单映射为 Skill(<name>) deny 规则。非队友会话两项皆
        // undefined（不裁剪）；pi 引擎不消费这两项（见 EngineSessionConfig 注释）。
        // 同上：session 是 Vue 响应式 Proxy，数组本身也不是结构化可克隆对象
        mcpServers: session.mcpServers ? [...session.mcpServers] : undefined,
        // 队友工具面（#160）：只在 teammateDm 会话注入以该队友身份的团队工具；
        // 普通编码会话保持 undefined，工具列表里不会出现 send_message / list_agents。
        teamAgentTeammateId: session.sessionType === 'teammateDm' ? session.dmTeammateId : undefined,
        disallowedTools: session.skills !== undefined
          && getEngineDescriptor(desiredEngine).supportsDisallowedTools
          ? await resolveDisallowedSkillRules(session.skills, cwd)
          : undefined,
        // 展开为普通对象，避免 Vue 响应式 Proxy 无法通过 Electron IPC 结构化克隆
        modelContextWindows: modelContextWindowsForEngine,
        modelMaxOutputTokens: modelMaxOutputTokensForEngine,
        // pi 的 compat provider 要靠这份清单把可切换的模型一次登记进 models.json
        selectableModels: selectableModelIdsForSession(session, effectiveModel),
        rtkEnabled: settingsStore.rtkEnabled,
        // 预热拉起标记：主进程池据此做「从未使用过的预热进程」空闲回收
        warmed: opts?.warmup || undefined,
      })

      delete session._resumeSessionId
      // 侧边任务继承来源是一次性的：快照已在本次 startSession 里压好，
      // 之后的重启（换引擎/换模型）靠 --resume 的历史续聊，不重复注入
      delete session._sideTaskSourceSessionId
      delete session._sideTaskSourceEngine

      // 「我把参数发下去了」不等于「引擎按它跑了」：agent 落到没有，凭引擎回报的状态对账 (#46)。
      let agentVerdict: Record<string, unknown> | null = null
      try {
        agentVerdict = await claudeCode.getSessionStatus(sessionId)
      } catch {
        agentVerdict = null
      }
      applyAgentVerdict(session, sessionId, agentVerdict, appliedAgent)

      session.engineType = desiredEngine
      session.engineSource = settingsStore.engineSource
      session.provider = config.provider
      session.baseUrl = config.baseUrl || ''
      // 引擎已成功拉起：此后转录落在引擎侧，落盘只需保留前端 metadata 与尾部正文。
      // 运行中新建的会话此前没有打标（hydratedSessionIds 又挡住了 hydrate 补标），
      // 导致并行会话流式期间每次保存都把整段消息体重新深拷贝 + 序列化 + 压缩，
      // 三个并行任务即可把渲染主线程钉死在连续保存里（UI 完全冻结）。
      session.transcriptBacked = true
      // cwd 不在启动配置对账范围内，调用方（设计切换工作目录）只能显式传 overrides.cwd。
      // 而 init 的 cwd 兜底链、selectSession 恢复项目根、JSONL 历史与产物扫描都以
      // session.workingDirectory 为准 —— 引擎起来后必须把它对齐到实际 cwd，
      // 否则下一次不带 cwd 的 init（换模型、崩溃自动重启、重启恢复）会把引擎拉回旧目录。
      // 兜底链算出的 cwd（api.getCwd() / '/'）不回写：那是进程工作目录而非用户选择。
      if (overrides?.cwd) session.workingDirectory = cwd
      session.startupFingerprint = buildStartupFingerprint({
        systemPrompt: resolvedSystemPrompt,
        agent: appliedAgent,
        apiKey: config.apiKey,
        usesProxy: config.provider !== 'anthropic',
        skills: session.skills,
        mcpServers: session.mcpServers,
        teamAgentTeammateId: session.sessionType === 'teammateDm' ? session.dmTeammateId : undefined,
      })
      // 无会话时暂存的模型选择在此落地为新会话的默认模型，
      // 后续 init 不再依赖暂存值；跨重启持久化的 lastSelectedModel 同理
      if (!session.model) {
        const landedModel = _pendingModelChoice || settingsStore.lastSelectedModel
        if (landedModel) session.model = landedModel
      }
      _pendingModelChoice = undefined
      // CLI 进程启动成功后会话处于等待输入状态，标记为 idle 而非 starting，
      // 避免新创建的助手会话在用户尚未发送消息时一直显示转圈。
      session.processStatus = 'idle'
      saveToStorage()

      logger.info('ChatStore', `initClaudeCodeSession: session started successfully | id=${sessionId.slice(0, 8)}`)
      traceEvent({
        sessionId,
        actor: 'system',
        type: 'engine_session_start',
        status: 'completed',
        title: 'Engine session started',
      })

    } catch (error) {
      if (opts?.warmup) {
        // 预热是后台动作：失败只记日志，不弹错误打扰用户；真正的错误
        // 留给首次发送的完整 init 暴露。
        logger.warn('ChatStore', `initClaudeCodeSession: warmup failed | id=${sessionId.slice(0, 8)}`, { error: String(error) })
        traceEvent({
          sessionId,
          actor: 'system',
          type: 'engine_session_start',
          status: 'failed',
          title: 'Engine warmup failed',
          error: { message: String(error) },
        })
        session.processStatus = 'exited'
        saveToStorage()
        return
      }
      const classified = errorHandler.handleError(error, {
        sessionId,
        provider: settingsStore.config.provider,
        model: settingsStore.config.model,
        baseUrl: settingsStore.config.baseUrl,
        phase: 'init',
      })
      logger.error('ChatStore', `initClaudeCodeSession: failed to start session | id=${sessionId.slice(0, 8)}`, { error: String(error), category: classified.category })
      traceEvent({
        sessionId,
        actor: 'system',
        type: 'engine_session_start',
        status: 'failed',
        title: 'Engine session failed to start',
        error: { message: classified.technicalDetail },
      })
      session.processStatus = 'exited'
      saveToStorage()
    }
  }

  /**
   * 预热会话的引擎进程：后台拉起 CLI（含 MCP 握手），让首条消息省掉冷启动等待。
   *
   * 复用 initClaudeCodeSession 的完整路径 —— provider/baseUrl/startupFingerprint 全部
   * 写齐，之后的发送会命中「已在运行且配置一致」早退，预热才不白做。约束：
   * - 只对 claude-code 引擎预热（本项优化针对它的 spawn→init 冷启动）；
   * - 等待 settings hydration 完成，避免用半截配置起进程（发送时会判定漂移直接重启）；
   * - 已在运行的会话不碰（warmup 模式下 init 也绝不触发重启）；
   * - 主进程池在长时间没有用户消息时会挂起回收预热进程（config.warmed）；
   * - 整体 best-effort：任何失败（含非桌面环境下 api 不完整）只记日志，绝不冒泡。
   */
  async function warmupSession(sessionId: string): Promise<void> {
    try {
      const session = sessions.value.find(s => s.id === sessionId)
      if (!session) return
      if (session.ephemeral) return
      const claudeCode = api.claudeCode
      if (!claudeCode) return
      const desiredEngine = session.engineType ?? settingsStore.engineType
      if (!getEngineDescriptor(desiredEngine).supportsWarmup) return

      // gui-settings.json / .env 是异步读入的：等 settingsReady 再取指纹
      if (!settingsStore.settingsReady) {
        await new Promise<void>(resolve => {
          const stop = watch(() => settingsStore.settingsReady, ready => {
            if (ready) {
              stop()
              resolve()
            }
          })
        })
      }

      const status = await Promise.resolve(
        typeof claudeCode.getSessionStatus === 'function' ? claudeCode.getSessionStatus(sessionId) : null,
      ).catch(() => null)
      if (status?.isRunning) {
        logger.info('ChatStore', `warmupSession: session already running, nothing to warm | id=${sessionId.slice(0, 8)}`)
        return
      }
      logger.info('ChatStore', `warmupSession: prewarming engine | id=${sessionId.slice(0, 8)}`)
      await initClaudeCodeSession(sessionId, undefined, { warmup: true })
    } catch (e) {
      // 预热是后台动作，失败绝不打扰用户；真正的错误留给首次发送的完整 init 暴露
      logger.warn('ChatStore', `warmupSession: aborted | id=${sessionId.slice(0, 8)}`, { error: String(e) })
    }
  }


  function addMessage(message: Omit<Message, 'id' | 'timestamp'> & { id?: string }, targetSessionId?: string): Message {
    const sid = targetSessionId || currentSessionId.value
    if (!sid) {
      createSession()
    }

    const sessionId = sid || currentSessionId.value!
    const newMessage: Message = {
      ...message,
      id: message.id || createUuid(),
      timestamp: Date.now()
    }

    const session = sessions.value.find(s => s.id === sessionId)
    if (session) {
      const existingIndex = session.messages.findIndex(m => m.id === newMessage.id)
      if (existingIndex >= 0) {
        session.messages[existingIndex] = newMessage
      } else {
        session.messages.push(newMessage)
      }

      // 限制单会话内存中的消息数量，防止长时间运行任务导致消息无限堆积 → OOM
      // 从头部移除最旧的消息（保留最近的消息，确保 retryLastMessage 能找到最后一条用户消息）。
      // 转录型会话的完整历史由 hydration 从 JSONL 全量重建，渲染窗口化 + 落盘瘦身
      // 已各自兜底；这里若按 500 裁剪，会把恢复出来的首条用户消息等历史整段丢掉。
      const hasTranscriptSource = session.transcriptBacked === true || !!session.engineSessionId
      if (!hasTranscriptSource && session.messages.length > MAX_MESSAGES_PER_SESSION) {
        const removeCount = session.messages.length - MAX_MESSAGES_PER_SESSION
        session.messages.splice(0, removeCount)
      }

      // 归档会话又收到用户消息 = 它重新活跃了，必须回到侧栏，
      // 否则用户会在一个看不见的会话里继续对话。
      if (session.archived && newMessage.role === 'user') {
        session.archived = false
        session.archivedAt = undefined
      }

      session.updatedAt = Date.now()
      session.lastActivityAt = Date.now()

      for (const toolCall of newMessage.toolCalls || []) {
        recordAgentToolCall(session, toolCall, toolCall.status === 'completed' ? 'completed' : toolCall.status === 'error' ? 'failed' : 'running')
      }

      // 首条用户消息给会话起名，但只在标题还是占位值时生效 ——
      // 侧边任务 / 定时任务 / 手机端都带着明确标题进来，覆盖掉就把用途冲掉了。
      if (session.messages.length === 1 && newMessage.role === 'user' && PLACEHOLDER_SESSION_TITLES.has(session.title)) {
        const newTitle = newMessage.content.slice(0, 50) + (newMessage.content.length > 50 ? '...' : '')
        session.title = newTitle
        if (settingsStore.aiSessionTitleEnabled) {
          void applyAiSessionTitle(session.id, newMessage.content, newTitle)
        }
      }
      saveToStorage()
    }

    return newMessage
  }

  function renameSession(sessionId: string, newTitle: string): boolean {
    const session = sessions.value.find(s => s.id === sessionId)
    if (!session) return false
    session.title = newTitle
    saveToStorage()
    window.dispatchEvent(new CustomEvent('session-updated'))
    return true
  }

  /**
   * AI 标题是异步补写：截取名先落地保证即时反馈，结果回来后只在标题仍等于那次截取名
   * 时才替换 —— 期间用户手动改名或会话被删除，都意味着不该覆盖。
   */
  async function applyAiSessionTitle(sessionId: string, userMessage: string, truncatedTitle: string) {
    if (aiTitlePendingSessions.has(sessionId)) return
    aiTitlePendingSessions.add(sessionId)
    try {
      const isZh = i18n.global.locale.value === 'zh-CN'
      const title = await generateSessionTitle(userMessage, isZh)
      if (!title) return
      const session = sessions.value.find(s => s.id === sessionId)
      if (session && session.title === truncatedTitle) {
        renameSession(sessionId, title)
      }
    } catch (err) {
      console.warn('[chatSession] AI session title failed:', err)
    } finally {
      aiTitlePendingSessions.delete(sessionId)
    }
  }

  function updateMessage(messageId: string, updates: Partial<Message>, targetSessionId?: string) {
    const sid = targetSessionId || currentSessionId.value
    const session = sessions.value.find(s => s.id === sid)
    if (session) {
      const msg = session.messages.find(m => m.id === messageId)
      if (msg) {
        // 直接修改属性，不创建新数组。
        // 流式期间每个 text_delta 都会调用 updateMessage，
        // 使用 spread + slice 创建新数组会导致 O(n) 复制 + 触发下游所有 computed 重建。
        // Vue 3 的 reactive 代理会正确追踪属性修改，下游组件通过属性访问建立响应式依赖。
        Object.assign(msg, updates)
        // 正文流式更新走 30s 延迟落盘；轮次收口 / 退出时由 flushSaveNow 兜底。
        scheduleDeferredSave()
      }
    }
  }

  function updateToolCall(messageId: string, toolCallId: string, status: ToolCall['status']) {
    const sid = currentSessionId.value
    const session = sessions.value.find(s => s.id === sid)
    if (!session) return

    const primary = session.messages.find(m => m.id === messageId)
    const tc = primary?.toolCalls?.find(t => t.id === toolCallId)
    if (tc) {
      tc.status = status
      saveToStorage()
      return
    }

    for (const message of session.messages) {
      const fallback = message.toolCalls?.find(t => t.id === toolCallId)
      if (fallback) {
        fallback.status = status
        saveToStorage()
        return
      }
    }
  }

  // ── SessionSink 写回 seam（Turn store 消费，任务 1 骨架；任务 3 补契约测试）──
  // 与上方 updateToolCall 同体，但 sessionId 显式传入，供多 pane 并发场景按 sessionId 定位。
  function updateToolCallForSession(sessionId: string, messageId: string, toolCallId: string, status: ToolCall['status']) {
    const session = sessions.value.find(s => s.id === sessionId)
    if (!session) return
    const primary = session.messages.find(m => m.id === messageId)
    const tc = primary?.toolCalls?.find(t => t.id === toolCallId)
    if (tc) { tc.status = status; saveToStorage(); return }
    for (const message of session.messages) {
      const fallback = message.toolCalls?.find(t => t.id === toolCallId)
      if (fallback) { fallback.status = status; saveToStorage(); return }
    }
  }
  // sink.persist 的实现：当前持久化无 per-session 粒度（saveToStorage 落全量），保留 sessionId 参数为任务 3 的细粒度持久化预留 seam。
  // 回合事件（多会话并行流式）走后台合批，不触发同步前导落盘。
  function saveToStorageForSession(_sessionId: string) { saveToStorage({ background: true }) }
  // ↑ 持久化仍是全量 save：saveSessionsToStorage 内部已改为按会话分片
  // stringify（见 sessionPersistence.buildCachedStoragePayload），prepare 的
  // 18ms + 分片 stringify 在 226 会话实测 <40ms，不值得为省它引入脏集合
  // 与「直改 session 字段绕过 store」类 bug 的回归面。
  function ensureSession(
    sessionId: string,
    hint?: {
      title?: string
      projectPath?: string
      activate?: boolean
      sessionType?: SessionType
    },
  ): Session {
    const existing = sessions.value.find(s => s.id === sessionId)
    // 已存在的行也要认账：Super Agent 早于本次修复建出来的行没有类型，
    // 不补就会一直留在侧边栏里。归属只会收紧，不会把普通聊天改没。
    if (existing) {
      if (hint?.sessionType && existing.sessionType !== hint.sessionType) {
        existing.sessionType = hint.sessionType
        saveToStorage()
      }
      return existing
    }
    return createSession(hint?.title || 'New Chat', hint?.projectPath, sessionId, {
      activate: hint?.activate !== false,
      sessionType: hint?.sessionType,
    })
  }


  async function selectSession(sessionId: string) {
    // 切换会话中止在途路由：候选卡留在原会话原位等待点选，返回后仍可继续。
    abortRoutingBeforeSwitch(sessionId)
    currentSessionId.value = sessionId
    touchHydrationAccess(sessionId)
    // 切换完成后（等旧视图先卸载）再收敛掉不再钉住的已水合会话
    setTimeout(() => evictHydratedSessions(), 0)

    const session = sessions.value.find(s => s.id === sessionId)
    if (session?.workingDirectory) {
      currentProjectRoot.value = session.workingDirectory
    }

    // 懒加载：首次切换到该会话时从 JSONL 恢复完整历史 + 图片附件。
    // 跳过正在 streaming 的会话，避免覆盖流式写入的最新消息。
    // 跳过 turn 进行中的会话（processStatus starting/active）——此时引擎侧 JSONL
    // 可能尚未写入刚发送的用户消息，hydrate 回写会整体覆盖 messages 数组，
    // 把刚发送的气泡抹掉（遗留会话表现为"发送的消息变成了历史旧消息"）。
    if (
      session &&
      !hydratedSessionIds.has(sessionId) &&
      !isSessionLoading(sessionId) &&
      session.processStatus !== 'starting' &&
      session.processStatus !== 'active'
    ) {
      void hydrateSingleSession(sessionId)
    }

    clearTurnCheckpoints()

    const claudeCode = api.claudeCode
    if (claudeCode) {
      try {
        const statusPromise = claudeCode.getSessionStatus(sessionId)
        const timeoutPromise = new Promise<null>((_, reject) =>
          setTimeout(() => reject(new Error('timeout')), 2000)
        )
        const status = await Promise.race([statusPromise, timeoutPromise]).catch(() => null)

        if (status?.isRunning) {
          await syncPermissionMode(sessionId, status, 'selectSession')
        }
      } catch {
        // 忽略：保留用户偏好不变
      }
    }

    void loadTurnCheckpoints(sessionId, undefined, true)
  }

  async function activateSession(sessionId: string): Promise<void> {
    const session = sessions.value.find(s => s.id === sessionId)
    if (!session) return

    // 与 selectSession 同一口径：切走即中止在途路由，候选卡留在原会话。
    abortRoutingBeforeSwitch(sessionId)
    currentSessionId.value = sessionId
    if (session.workingDirectory) {
      currentProjectRoot.value = session.workingDirectory
    }

    clearTurnCheckpoints()

    if (session.processStatus === 'suspended') {
      const claudeCode = api.claudeCode
      if (claudeCode) {
        const desiredEngine = session.engineType ?? settingsStore.engineType
        const desiredEngineSource = session.engineSource ?? settingsStore.engineSource
        const engineChanged = session.engineType && session.engineType !== desiredEngine
        const engineSourceChanged = getEngineDescriptor(desiredEngine).hasEngineSource
          && session.engineSource
          && session.engineSource !== desiredEngineSource
        if (engineChanged || engineSourceChanged) {
          logger.info('ChatStore', `activateSession: suspended session uses engine=${session.engineType}/${session.engineSource}, current=${desiredEngine}/${desiredEngineSource} — restarting fresh | id=${sessionId.slice(0, 8)}`)
          try {
            await claudeCode.stop(sessionId)
          } catch {}
          session.processStatus = 'none'
          saveToStorage()
          if (session.messages.length > 0) {
            await initClaudeCodeSession(sessionId)
          }
          return
        }

        try {
          session.processStatus = 'starting'
          saveToStorage()
          await claudeCode.resumeSession(sessionId)
          session.processStatus = 'active'
          saveToStorage()
          const status = await claudeCode.getSessionStatus(sessionId)
          await syncPermissionMode(sessionId, status, 'activateSession')
          // resume 重拼过命令行，agent 的账必须跟着重对一次 (#46)
          applyAgentVerdict(session, sessionId, status as Record<string, unknown> | null)
        } catch (error) {
          console.error('[ChatStore] Failed to resume session:', error)
          session.processStatus = 'exited'
          saveToStorage()
        }
      }
    } else if ((session.processStatus === 'none' || session.processStatus === 'exited') && session.messages.length > 0) {
      await initClaudeCodeSession(sessionId)
    }

    void loadTurnCheckpoints(sessionId, undefined, true)
  }

  function deactivateSession(sessionId: string): void {
    const session = sessions.value.find(s => s.id === sessionId)
    if (session) {
      session.isTabOpen = false
      saveToStorage()
    }
  }

  /**
   * 归档：把会话移出侧栏，索引、消息与草稿全部保留 —— 这是导航动作，不是删除。
   * 刻意不停引擎：正在跑的任务归档后照常跑完，取消归档就能回到原处。
   */
  function archiveSession(sessionId: string): boolean {
    const session = sessions.value.find(s => s.id === sessionId)
    if (!session || session.archived) return false
    session.archived = true
    session.archivedAt = Date.now()
    session.isTabOpen = false
    if (currentSessionId.value === sessionId) {
      currentSessionId.value = normalSessions.value.find(s => !s.ephemeral)?.id || null
    }
    saveToStorage()
    return true
  }

  /** 取消归档。不动 updatedAt，会话回到归档前的新鲜度位置而不是窜到列表顶部。 */
  function unarchiveSession(sessionId: string): boolean {
    const session = sessions.value.find(s => s.id === sessionId)
    if (!session || !session.archived) return false
    session.archived = false
    session.archivedAt = undefined
    saveToStorage()
    return true
  }

  /**
   * 工作区归档：整组移出侧栏，会话本身不动 —— 与会话归档同哲学，导航而非删除。
   * 刻意不停引擎：正在跑的任务照常跑完，取消归档就能回到原处。
   */
  function archiveWorkspace(projectPath: string): boolean {
    const normalized = normalizeAbsolutePath(projectPath)
    if (!normalized || isWorkspaceArchived(normalized)) return false
    archivedWorkspaces.value[normalized] = Date.now()
    saveArchivedWorkspaces()
    if (currentProjectRoot.value === normalized) {
      currentProjectRoot.value = ''
    }
    const current = getSession(currentSessionId.value)
    if (current && isWorkspaceArchived(current.workingDirectory)) {
      currentSessionId.value = normalSessions.value.find(s => !s.ephemeral)?.id || null
    }
    return true
  }

  /** 取消归档工作区。会话原样回到侧栏，新鲜度位置不变。 */
  function unarchiveWorkspace(projectPath: string): boolean {
    const normalized = normalizeAbsolutePath(projectPath).toLowerCase()
    const key = Object.keys(archivedWorkspaces.value).find(k => k.toLowerCase() === normalized)
    if (!key) return false
    delete archivedWorkspaces.value[key]
    saveArchivedWorkspaces()
    return true
  }

  /** 永久删除工作区：删其全部会话（跳过只读镜像）、移除项目、清归档标记。 */
  async function deleteWorkspace(projectPath: string): Promise<void> {
    const key = normalizeAbsolutePath(projectPath).toLowerCase()
    const doomed = sessions.value.filter(s =>
      !s.observedSession
      && normalizeAbsolutePath(s.workingDirectory || '').toLowerCase() === key,
    )
    for (const session of doomed) {
      await deleteSession(session.id)
    }
    removeProject(normalizeAbsolutePath(projectPath))
    unarchiveWorkspace(projectPath)
  }

  /** 按设置的阈值自动归档；返回本次归档条数。阈值为 0（禁用）时是空操作。 */
  function runAutoArchive(): number {
    const ids = collectAutoArchiveIds(sessions.value, settingsStore.archiveAfterDays)
      .filter(id => !isWorkspaceArchived(getSession(id)?.workingDirectory))
    if (ids.length === 0) return 0
    for (const id of ids) archiveSession(id)
    return ids.length
  }

  async function deleteSession(sessionId: string) {
    const claudeCode = api.claudeCode
    if (claudeCode) {
      try {
        await claudeCode.stop(sessionId)
      } catch {}
    }
    const index = sessions.value.findIndex(s => s.id === sessionId)
    if (index > -1) {
      const removed = sessions.value[index]
      // #167：删除队友规范 DM 时丢弃在途记忆整理，并让 review 游标跳过被清掉的历史。
      if (
        removed?.sessionType === 'teammateDm'
        && removed.dmTeammateId
        && !removed.dmTopic
        && !removed.dmChannelId
      ) {
        void agentMemoryApi.chatCleared(removed.dmTeammateId).catch(() => {})
      }
      sessions.value.splice(index, 1)
      if (!removed?.ephemeral) rememberDeletedSession(sessionId)
      if (currentSessionId.value === sessionId) {
        currentSessionId.value = normalSessions.value[0]?.id || null
        // 删掉当前会话后，「新对话」跟着指针走（createSession 读 currentProjectRoot）。
        // 指针留在被删会话的目录上，下一次「新对话」就会在用户看着的另一个项目里
        // 悄悄跑起来 —— 与 selectSession 同口径，落到接棒会话的目录。
        const next = getSession(currentSessionId.value)
        if (next?.workingDirectory) {
          currentProjectRoot.value = next.workingDirectory
          appStore.setProjectRoot(next.workingDirectory)
        }
      }
      hydratedSessionIds.delete(sessionId)
      needsHydrationIds.delete(sessionId)
      transcriptConfirmedIds.delete(sessionId)
      hydrationPinCounts.delete(sessionId)
      hydrationAccessAt.delete(sessionId)
      clearSessionToolUseMappings(sessionId)
      clearDraft(sessionId)
      clearWorkRouting(sessionId)
      if (getNewChatDraft()?.ownerSessionId === sessionId) {
        clearNewChatDraft()
      }
      saveToStorage()
    }
  }


  function migrateOldData() {
    try {
      const oldKeys = Object.keys(localStorage).filter(k => k.startsWith('chat_sessions_'))
      if (oldKeys.length > 0 && sessions.value.length === 0) {
        for (const key of oldKeys) {
          try {
            const oldSessions = JSON.parse(localStorage.getItem(key) || '[]')
            sessions.value = [...sessions.value, ...oldSessions]
            localStorage.removeItem(key)
          } catch {}
        }
      }
    } catch {}
  }


  /**
   * 按引擎解析要交给 config.model 的值：claude-code 把实际模型名映射回别名
   * (haiku/sonnet/opus)，pi 保留真名。规则见 src/utils/engineModel，与定时任务同源。
   *
   * claude-code 的 --model 参数和 set_model control_request 都靠别名解析机制
   * （parseUserSpecifiedModel → getDefault*Model）读 ANTHROPIC_DEFAULT_*_MODEL
   * 环境变量路由到用户配置的实际模型；直接传实际模型名会绕过此机制。
   */
  function resolveModelAliasFromConfig(modelValue: string | undefined): string | undefined {
    if (!modelValue) return undefined
    return resolveModelAliasForEngine(modelValue, getActiveProviderSlotConfig(), settingsStore.engineType)
  }

  /** 当前 authMethod 对应的 haiku/sonnet/opus 槽位配置 */
  function getActiveProviderSlotConfig(): { haikuModel: string; sonnetModel: string; opusModel: string } | null {
    switch (settingsStore.authMethod) {
      case 'anthropic_compatible':
        return settingsStore.anthropicConfig
      case 'openai_compatible':
        return settingsStore.openaiConfig
      case 'gemini_api':
        return settingsStore.geminiConfig
    }
    return null
  }

  /**
   * resolveModelAliasFromConfig 的逆映射：别名 → 当前 provider 槽位的实际模型名。
   * 用于以实际模型名为键的查找（如 modelContextWindows）；非别名入参返回 undefined。
   */
  function actualModelForAlias(alias: string | undefined): string | undefined {
    if (!alias) return undefined
    const providerConfig = getActiveProviderSlotConfig()
    if (!providerConfig) return undefined
    if (alias === 'haiku') return providerConfig.haikuModel || undefined
    if (alias === 'sonnet') return providerConfig.sonnetModel || undefined
    if (alias === 'opus') return providerConfig.opusModel || undefined
    return undefined
  }

  /**
   * 这条会话在输入框里能被选中的模型真实 id。
   *
   * pi 的 compat provider 只认 spawn 前写进 models.json 的那份清单，而 `set_model`
   * 没有重读文件的命令 —— 清单里没有的模型换不过去。所以这里必须按「界面上给不给选」
   * 算，而不是按当前用的是哪个模型算：三个槽位 + 本会话已选的 + 跨重启记住的最近选择。
   * claude-code 传的是别名（它自己按槽位路由），只有 pi 会读这个字段。
   */
  function selectableModelIdsForSession(session: Session | undefined, effectiveModel?: string): string[] {
    const slots = getActiveProviderSlotConfig()
    const ids = [
      slots?.haikuModel,
      slots?.sonnetModel,
      slots?.opusModel,
      session?.model,
      settingsStore.lastSelectedModel,
      effectiveModel,
    ]
    return [...new Set(ids.filter((m): m is string => typeof m === 'string' && m.trim() !== ''))]
  }

  /** Temporary model override for the next initClaudeCodeSession call.
   *  Set by switchModel() to pass the user's chosen model (from the input-box
   *  dropdown) to the engine via --model CLI flag, instead of always using
   *  settingsStore.config.model (which is always sonnetModel).
   *  Cleared after initClaudeCodeSession completes.
   */
  let _overrideModelForNextInit: string | undefined

  /** 用户在无会话状态下的模型选择（输入框下拉）。
   *  switchModel() 在 currentSessionId 为空时无处写入 session.model，
   *  若不暂存，sendMessage 新建的会话会回退到 config.model（恒为
   *  sonnet 槽位），表现为"输入框切换模型不生效"。
   *  由 initClaudeCodeSession 消费并写入新会话的 session.model。
   */
  let _pendingModelChoice: string | undefined

  async function switchModel(model: string, displayModel?: string, options?: { skipSetModel?: boolean }): Promise<'now' | 'next-turn'> {
    const sid = currentSessionId.value

    // 记录用户选择的模型（显示名）到 session，供 UI 面板使用
    const dm = displayModel ?? model
    // ★ 持久化到 settings：无会话时（桌面启动态）没有 session.model 可写，
    // 内存中的 _pendingModelChoice 在 GUI 重启后会丢失，导致模型回退到
    // sonnet 槽位（config.model）。这里跨重启记住用户的最近选择。
    settingsStore.lastSelectedModel = dm
    settingsStore.saveSettings()
    if (!sid) {
      _pendingModelChoice = dm
      logger.info('ChatStore', `switchModel: no active session, stashing model choice | model=${dm}`)
      return 'now'
    }
    _pendingModelChoice = undefined
    const session = sessions.value.find(s => s.id === sid)
    if (session) {
      session.model = dm
      // 用户手动选模型即以用户为准：撤掉失败切换的「切回主模型」账，
      // 否则下一次发送会自作主张切回一个用户已经放弃的模型。
      session.modelFailover = undefined
      saveToStorage()
    }

    const claudeCode = api.claudeCode
    if (!claudeCode) return 'now'
    const status = await claudeCode.getSessionStatus(sid)
    if (status?.isRunning && !options?.skipSetModel) {
      // ★ 在线换模型：Claude 走 set_model 控制请求，pi 走 set_model RPC，都不用重启会话
      try {
        await claudeCode.setModel(sid, model)
        logger.info('ChatStore', `switchModel: setModel control_request sent | id=${sid.slice(0, 8)} | model=${model}`)
        return 'now'
      } catch (error) {
        logger.warn('ChatStore', `switchModel: setModel failed, falling back to restart | id=${sid.slice(0, 8)}`, { error: String(error) })
        // setModel 失败，回退到重启会话
        return restartSessionWithModel(sid, model, status)
      }
    }
    // 引擎未运行（或 skipSetModel）：重启会话时使用用户选择的模型
    return restartSessionWithModel(sid, model, status)
  }

  /**
   * 靠重启把模型选择落到引擎上。
   *
   * 这一轮正在生成时不杀进程：stop 会连这次的输出和在飞工具一起丢掉，而用户只是
   * 在旁边换了个下拉框。那种情况下选择已经记在 session.model / lastSelectedModel 上，
   * 重开该会话即生效 —— 并且要明说这次没落到引擎上，静默不管用是另一半问题。
   *
   * @returns now = 已经按新模型把会话拉起来了；next-turn = 本轮没动，重开该会话才生效。
   */
  async function restartSessionWithModel(
    sid: string,
    model: string,
    status: { isRunning?: boolean; status?: string } | null,
  ): Promise<'now' | 'next-turn'> {
    if (status?.isRunning && status.status === 'active') {
      logger.info('ChatStore', `switchModel: turn in flight, session kept alive | id=${sid.slice(0, 8)} | model=${model}`)
      pushModelNotice('chatInput.modelSwitchFailed')
      return 'next-turn'
    }
    const claudeCode = api.claudeCode
    if (status?.isRunning && claudeCode) {
      await claudeCode.stop(sid)
    }
    // ★ 临时覆盖 config.model，使 initClaudeCodeSession 使用用户选择的模型
    // 而非 settingsStore.config.model（总是 sonnetModel）
    _overrideModelForNextInit = model
    try {
      await initClaudeCodeSession(sid)
    } finally {
      _overrideModelForNextInit = undefined
    }
    return 'now'
  }

  function pushModelNotice(messageKey: string): void {
    errorHandler.pushToast({
      id: createUuid(),
      category: ErrorCategory.CONFIG_ERROR,
      title: i18n.global.t('chatInput.model'),
      message: i18n.global.t(messageKey),
      autoDismiss: true,
      dismissAfter: 6000,
      createdAt: Date.now(),
    })
  }



  // ── 装配：各域 slice ─────────────────────────────────────────────
  // 依赖显式注入；slice 之间不互相 import，跨域调用留在本装配层。
  // 装配点放在底部：此处所有状态与函数声明都已就位，函数体内的引用按调用时求值。

  const {
    recordTeammateMessage, recordSubagentMessage, handleTaskNotification,
    markSubagentRunningByTaskId,
    viewTeammateTranscript, backToLeaderView,
  } = createTeammateSlice({ sessions, currentSession, saveToStorage })

  const {
    turnCheckpoints, isLoadingTurnCards, turnCardsError, rewindingTurnId, turnChangeCards,
    loadTurnCheckpoints, undoTurn, clearTurnCheckpoints,
    rewindState, pendingInputText,
    setShowRewindDialog, setRewindSelectedMessage, setRewindSelectedOption, setRewindSummarizeFeedback,
    resetRewindState, setRewindError, setShowCodeConfirm, setFilesToRewind, setPendingInputText,
    clearPendingInputText, loadFilesToRewind, rewindSession, summarizeTurn,
  } = createRewindSlice({
    sessions, currentSessionId, currentMessages, workingDirectory, saveToStorage, logger,
  })

  const {
    currentAgent, availableAgents, loadAgents, switchAgent, applyAgentVerdict,
  } = createAgentsSlice({
    sessions, currentSessionId, currentProjectRoot, workingDirectory,
    settingsStore, initClaudeCodeSession, saveToStorage, logger,
  })

  const {
    startWorkAssistantSession, markAssistantWelcomeStarted, reselectWorkAssistant, switchWorkAssistant,
  } = createWorkAssistantSlice({
    appStore, createSession, getSession, currentSession, canSwitchWorkingDirectory, saveToStorage,
  })

  const {
    shouldRouteWorkFirstMessage, getPendingWorkRouting, beginWorkRouting, setWorkRoutingCandidates,
    abortWorkRouting, abortRoutingBeforeSwitch, completeWorkRouting, completeGeneralWorkRouting,
    clearWorkRouting, tryLockWorkRoutingCompletion, unlockWorkRoutingCompletion,
    routingGalleryTarget, setRoutingGalleryTarget,
  } = createWorkRoutingSlice({
    currentSessionId, getSession, saveToStorage, switchWorkAssistant,
    isRouterEnabled: () => settingsStore.routerConfig.enabled,
  })

  const {
    sessionStash, stashPrompt, getStash, clearStash, hasStash,
    saveDraft, getDraft, clearDraft,
    newChatDraft, setNewChatDraft, getNewChatDraft, clearNewChatDraft,
    diffPanelTrigger, triggerDiffPanel,
    sessionLoadingStates, setSessionLoading, isSessionLoading, isLoading, getIsLoading,
  } = createPromptStateSlice({ currentSessionId })

  sessions.value.forEach(s => {
    if (s.processStatus !== 'none' && s.processStatus !== 'exited') {
      s.processStatus = 'none'
    }
  })

  migrateOldData()

  return {
    sessions,
    currentSessionId,
    currentSession,
    normalSessions,
    archivedSessions,
    currentMessages,
    displayMessages,
    currentTeamContext,
    currentViewedAgentTaskId,
    viewedTeammate,
    isViewingTeammate,
    workingDirectory,
    // By-id selectors（分屏多 pane 用）
    getSession,
    getSessionMessages,
    getDisplayMessages,
    pinHydrationSession,
    unpinHydrationSession,
    getWorkingDirectory,
    canSwitchWorkingDirectory,
    getTeamContext,
    getViewedAgentTaskId,
    getViewedTeammate,
    getIsViewingTeammate,
    projects,
    allProjects,
    currentProjectRoot,
    currentAgent,
    availableAgents,
    createSession,
    refreshSessionHistory,
    attachObservedSession,
    detachObservedSession,
    initClaudeCodeSession,
    warmupSession,
    addMessage,
    renameSession,
    updateMessage,
    updateToolCall,
    // SessionSink seam（Turn store 消费）
    updateToolCallForSession,
    saveToStorageForSession,
    ensureSession,
    viewTeammateTranscript,
    backToLeaderView,
    recordTeammateMessage,
    recordSubagentMessage,
    handleTaskNotification,
    markSubagentRunningByTaskId,
    selectSession,
    activateSession,
    deactivateSession,
    archiveSession,
    unarchiveSession,
    runAutoArchive,
    archivedWorkspaces,
    archivedWorkspaceList,
    isWorkspaceArchived,
    archiveWorkspace,
    unarchiveWorkspace,
    deleteWorkspace,
    deleteSession,
    getCurrentConfig,
    saveToStorage,
    flushSaveNow,
    addProject,
    removeProject,
    switchProject,
    loadAgents,
    recoverSessionsFromHistory,
    switchAgent,
    switchModel,
    startWorkAssistantSession,
    markAssistantWelcomeStarted,
    reselectWorkAssistant,
    switchWorkAssistant,
    // Work Assistant Routing
    shouldRouteWorkFirstMessage,
    getPendingWorkRouting,
    beginWorkRouting,
    setWorkRoutingCandidates,
    abortWorkRouting,
    completeWorkRouting,
    completeGeneralWorkRouting,
    clearWorkRouting,
    tryLockWorkRoutingCompletion,
    unlockWorkRoutingCompletion,
    routingGalleryTarget,
    setRoutingGalleryTarget,
    // Turn Checkpoints
    turnCheckpoints,
    turnChangeCards,
    isLoadingTurnCards,
    turnCardsError,
    rewindingTurnId,
    loadTurnCheckpoints,
    undoTurn,
    clearTurnCheckpoints,
    // Rewind
    rewindState,
    pendingInputText,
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
    // 会话加载状态
    sessionLoadingStates,
    isSessionLoading,
    isLoading,
    getIsLoading,
    setSessionLoading,
    // Diff 面板触发
    diffPanelTrigger,
    triggerDiffPanel,
    // Prompt Stash
    sessionStash,
    stashPrompt,
    getStash,
    clearStash,
    hasStash,
    // Input drafts
    saveDraft,
    getDraft,
    clearDraft,
    newChatDraft,
    setNewChatDraft,
    getNewChatDraft,
    clearNewChatDraft,
    // Expose for sub-stores
    logger,
    traceEvent,
    updateTaskStateFromToolResult,
  }
})
