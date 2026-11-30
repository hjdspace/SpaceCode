import { ref } from 'vue'
import type { Ref, ComputedRef } from 'vue'
import type { Session, AgentInfo, SessionEngineType } from '@/types'
import { ErrorCategory } from '@/types'
import { i18n } from '@/i18n'
import { api } from '@/services/electronAPI'
import { errorHandler } from '@/services/errorHandler'
import { createUuid } from '@/utils/uuid'
import type { ChatSessionLogger } from './types'

export interface AgentsSliceDeps {
  sessions: Ref<Session[]>
  currentSessionId: Ref<string | null>
  currentProjectRoot: Ref<string>
  workingDirectory: ComputedRef<string>
  settingsStore: { engineType: SessionEngineType }
  initClaudeCodeSession: (sessionId: string) => Promise<void>
  saveToStorage: () => void
  logger: ChatSessionLogger
}

/**
 * Agent 选择/核验域：全局默认 agent 名单、启动期回执对账、切换 agent。
 */
export function createAgentsSlice(deps: AgentsSliceDeps) {
  const {
    sessions,
    currentSessionId,
    currentProjectRoot,
    workingDirectory,
    settingsStore,
    initClaudeCodeSession,
    saveToStorage,
    logger,
  } = deps

  /**
   * 全局默认 agent：只用于给「新建会话」播种，不代表任何已有会话的当前 agent。
   * 已有会话读 Session.agent —— 全局值若直接进徽章/启动参数，切会话就会把 A 的选择
   * 挂到没选过 agent 的 B 上 (#57)。
   */
  const currentAgent = ref<string>('')
  const availableAgents = ref<AgentInfo[]>([])

  /**
   * 名单来自磁盘，运行中新增、删除、禁用定义都会改变它。以前按 `engineType|cwd` 缓存，
   * 引擎/目录没变就永不重取 —— 用户在应用运行期间加一个 agent，下拉框要等重启或切工作区
   * 才看得见。扫描只是几个目录的 readdir/readFile，不值得为它保留一层会过期的缓存；
   * 只保留在途去重，避免同一瞬间的多次打开各打一遍 IPC。
   */
  let agentsLoadPromise: Promise<void> | null = null

  async function loadAgents(): Promise<void> {
    const claudeCode = api.claudeCode
    if (!claudeCode?.listAgents) return
    if (agentsLoadPromise) return agentsLoadPromise
    const cwd = workingDirectory.value || currentProjectRoot.value || undefined
    agentsLoadPromise = (async () => {
      try {
        // 引擎要带上：不传时 engineGateway 按 claude-code 兜底，Pi 会话的名单于是全是 Claude 的 (#46)。
        availableAgents.value = await claudeCode.listAgents(cwd, settingsStore.engineType) as typeof availableAgents.value
      } catch (error) {
        console.error('[ChatStore] Failed to load agents:', error)
      } finally {
        agentsLoadPromise = null
      }
    })()
    return agentsLoadPromise
  }

  /**
   * 引擎对「所选 agent 到底落到没有」的回执，是界面敢不敢说「正以该 agent 运行」的唯一凭据 (#46)。
   * 每次重拼过命令行之后都要对账：上一次 spawn 的结论不能替这一次说话。
   * status 为 null（读不到）时按「无从核验」处理 —— 进程已经起来了，不该因为一次状态读取把会话判死。
   */
  function applyAgentVerdict(
    session: Session,
    sessionId: string,
    status: Record<string, unknown> | null,
    attempted?: string,
  ): void {
    const applied = status?.agentApplied
    const extensionLoaded = status?.agentExtensionLoaded
    // 失败账只记本会话实际尝试过的 agent：读全局会把 A 的选择挂到 B 的头上 (#57)。
    const wanted = attempted || session.agent || ''

    session.agentUnapplied = applied === false ? (wanted || undefined) : undefined
    if (applied === false) {
      logger.warn('ChatStore', `agent not applied | id=${sessionId.slice(0, 8)} | agent=${wanted || '(none)'}`)
      pushAgentNotice('chatInput.agentNotApplied', wanted)
      return
    }
    // 人设注入成功了，但扩展没装上：会话「是这个 agent」却不「能委派」—— 同样是静默失效的一种 (#46)
    if (wanted && extensionLoaded === false) {
      logger.warn('ChatStore', `subagents extension not loaded | id=${sessionId.slice(0, 8)} | agent=${wanted}`)
      pushAgentNotice('chatInput.agentExtensionMissing', wanted)
    }
  }

  function pushAgentNotice(messageKey: string, agent: string): void {
    errorHandler.pushToast({
      id: createUuid(),
      category: ErrorCategory.CONFIG_ERROR,
      title: i18n.global.t('chatInput.agent'),
      message: i18n.global.t(messageKey, { agent }),
      autoDismiss: true,
      dismissAfter: 6000,
      createdAt: Date.now(),
    })
  }

  async function switchAgent(agentType: string, sessionId?: string) {
    const sid = sessionId || currentSessionId.value
    // 显式选择同时更新「新建会话的默认」；已有会话只认自己的 Session.agent。
    currentAgent.value = agentType
    const session = sid ? sessions.value.find(s => s.id === sid) : null
    if (session) {
      if (agentType) session.agent = agentType
      else delete session.agent
      saveToStorage()
    }
    const claudeCode = api.claudeCode
    if (claudeCode && sid) {
      const status = await claudeCode.getSessionStatus(sid)
      if (status?.isRunning) {
        await claudeCode.stop(sid)
        await initClaudeCodeSession(sid)
      }
    }
    console.log('[ChatStore] Agent switched to:', agentType || '(default)')
  }

  return {
    currentAgent,
    availableAgents,
    loadAgents,
    applyAgentVerdict,
    switchAgent,
  }
}

export type AgentsSlice = ReturnType<typeof createAgentsSlice>
