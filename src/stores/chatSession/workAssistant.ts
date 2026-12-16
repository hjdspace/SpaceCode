import type { ComputedRef } from 'vue'
import type { Session, Message } from '@/types'
import type { WorkAssistantBinding } from '@/types/workRouting'
import type { PermissionMode } from '@/shared/channels/claudeCode'
import { api } from '@/services/electronAPI'
import { normalizeAbsolutePath } from '@/utils/normalizePath'

/** assistant.permission 配置里合法的权限模式；越界值回落到 default。 */
const PERMISSION_MODES = ['default', 'plan', 'acceptEdits', 'bypassPermissions'] as const

function toPermissionMode(value: string): PermissionMode {
  return PERMISSION_MODES.find(mode => mode === value) ?? 'default'
}

export interface WorkAssistantSliceDeps {
  appStore: { workWorkspace?: string; projectRoot?: string }
  createSession: (title: string, workingDirectory?: string) => Session
  getSession: (sessionId: string | null | undefined) => Session | null
  currentSession: ComputedRef<Session | null>
  canSwitchWorkingDirectory: (sessionId: string | null | undefined) => boolean
  saveToStorage: () => void
}

/**
 * 办公助手绑定域：新建/改选/就地切换助手会话，含 officecli 技能可用性降级。
 */
export function createWorkAssistantSlice(deps: WorkAssistantSliceDeps) {
  const { appStore, createSession, getSession, currentSession, canSwitchWorkingDirectory, saveToStorage } = deps

  async function startWorkAssistantSession(
    assistant: WorkAssistantBinding,
    options?: { workingDirectory?: string },
  ): Promise<Session> {
    // 改选要把首条消息的附件路径原样带过去：新会话必须落在来源会话的目录，
    // 否则刚装好的项目技能与 @"绝对路径" 引用都指向另一个工作区。
    const cwd = options?.workingDirectory || appStore.workWorkspace || appStore.projectRoot || undefined

    // Phase 4: 技能可用性校验 + 降级回退
    let effectiveSkills = assistant.skills ? [...assistant.skills] : undefined
    if (assistant.skillRuntime === 'officecli' && effectiveSkills?.length) {
      let officeCliAvailable = false
      try {
        officeCliAvailable = await api.officecli.checkInstalled()
      } catch { /* ignore */ }

      if (!officeCliAvailable) {
        // 降级：officecli-* / morph-* → Node 等价技能
        const fallbackMap: Record<string, string> = {
          // 基础技能
          'officecli-pptx': 'pptx',
          'officecli-docx': 'docx',
          'officecli-xlsx': 'xlsx',
          // 场景层技能 → 对应的 Node 基础技能
          'officecli-academic-paper': 'docx',
          'officecli-data-dashboard': 'xlsx',
          'officecli-financial-model': 'xlsx',
          'officecli-pitch-deck': 'pptx',
          'officecli-word-form': 'docx',
          'morph-ppt': 'pptx',
          'morph-ppt-3d': 'pptx',
        }
        effectiveSkills = effectiveSkills.map(s => fallbackMap[s] || s)
        console.warn(`[ChatStore] OfficeCLI not available, falling back to Node skills for "${assistant.name}"`)
      }
    }

    try {
      await api.agents.install(assistant.name, 'global', cwd)
    } catch { /* already installed or unavailable */ }

    if (api.skills && cwd) {
      for (const skill of effectiveSkills || []) {
        try {
          await api.skills.installLocal(skill, 'project', cwd)
        } catch { /* already installed or unavailable */ }
      }
    }

    const session = createSession(assistant.name, cwd)
    session.assistantId = assistant.name
    // 助手是会话级绑定，不是全局默认：别再让下一个新会话继承助手名 (#57)。
    session.agent = assistant.name
    saveToStorage()

    // 助手自带的权限模式落在新会话自己身上（不再依赖 currentSessionId）。
    if (assistant.permission) {
      const { usePermissionPolicyStore } = await import('../permissionPolicy')
      const policyStore = usePermissionPolicyStore()
      await policyStore.setPermissionMode(session.id, toPermissionMode(assistant.permission))
    }

    // 不在此处立即展开 Artifacts 面板：用户尚未发送消息、LLM 尚未生成产物。
    // 改为在 ChatPanel.handleSend 中，用户首次发送消息时再展开。
    //
    // 也不在这里起 CLI 进程, 留到首次发送时由 turn store 兜底 initClaudeCodeSession.
    // 提前起进程会让控制请求抢在首条消息之前进入 CLI 的串行 stdin 循环, 用户消息只能
    // 排在它后面 —— 而 get_context_usage 这类请求可能占住循环好几分钟.
    return session
  }

  function markAssistantWelcomeStarted(sessionId: string): boolean {
    const session = getSession(sessionId)
    if (!session || session.assistantWelcomeStarted) return false
    session.assistantWelcomeStarted = true
    saveToStorage()
    return true
  }

  /**
   * 改选助手：带着原会话的首条用户输入新建会话，旧会话原样保留（PRD S4）。
   *
   * 人格/技能是 spawn 期注入的，热切换不存在；而且旧会话可能已经产出内容，
   * 就地换助手会把它们留在错误的人格下。新会话直接记 outcome='picked'：
   * 改选是手动决定，不得再触发路由。
   *
   * @returns 新会话与来源会话的首条用户消息（调用方负责重发）；来源不存在或未决策时返回 null。
   */
  async function reselectWorkAssistant(
    sourceSessionId: string,
    assistant: WorkAssistantBinding,
  ): Promise<{ session: Session; firstUserMessage: Message | null } | null> {
    const source = getSession(sourceSessionId)
    if (!source?.workRouting) return null
    const firstUserMessage = source.messages.find(message => message.role === 'user') ?? null
    const session = await startWorkAssistantSession(assistant, {
      workingDirectory: source.workingDirectory,
    })
    session.workRouting = {
      outcome: 'picked',
      assistant: assistant.name,
      at: Date.now(),
    }
    saveToStorage()
    return { session, firstUserMessage }
  }

  /**
   * 在当前空会话上切换 Work 助手（不新建会话）。
   * 用于输入框上方常用助手快捷选择场景：
   * 当前会话是空的 work 会话且未选助手时，直接绑定助手到当前会话。
   */
  async function switchWorkAssistant(assistant: WorkAssistantBinding, targetSessionId?: string): Promise<void> {
    const session = targetSessionId ? getSession(targetSessionId) : currentSession.value
    if (!session) return

    // 会话自己的目录优先：用户可能刚在侧栏「添加项目」选了新目录，产物区（workWorkspace）
    // 只是「以后新建会话」的默认值。让产物区盖掉已选目录，新项目就永远没有会话落进去，
    // 侧栏也就永远不出现该项目组。
    const cwd = session.workingDirectory || appStore.workWorkspace || appStore.projectRoot || undefined

    // 技能可用性校验 + 降级回退（与 startWorkAssistantSession 一致）
    let effectiveSkills = assistant.skills ? [...assistant.skills] : undefined
    if (assistant.skillRuntime === 'officecli' && effectiveSkills?.length) {
      let officeCliAvailable = false
      try {
        officeCliAvailable = await api.officecli.checkInstalled()
      } catch { /* ignore */ }

      if (!officeCliAvailable) {
        const fallbackMap: Record<string, string> = {
          'officecli-pptx': 'pptx',
          'officecli-docx': 'docx',
          'officecli-xlsx': 'xlsx',
          'officecli-academic-paper': 'docx',
          'officecli-data-dashboard': 'xlsx',
          'officecli-financial-model': 'xlsx',
          'officecli-pitch-deck': 'pptx',
          'officecli-word-form': 'docx',
          'morph-ppt': 'pptx',
          'morph-ppt-3d': 'pptx',
        }
        effectiveSkills = effectiveSkills.map(s => fallbackMap[s] || s)
        console.warn(`[ChatStore] OfficeCLI not available, falling back to Node skills for "${assistant.name}"`)
      }
    }

    try {
      await api.agents.install(assistant.name, 'global', cwd)
    } catch { /* already installed or unavailable */ }

    if (api.skills && cwd) {
      for (const skill of effectiveSkills || []) {
        try {
          await api.skills.installLocal(skill, 'project', cwd)
        } catch { /* already installed or unavailable */ }
      }
    }

    // 绑定助手到当前会话
    session.assistantId = assistant.name
    session.agent = assistant.name
    session.title = assistant.name
    // 上面的技能是按 cwd 装进产物区的，会话目录必须跟着走 —— 否则引擎仍在旧目录里
    // 找不到它们。只在会话仍可换目录时回写（调用方只在空会话上暴露换助手）。
    if (cwd && canSwitchWorkingDirectory(session.id)) {
      session.workingDirectory = normalizeAbsolutePath(cwd)
    }
    saveToStorage()

    // 换助手等于换 --agent, 旧进程必须停掉. 不再就地重启: 与
    // startWorkAssistantSession 一致, 留到首次发送时再起.
    const claudeCode = api.claudeCode
    if (claudeCode) {
      try {
        const status = await claudeCode.getSessionStatus(session.id)
        if (status?.isRunning) {
          await claudeCode.stop(session.id)
          session.processStatus = 'none'
        }
      } catch { /* ignore */ }
    }

    // 停掉进程之后再下发模式: 此时会话无进程, pool 把它存成 pending, 启动时应用.
    if (assistant.permission) {
      const { usePermissionPolicyStore } = await import('../permissionPolicy')
      const policyStore = usePermissionPolicyStore()
      await policyStore.setPermissionMode(session.id, toPermissionMode(assistant.permission))
    }
  }

  return {
    startWorkAssistantSession,
    markAssistantWelcomeStarted,
    reselectWorkAssistant,
    switchWorkAssistant,
  }
}

export type WorkAssistantSlice = ReturnType<typeof createWorkAssistantSlice>
