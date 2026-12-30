import { defineStore } from 'pinia'
import { ref, computed, markRaw, watch, reactive } from 'vue'
import type { LucideIcon } from 'lucide-vue-next'
import { MessageSquare, Terminal as TerminalIcon, FileCode, FileText, FileDiff, Globe, TextSearch, Package, Palette, Workflow, MessagesSquare, Bot, HardHat, Image as ImageIcon, Hash, Settings2 } from 'lucide-vue-next'
import { useChatSessionStore } from './chatSession'
import { useSuperAgentStore } from './superAgent'
import { useTerminalStore, type CreateTerminalOptions } from './terminal'
import { useSplitLayoutStore } from './splitLayout'
import { api } from '@/services/electronAPI'
import { i18n } from '@/i18n'
import { resolveOfficePreviewMode, isImagePreviewPath } from '@/utils/artifactFormat'
import { pathsEqual } from '@/utils/recentProjectRoots'

export interface FileInfo {
  path: string
  name: string
  content: string
  language: string
}

export interface ToolDiffData {
  type: 'edit' | 'write' | 'read' | 'webfetch' | 'grep'
  filePath: string
  originalContent: string
  modifiedContent: string
  toolCallId: string
  language: string
  displayContent?: string
  searchQuery?: string
  actionCompleted?: boolean
}

export interface WebviewTabData {
  url: string
  history: string[]
  historyIndex: number
  title: string
}

export interface ScmDiffTabData {
  filePath: string
  staged: boolean
  /** Commit context — diff of this file (or the whole commit) in that commit. */
  commitHash?: string
}

/** 由工作台(截图/框选)或快捷 prompt 磁贴推送到聊天输入框的内容载荷 */
export interface InputInjectPayload {
  /** 注入到输入框的文字(如结构化改稿描述) */
  text?: string
  /** true 时替换输入框已有文本(快捷 prompt 磁贴); 默认 false 追加(工作台注入) */
  replace?: boolean
  /** 图片附件(复用聊天输入框的 ImageAttachment 结构) */
  image?: {
    id: string
    name: string
    type: 'image'
    mimeType: string
    previewUrl: string
    data: string
  }
  /** 引用文本附件(选中文本浮条"添加到对话"), 显示在输入框上方附件条 */
  quote?: {
    id: string
    text: string
  }
  /** 待办引用: 输入框把它渲染成 todo chip, 发送时展开成 <referenced_todos> 上下文块 */
  todo?: {
    id: string
    title: string
  }
  /**
   * 注入的目标会话。存在多个 ChatInput 实例(分屏/侧边任务)时只有绑定该会话的
   * 实例消费; 缺省时由最先就绪的实例消费(保持旧行为)。
   */
  targetSessionId?: string
}

export type InfoPanelTabType = 'file' | 'markdown' | 'diff' | 'tool-diff' | 'webview' | 'browser' | 'terminal' | 'artifacts' | 'office-preview' | 'image' | 'design-preview' | 'subagent' | 'side-task' | 'worker' | 'team-agent-settings' | 'team-channel-settings'

/** 扩展页左侧分类：技能 / MCP / 智能体 / 插件 */
export type ExtensionsCategory = 'skills' | 'mcp' | 'agents' | 'plugins'

/** 侧边任务：与主会话并行的一次性辅助对话，关闭标签即销毁其临时会话 */
export interface SideTask {
  sessionId: string
  title: string
}

/** office-preview 标签的数据（openOfficePreview 写入，面板按 tab.type='office-preview' 读取） */
export interface OfficePreviewTabData {
  filePath: string
  mode: 'html' | 'screenshots' | 'watch'
}

/** image 标签的数据（openImageFile 写入，面板按 tab.type='image' 读取） */
export interface ImageTabData {
  filePath: string
}

/** 助手设置标签的数据。 */
export interface TeamAgentSettingsTabData {
  teammateId: string
}

/** 频道设置标签的数据。 */
export interface TeamChannelSettingsTabData {
  channelId: string
}

export interface InfoPanelTab {
  id: string
  type: InfoPanelTabType
  title: string
  icon: LucideIcon | null
  data: FileInfo | ToolDiffData | WebviewTabData | ScmDiffTabData | WorkerTabData | OfficePreviewTabData | ImageTabData | TeamAgentSettingsTabData | TeamChannelSettingsTabData | null
  closeable: boolean
}

/** Worker 只读镜像标签（T07 #77）：按 ticketId 定位镜像与稳定会话 */
export interface WorkerTabData {
  ticketId: string
  /** 打开标签时的项目根：关闭标签时按它寻址 unbind，避免切换项目后误发新项目。 */
  repoRoot: string
}

/**
 * worker 标签的完整寻址数据（ticketId + 打开时的项目根）。
 * 面板要的是这一整份：只取 ticketId 再配实时项目根，切项目后就会绑错边。
 */
export function workerTabData(tab: InfoPanelTab | null): WorkerTabData | null {
  if (!tab || tab.type !== 'worker') return null
  return (tab.data as WorkerTabData | null) ?? null
}

export interface SubagentPanelState {
  toolCallId: string
  sessionId: string
}

export interface CenterTab {
  id: string
  label: string
  icon: LucideIcon | null
  closable: boolean
}

/** 话题 tab 的 id 前缀（与 teammate-<id> 区分，靠会话 id 反查队友）。 */
export const TEAMMATE_TOPIC_TAB_PREFIX = 'teammate-topic-'

/**
 * Bot 工作台的主页 tab：当前助手/频道/Router 共用这一个 tab。
 * 话题 tab（teammate-topic-*）是额外 tab，不在此列。
 */
export function isBotBaseTabId(tabId: string): boolean {
  if (tabId === 'teammate-router' || tabId === 'super-agent' || tabId === 'workflow') return true
  if (tabId.startsWith(TEAMMATE_TOPIC_TAB_PREFIX)) return false
  return tabId.startsWith('teammate-') || tabId.startsWith('channel-')
}

const PROJECT_ROOT_STORAGE_KEY = 'app_project_root'
const SHOW_HIDDEN_FILES_STORAGE_KEY = 'app_show_hidden_files'
const MODE_STORAGE_KEY = 'app_mode'
const WORK_WORKSPACE_STORAGE_KEY = 'app_work_workspace'
const WORK_WORKSPACE_CONFIRMED_STORAGE_KEY = 'app_work_workspace_confirmed'

/** 右侧面板中承载侧边任务的固定标签 id */
const SIDE_TASK_TAB_ID = 'side-task'

/** Worker 只读镜像标签 id 前缀：worker:<ticketId>，多标签并存互不抢占 */
const WORKER_TAB_PREFIX = 'worker:'

/**
 * 按会话键控的右侧面板状态。
 *
 * 每个会话拥有独立的 tabs / activeTabId / visible / panelHome，
 * 切换会话时面板状态自动恢复，与会话绑定（同 Codex 的行为）。
 */
interface SessionPanelState {
  tabs: InfoPanelTab[]
  activeTabId: string | null
  visible: boolean
  panelHome: boolean
  terminalDockVisible: boolean
  terminalDockMounted: boolean
}

function createSessionPanelState(): SessionPanelState {
  return {
    tabs: [],
    activeTabId: null,
    visible: false,
    panelHome: false,
    terminalDockVisible: false,
    terminalDockMounted: false,
  }
}

/** 用作无会话时的全局 key */
const GLOBAL_PANEL_KEY = '__global__'

/** 工作模式：code = 编码模式（默认）；work = 办公助手模式；design = 设计模式 */
export type AppMode = 'work' | 'code' | 'design'

export type ThemeId = 'light' | 'dark' | 'anthropic' | 'anthropic-dark'

export const THEME_CYCLE: ThemeId[] = ['light', 'dark', 'anthropic', 'anthropic-dark']

export const useAppStore = defineStore('app', () => {
  const theme = ref<ThemeId>('light')
  const sidebarCollapsed = ref(false)
  // 右侧面板全屏（覆盖中间区域）：仅影响 App.vue 的宽度绑定，不改动 splitLayout 与拖拽宽度
  const infoPanelFullscreen = ref(false)
  // CodeViewer 编辑态有未保存修改的文件路径（null = 无）。InfoPanelTabBar 关闭 tab/面板前据此弹确认
  const fileEditDirtyPath = ref<string | null>(null)
  // 文件模糊搜索快速打开弹窗
  const showFileQuickOpen = ref(false)
  const completedToolActions = ref<Set<string>>(new Set())
  const currentLine = ref<number>(0)
  const currentEndLine = ref<number>(0)
  const centerTabs = ref<CenterTab[]>([
    { id: 'chat', label: 'Chat', icon: markRaw(MessageSquare), closable: false }
  ])
  const activeCenterTab = ref<string>('chat')
  const subagentPanelState = ref<SubagentPanelState | null>(null)

  // ── 按会话键控的右侧面板状态 ──
  // 每个会话拥有独立的 tabs / activeTabId / visible / panelHome，
  // 切换会话时面板状态自动恢复。无会话时回退到全局 key。
  const sessionPanelStates = reactive<Record<string, SessionPanelState>>({})

  /** 当前会话 id（用于面板状态隔离） */
  function currentPanelKey(): string {
    return useChatSessionStore().currentSessionId || GLOBAL_PANEL_KEY
  }

  /** 确保当前会话的面板状态存在，返回它的响应式引用 */
  function ensurePanelState(): SessionPanelState {
    const key = currentPanelKey()
    if (!sessionPanelStates[key]) {
      sessionPanelStates[key] = createSessionPanelState()
    }
    return sessionPanelStates[key]
  }

  // 面向消费者的 computed：自动跟随当前会话
  const infoPanelVisible = computed<boolean>({
    get: () => ensurePanelState().visible,
    set: (v) => { ensurePanelState().visible = v },
  })
  const panelHome = computed<boolean>({
    get: () => ensurePanelState().panelHome,
    set: (v) => { ensurePanelState().panelHome = v },
  })
  const infoPanelTabs = computed<InfoPanelTab[]>({
    get: () => ensurePanelState().tabs,
    set: (v) => { ensurePanelState().tabs = v },
  })
  const activeInfoTabId = computed<string | null>({
    get: () => ensurePanelState().activeTabId,
    set: (v) => { ensurePanelState().activeTabId = v },
  })
  const sideTasks = ref<SideTask[]>([])
  const activeSideTaskSessionId = ref<string | null>(null)
  const isLoading = ref<boolean>(false)

  // 工作台 -> 输入框 的一次性注入载荷(截图/框选元素整合)。
  // ChatInput 监听该值, 消费后置空。
  const pendingInputInjection = ref<InputInjectPayload | null>(null)

  let _initialProjectRoot = ''
  try {
    _initialProjectRoot = localStorage.getItem(PROJECT_ROOT_STORAGE_KEY) || ''
  } catch { /* ignore */ }
  const projectRoot = ref<string>(_initialProjectRoot)
  // 主进程的 cron 调度器要自己按项目根去读任务表，项目根只有渲染进程持有。
  // 可选链：部分测试与无桥环境拿到的 api 是残缺对象（同本文件对 api.readFile 的判断）
  watch(projectRoot, (root) => api.cron?.setProjectRoot(root), { immediate: true })

  let _initialShowHiddenFiles = false
  try {
    _initialShowHiddenFiles = localStorage.getItem(SHOW_HIDDEN_FILES_STORAGE_KEY) === 'true'
  } catch { /* ignore */ }
  const showHiddenFiles = ref<boolean>(_initialShowHiddenFiles)

  // ── Work / Code 模式状态 ──────────────────────────────
  let _initialMode: AppMode = 'code'
  try {
    const stored = localStorage.getItem(MODE_STORAGE_KEY)
    _initialMode = stored === 'work' ? 'work' : stored === 'design' ? 'design' : 'code'
  } catch { /* ignore */ }
  const mode = ref<AppMode>(_initialMode)

  let _initialWorkWorkspace = ''
  try {
    _initialWorkWorkspace = localStorage.getItem(WORK_WORKSPACE_STORAGE_KEY) || ''
  } catch { /* ignore */ }
  const workWorkspace = ref<string>(_initialWorkWorkspace)

  let _initialWorkConfirmed = false
  try {
    _initialWorkConfirmed = localStorage.getItem(WORK_WORKSPACE_CONFIRMED_STORAGE_KEY) === 'true'
  } catch { /* ignore */ }
  const workWorkspaceConfirmed = ref<boolean>(_initialWorkConfirmed)

  const showSkillsManager = ref(false)
  const showOldSkills = ref(false)
  const showTraceViewer = ref(false)
  const showSettings = ref(false)
  const showMCPManager = ref(false)
  const showAgentManager = ref(false)
  const showExtensions = ref(false)
  const extensionsCategory = ref<ExtensionsCategory>('skills')
  /** Bot UI 全屏接管模式：点击侧边栏机器人图标后进入，替换整个三栏布局 */
  const botViewActive = ref(false)
  const showConnectMobile = ref(false)
  const showCronManager = ref(false)
  const showTodoManager = ref(false)
  // Work 模式：专业助手画廊 / 工作区引导
  const showWorkGallery = ref(false)
  const showWorkOnboarding = ref(false)

  // ── Office 文件预览状态 ──
  const officePreviewFile = ref<string>('')
  const officePreviewMode = ref<'html' | 'screenshots' | 'watch'>('html')

  // ── 图片预览状态（image tab）──
  const imagePreviewFile = ref<string>('')

  const activeInfoTab = computed<InfoPanelTab | null>(() => {
    if (!activeInfoTabId.value) return null
    return infoPanelTabs.value.find(t => t.id === activeInfoTabId.value) || null
  })

  const infoPanelMode = computed<InfoPanelTabType>(() => {
    if (subagentPanelState.value) return 'subagent'
    return activeInfoTab.value?.type ?? 'file'
  })

  const activeSideTask = computed<SideTask | null>(() =>
    sideTasks.value.find(t => t.sessionId === activeSideTaskSessionId.value) || null
  )

  const currentFile = computed<FileInfo | null>(() => {
    const tab = activeInfoTab.value
    if (tab && (tab.type === 'file' || tab.type === 'markdown')) {
      return tab.data as FileInfo
    }
    return null
  })

  const toolDiffData = computed<ToolDiffData | null>(() => {
    const tab = activeInfoTab.value
    if (tab && tab.type === 'tool-diff') {
      return tab.data as ToolDiffData
    }
    return null
  })

  const webviewUrl = computed<string>(() => {
    const tab = activeInfoTab.value
    if (tab && tab.type === 'webview') {
      return (tab.data as WebviewTabData).url
    }
    return ''
  })

  const webviewHistory = computed<string[]>(() => {
    const tab = activeInfoTab.value
    if (tab && tab.type === 'webview') {
      return (tab.data as WebviewTabData).history
    }
    return []
  })

  const currentHistoryIndex = computed<number>(() => {
    const tab = activeInfoTab.value
    if (tab && tab.type === 'webview') {
      return (tab.data as WebviewTabData).historyIndex
    }
    return -1
  })

  const webviewTitle = computed<string>(() => {
    const tab = activeInfoTab.value
    if (tab && tab.type === 'webview') {
      return (tab.data as WebviewTabData).title
    }
    return ''
  })

  const isDark = computed(() => theme.value === 'dark' || theme.value === 'anthropic-dark')

  function toggleTheme() {
    const currentIndex = THEME_CYCLE.indexOf(theme.value)
    const nextIndex = (currentIndex + 1) % THEME_CYCLE.length
    theme.value = THEME_CYCLE[nextIndex]
    document.documentElement.setAttribute('data-theme', theme.value)
  }

  function setTheme(newTheme: ThemeId) {
    theme.value = newTheme
    document.documentElement.setAttribute('data-theme', newTheme)
  }

  function toggleSidebar() {
    sidebarCollapsed.value = !sidebarCollapsed.value
  }

  function toggleInfoPanelFullscreen() {
    infoPanelFullscreen.value = !infoPanelFullscreen.value
  }

  function exitInfoPanelFullscreen() {
    infoPanelFullscreen.value = false
  }

  function setFileEditDirtyPath(path: string | null) {
    fileEditDirtyPath.value = path
  }

  function toggleShowHiddenFiles() {
    showHiddenFiles.value = !showHiddenFiles.value
    try {
      localStorage.setItem(SHOW_HIDDEN_FILES_STORAGE_KEY, String(showHiddenFiles.value))
    } catch { /* ignore */ }
  }

  function toggleSettings() {
    showSettings.value = !showSettings.value
    if (showSettings.value) {
      showTraceViewer.value = false
    }
  }

  /** 进入 Bot 视图前激活的中置标签；退出时恢复 —— bot 视图会把中间切到 Router/队友 DM */
  let centerTabBeforeBotView: string | null = null

  /**
   * Bot 工作台只有一个主页 tab：从普通三栏布局进来时，把此前开着的
   * 多个队友/频道 tab 收敛成当前激活的那个（没有则保留第一个）。
   */
  function collapseBotTabsForSinglePage() {
    const bases = centerTabs.value.filter(t => isBotBaseTabId(t.id))
    if (bases.length === 0) return

    const keep = bases.find(t => t.id === activeCenterTab.value) ?? bases[0]
    keep.closable = false
    for (const tab of bases) {
      if (tab.id === keep.id) continue
      const index = centerTabs.value.indexOf(tab)
      if (index !== -1) centerTabs.value.splice(index, 1)
    }
    if (!isBotBaseTabId(activeCenterTab.value)) activeCenterTab.value = keep.id
  }

  /** 打开扩展页并定位到指定分类（技能 / MCP / 智能体 / 插件） */
  function openExtensions(category: ExtensionsCategory = 'skills') {
    showExtensions.value = true
    extensionsCategory.value = category
    showSettings.value = false
    showSkillsManager.value = false
    showOldSkills.value = false
    showAgentManager.value = false
    showMCPManager.value = false
    showCronManager.value = false
    showTodoManager.value = false
    showTraceViewer.value = false
    showWorkGallery.value = false
  }

  function closeExtensions() {
    showExtensions.value = false
  }

  /** 进入 Bot UI 全屏接管模式 */
  function enterBotView() {
    if (!botViewActive.value) {
      centerTabBeforeBotView = activeCenterTab.value
    }
    showSettings.value = false
    showSkillsManager.value = false
    showOldSkills.value = false
    showAgentManager.value = false
    showMCPManager.value = false
    showExtensions.value = false
    showCronManager.value = false
    showTodoManager.value = false
    showTraceViewer.value = false
    showWorkGallery.value = false
    botViewActive.value = true
    collapseBotTabsForSinglePage()
  }

  /** 退出 Bot UI，回到正常三栏布局；恢复进入前激活的中置标签（通常是之前的会话聊天页） */
  function exitBotView() {
    botViewActive.value = false
    const saved = centerTabBeforeBotView
    centerTabBeforeBotView = null
    if (!saved) return
    // 会话 tab（session-<id>）不进 centerTabs 列表；列表型 tab 若已在 bot 视图里被关闭则回默认 chat
    const stillValid = saved === 'chat' || saved.startsWith('session-')
      || centerTabs.value.some(t => t.id === saved)
    activeCenterTab.value = stillValid ? saved : 'chat'
  }

  function openInfoTab(tab: InfoPanelTab) {
    panelHome.value = false
    const existing = infoPanelTabs.value.find(t => t.id === tab.id)
    if (existing) {
      activeInfoTabId.value = existing.id
      infoPanelVisible.value = true
      return
    }
    infoPanelTabs.value.push(tab)
    activeInfoTabId.value = tab.id
    infoPanelVisible.value = true
  }

  function closeInfoTab(tabId: string) {
    const index = infoPanelTabs.value.findIndex(t => t.id === tabId)
    if (index === -1) return

    const closing = infoPanelTabs.value[index]
    if (tabId === SIDE_TASK_TAB_ID) disposeAllSideTasks()

    infoPanelTabs.value.splice(index, 1)

    // Worker 标签关闭即停镜像（会话与转录保留，重开标签可从快照恢复）
    unbindWorkerTab(closing)

    if (activeInfoTabId.value === tabId) {
      if (infoPanelTabs.value.length === 0) {
        activeInfoTabId.value = null
        infoPanelVisible.value = false
        // 关闭最后一个 tab 时退出全屏，否则中间面板仍被隐藏
        infoPanelFullscreen.value = false
      } else {
        const nextIndex = Math.min(index, infoPanelTabs.value.length - 1)
        activeInfoTabId.value = infoPanelTabs.value[nextIndex].id
      }
    }
  }

  function closeAllInfoTabs() {
    disposeAllSideTasks()
    for (const tab of infoPanelTabs.value) unbindWorkerTab(tab)
    // 清空当前会话的面板状态（computed setter 会写入对应的 SessionPanelState）
    infoPanelTabs.value = []
    activeInfoTabId.value = null
    infoPanelVisible.value = false
    // 关闭全部 tab 时退出全屏，否则中间面板仍被隐藏
    infoPanelFullscreen.value = false
  }

  function openSubagentPanel(toolCallId: string) {
    const sessionStore = useChatSessionStore()
    subagentPanelState.value = {
      toolCallId,
      sessionId: sessionStore.currentSessionId ?? '',
    }
    infoPanelVisible.value = true
    panelHome.value = false
    // Clear active tab so dependent computeds (currentFile, toolDiffData, etc.)
    // return null instead of stale previous-tab values during subagent mode.
    activeInfoTabId.value = null
  }

  function closeSubagentPanel() {
    subagentPanelState.value = null
    // 关闭 subagent 页面后直接收起右侧面板，而不是回退到之前的标签/启动器
    infoPanelVisible.value = false
    // 退出全屏，否则中间面板仍被隐藏
    infoPanelFullscreen.value = false
  }

  // ── Worker 只读镜像标签（T07 #77）──────────────────────────────

  /**
   * 点击工单卡片打开 Worker 只读标签：id 为 worker:<ticketId>，多标签并存、
   * 重复点击复用已有标签，不抢占其他标签；只读观察，不自动接管。
   * 镜像由 WorkerLivePanel 挂载时 bindWorker 建立。
   *
   * 标签必须记住"这张工单属于哪个项目根"：卡片只在中置页绑定的项目里出现，
   * 所以打的是绑定根而不是实时指针 —— 后者会让旧项目的标签在新项目下误 bind。
   */
  function openWorkerTab(ticketId: string, title: string) {
    const repoRoot = useSuperAgentStore().boundRepoRoot
    if (!repoRoot) return
    openInfoTab({
      id: `${WORKER_TAB_PREFIX}${ticketId}`,
      type: 'worker',
      title,
      icon: markRaw(HardHat),
      data: { ticketId, repoRoot },
      closeable: true,
    })
  }

  /** Worker 标签关闭即停镜像；会话与转录保留，后台推进不受影响 */
  function unbindWorkerTab(tab: InfoPanelTab) {
    if (tab.type !== 'worker') return
    const data = tab.data as WorkerTabData | null
    if (!data?.ticketId || !data.repoRoot) return
    void useSuperAgentStore().unbindWorker(data.repoRoot, data.ticketId)
  }

  // ── 侧边任务（与主任务并行的临时辅助对话）─────────────────────────

  /** 侧边任务标签关闭即销毁全部临时会话，不留后台引擎进程 */
  function disposeAllSideTasks() {
    const sessionStore = useChatSessionStore()
    for (const task of sideTasks.value) void sessionStore.deleteSession(task.sessionId)
    sideTasks.value = []
    activeSideTaskSessionId.value = null
  }

  /** 新建侧边任务：建一个不抢占主会话的临时会话并激活 */
  function addSideTask(): string {
    const sessionStore = useChatSessionStore()
    const title = i18n.global.t('sideTask.newTask')
    const session = sessionStore.createSession(
      title,
      sessionStore.currentProjectRoot || undefined,
      undefined,
      { ephemeral: true, activate: false },
    )
    // 记住主会话作为上下文继承来源：首启时主进程据此压 transcript 快照，
    // 注入侧边会话首条消息（知道主任务在做什么，但不是 fork）。侧边任务自己
    // 永远不抢 current，所以 currentSessionId 就是主会话。
    const mainSessionId = sessionStore.currentSessionId
    const mainSession = mainSessionId
      ? sessionStore.sessions.find(s => s.id === mainSessionId)
      : undefined
    if (mainSessionId && mainSession && !mainSession.ephemeral) {
      session._sideTaskSourceSessionId = mainSessionId
      session._sideTaskSourceEngine = mainSession.engineType
    }
    sideTasks.value.push({ sessionId: session.id, title })
    activeSideTaskSessionId.value = session.id
    return session.id
  }

  /** 在右侧面板打开侧边任务视图；没有任何任务时先建一个 */
  function openSideTaskPanel() {
    // subagent 视图优先级高于标签类型，不显式清掉会盖住侧边任务
    subagentPanelState.value = null
    openInfoTab({
      id: SIDE_TASK_TAB_ID,
      type: 'side-task',
      title: i18n.global.t('sideTask.panelTitle'),
      icon: markRaw(MessagesSquare),
      data: null,
      closeable: true,
    })
    if (sideTasks.value.length === 0) addSideTask()
  }

  function selectSideTask(sessionId: string) {
    if (sideTasks.value.some(t => t.sessionId === sessionId)) {
      activeSideTaskSessionId.value = sessionId
    }
  }

  /** 关闭侧边任务：销毁其临时会话（连带停掉引擎子进程） */
  function closeSideTask(sessionId: string) {
    const index = sideTasks.value.findIndex(t => t.sessionId === sessionId)
    if (index === -1) return
    sideTasks.value.splice(index, 1)
    if (activeSideTaskSessionId.value === sessionId) {
      const next = sideTasks.value[Math.min(index, sideTasks.value.length - 1)]
      activeSideTaskSessionId.value = next?.sessionId ?? null
    }
    void useChatSessionStore().deleteSession(sessionId)
  }

  /** 选中文字「在侧边任务中提问」：复用当前任务，把选中文本作为引用附件注入其输入框 */
  function askInSideTask(text: string) {
    const target = activeSideTaskSessionId.value ?? addSideTask()
    openSideTaskPanel()
    pushToInput({ quote: { id: crypto.randomUUID(), text }, targetSessionId: target })
  }

  function showInfoPanel(mode: InfoPanelTabType) {
    if (activeInfoTab.value && activeInfoTab.value.type === mode) {
      infoPanelVisible.value = true
      return
    }
    infoPanelVisible.value = true
  }

  function hideInfoPanel() {
    closeAllInfoTabs()
  }

  // ── 底部终端面板（VSCODE 风格）─────────────────────────────
  // terminalDockVisible / terminalDockMounted 按会话键控，切换会话时终端 dock 状态自动恢复。
  // terminalDockHeight 保持全局（高度是布局偏好，不需要按会话隔离）。
  const terminalDockVisible = computed<boolean>({
    get: () => ensurePanelState().terminalDockVisible,
    set: (v) => { ensurePanelState().terminalDockVisible = v },
  })
  const terminalDockMounted = computed<boolean>({
    get: () => ensurePanelState().terminalDockMounted,
    set: (v) => { ensurePanelState().terminalDockMounted = v },
  })
  const terminalDockHeight = ref(200)
  const TERMINAL_DOCK_MIN = 80
  const TERMINAL_DOCK_MAX = 500

  /** 当前生效的工作目录：会话工作目录 → 项目根 → work 模式产物区 */
  function getEffectiveWorkspaceRoot(): string | undefined {
    const sessionStore = useChatSessionStore()
    return sessionStore.workingDirectory || projectRoot.value || workWorkspace.value || undefined
  }

  function createTerminalTab(options?: CreateTerminalOptions): string | null {
    const cwd = options?.cwd || getEffectiveWorkspaceRoot()
    const terminalStore = useTerminalStore()
    return terminalStore.createTab({
      ...options,
      cwd
    })
  }

  /**
   * 让当前会话工作目录对应的终端成为激活项。
   * 终端标签全局共享，但不同项目的终端不能互相顶替：
   * 当前激活标签已匹配则保留，否则按 cwd 匹配已有标签，找不到时为当前目录新建一个。
   */
  function ensureTerminalForCurrentWorkspace(): string | null {
    const terminalStore = useTerminalStore()
    const cwd = getEffectiveWorkspaceRoot()
    const activeTab = terminalStore.tabs.find(tab => tab.id === terminalStore.activeTabId)
    if (activeTab && pathsEqual(activeTab.cwd || '', cwd || '')) {
      return activeTab.id
    }
    const existing = terminalStore.tabs.find(tab => pathsEqual(tab.cwd || '', cwd || ''))
    if (existing) {
      terminalStore.switchToTab(existing.id)
      return existing.id
    }
    return createTerminalTab({ cwd })
  }

  function toggleTerminalDock() {
    if (terminalDockVisible.value) {
      terminalDockVisible.value = false
    } else {
      // 确保当前工作目录有对应终端，避免沿用上一个项目的 cwd
      ensureTerminalForCurrentWorkspace()
      terminalDockMounted.value = true
      terminalDockVisible.value = true
    }
  }

  // 切换会话 / 工作目录时，终端面板或底部 dock 仍可见则切到对应目录的终端
  watch(
    () => getEffectiveWorkspaceRoot(),
    () => {
      const terminalVisible =
        (infoPanelVisible.value && infoPanelMode.value === 'terminal') ||
        terminalDockVisible.value
      if (terminalVisible) ensureTerminalForCurrentWorkspace()
    },
  )

  function setTerminalDockHeight(h: number) {
    terminalDockHeight.value = Math.min(Math.max(h, TERMINAL_DOCK_MIN), TERMINAL_DOCK_MAX)
  }

  // 当所有终端标签关闭后，自动收起所有会话的底部终端面板
  // （终端标签是全局共享的，全部关闭后任何会话都不应保持 dock 展开）
  watch(
    () => useTerminalStore().tabs.length,
    (len) => {
      if (len === 0) {
        for (const state of Object.values(sessionPanelStates)) {
          if (state.terminalDockVisible) state.terminalDockVisible = false
          if (state.terminalDockMounted) state.terminalDockMounted = false
        }
      }
    }
  )

  // 切换 session 时自动关闭子代理面板（subagent 绑定到原会话的上下文）
  watch(
    () => useChatSessionStore().currentSessionId,
    (newId, oldId) => {
      if (newId !== oldId && subagentPanelState.value) {
        closeSubagentPanel()
      }
    }
  )

  /** 标题栏面板按钮：切换右侧面板显隐；打开时进入启动器 */
  function toggleInfoPanel() {
    if (infoPanelVisible.value) {
      if (subagentPanelState.value) {
        closeSubagentPanel()
      }
      infoPanelVisible.value = false
    } else {
      infoPanelVisible.value = true
      if (infoPanelTabs.value.length === 0) {
        panelHome.value = true
      } else if (!activeInfoTabId.value) {
        // 从 subagent 关闭后重开：activeInfoTabId 已被清空，恢复激活最近的标签
        activeInfoTabId.value = infoPanelTabs.value[infoPanelTabs.value.length - 1].id
        panelHome.value = false
      }
    }
  }

  /** 回到右侧面板启动器（4 个工具入口） */
  function goPanelHome() {
    infoPanelVisible.value = true
    panelHome.value = true
  }

  /** 在右侧面板打开 Work 产物（Artifacts）面板 */
  function openArtifactsPanel() {
    openInfoTab({
      id: 'artifacts-panel',
      type: 'artifacts',
      title: 'Artifacts',
      icon: markRaw(Package),
      data: null,
      closeable: true
    })
  }

  /** 登记 Design 预览标签并设为激活，但不改动右侧面板显隐。
   *  设为激活是必需的：DesignFileWorkspace 只有作为激活标签时才挂载，文件监听靠它登记产物。 */
  function mountDesignPreviewTab() {
    panelHome.value = false
    if (!infoPanelTabs.value.some(t => t.id === 'design-preview')) {
      infoPanelTabs.value.push({
        id: 'design-preview',
        type: 'design-preview',
        title: 'Design',
        icon: markRaw(Palette),
        data: null,
        closeable: false,
      })
    }
    activeInfoTabId.value = 'design-preview'
  }

  /** 展开右侧面板到 Design 预览工作区（产物产出、或用户显式要求在预览中打开时调用） */
  function openDesignPreview() {
    mountDesignPreviewTab()
    infoPanelVisible.value = true
  }

  /** 关闭 Design 预览工作区 */
  function closeDesignPreview() {
    closeInfoTab('design-preview')
  }

  /** 在右侧面板打开终端 */
  function openTerminalInPanel() {
    // 确保当前工作目录有对应终端，避免沿用上一个项目的 cwd
    ensureTerminalForCurrentWorkspace()
    openInfoTab({
      id: 'terminal-panel',
      type: 'terminal',
      title: 'Terminal',
      icon: markRaw(TerminalIcon),
      data: null,
      closeable: true
    })
  }

  /** 在右侧面板打开一个空白浏览器标签，用户在地址栏输入网址 */
  function openBlankWebview() {
    const tabId = 'webview::new'
    const existing = infoPanelTabs.value.find(t => t.id === tabId)
    if (existing) {
      panelHome.value = false
      activeInfoTabId.value = existing.id
      infoPanelVisible.value = true
      return
    }
    const webviewData: WebviewTabData = {
      url: '',
      history: [],
      historyIndex: -1,
      title: ''
    }
    openInfoTab({
      id: tabId,
      type: 'webview',
      title: 'New Tab',
      icon: markRaw(Globe),
      data: webviewData,
      closeable: true
    })
  }

  function showToolDiff(data: ToolDiffData) {
    if (completedToolActions.value.has(data.toolCallId)) {
      data.actionCompleted = true
    }
    const tabId = `tool-diff::${data.toolCallId}`
    const icon = data.type === 'grep' ? markRaw(TextSearch) : markRaw(FileDiff)
    openInfoTab({
      id: tabId,
      type: 'tool-diff',
      title: data.filePath,
      icon,
      data,
      closeable: true
    })
  }

  function markToolActionCompleted(toolCallId: string) {
    completedToolActions.value.add(toolCallId)
    const tab = infoPanelTabs.value.find(t => t.id === `tool-diff::${toolCallId}`)
    if (tab && tab.data) {
      (tab.data as ToolDiffData).actionCompleted = true
    }
  }

  function setCurrentFile(file: FileInfo | null) {
    if (!file) return
    const isMarkdown = file.language === 'markdown'
    const tabType: InfoPanelTabType = isMarkdown ? 'markdown' : 'file'
    const tabId = `${tabType}::${file.path}`
    const icon = isMarkdown ? markRaw(FileText) : markRaw(FileCode)
    openInfoTab({
      id: tabId,
      type: tabType,
      title: file.name,
      icon,
      data: file,
      closeable: true
    })
  }

  /** 选中内容改写(原地替换预览): 同步更新所有同路径 file/markdown tab 的内容 */
  function updateOpenFileContent(filePath: string, content: string) {
    for (const tab of infoPanelTabs.value) {
      if ((tab.type === 'file' || tab.type === 'markdown') && tab.data) {
        const f = tab.data as FileInfo
        if (f.path === filePath) {
          tab.data = { ...f, content }
        }
      }
    }
  }

  async function openFile(filePath: string, line?: number, endLine?: number) {
    if (!api.readFile) {
      console.error('[AppStore] readFile API not available')
      return
    }

    const resolvedPath = resolveFilePath(filePath)

    // 图片走专用 image tab 预览：二进制图读文本只会得到乱码，svg 也应默认看渲染效果
    if (isImagePreviewPath(resolvedPath)) {
      openImageFile(resolvedPath)
      return
    }

    try {
      let content = await api.readFile(resolvedPath)
      if (content === null && resolvedPath !== filePath) {
        content = await api.readFile(filePath)
      }
      if (content !== null) {
        const fileName = resolvedPath.split(/[\\/]/).pop() || resolvedPath
        const language = getLanguageFromPath(resolvedPath)
        currentLine.value = line || 0
        currentEndLine.value = endLine || 0
        const isMarkdown = language === 'markdown'
        const tabType: InfoPanelTabType = isMarkdown && !line ? 'markdown' : 'file'
        const tabId = `${tabType}::${resolvedPath}`
        const icon = tabType === 'markdown' ? markRaw(FileText) : markRaw(FileCode)

        const existing = infoPanelTabs.value.find(t => t.id === tabId)
        if (existing) {
          existing.data = {
            path: resolvedPath,
            name: fileName,
            content: content,
            language: language
          }
          activeInfoTabId.value = existing.id
          infoPanelVisible.value = true
        } else {
          openInfoTab({
            id: tabId,
            type: tabType,
            title: fileName,
            icon,
            data: {
              path: resolvedPath,
              name: fileName,
              content: content,
              language: language
            },
            closeable: true
          })
        }
      } else {
        console.warn('[AppStore] Failed to open file (not found):', filePath)
      }
    } catch (error) {
      console.error('[AppStore] Failed to open file:', filePath, error)
    }
  }

  function resolveFilePath(filePath: string): string {
    const trimmed = filePath.trim()
    if (!trimmed) return trimmed
    const isAbsolute = /^([a-zA-Z]:[\\/]|[\\/]{2}|\/)/.test(trimmed)
    if (isAbsolute || !projectRoot.value) return trimmed

    const root = projectRoot.value.replace(/[\\/]+$/, '')
    const rel = trimmed.replace(/^[.\\/]+/, '')
    const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/'
    return `${root}${sep}${rel}`
  }

  /**
   * 将工具卡片里的相对路径（如 outputs/x.html）解析为绝对路径。
   * 优先使用当前会话的工作目录（Work 模式下为工作区），回退到 projectRoot。
   * 供 Read/Edit/Write 等工具卡片的「在面板查看」使用。
   */
  function resolveSessionPath(filePath: string): string {
    const trimmed = (filePath || '').trim()
    if (!trimmed) return trimmed
    const isAbsolute = /^([a-zA-Z]:[\\/]|[\\/]{2}|\/)/.test(trimmed)
    if (isAbsolute) return trimmed
    const sessionStore = useChatSessionStore()
    const base = (sessionStore.workingDirectory || projectRoot.value || '').replace(/[\\/]+$/, '')
    if (!base) return trimmed
    const rel = trimmed.replace(/^[.\\/]+/, '')
    const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/'
    return `${base}${sep}${rel}`
  }

  function openTerminalTab(autoCommand?: string, env?: Record<string, string>, cwd?: string) {
    // 关闭所有可能阻塞中央面板的全屏视图，确保终端能被用户看到
    showSettings.value = false
    showSkillsManager.value = false
    showOldSkills.value = false
    showAgentManager.value = false
    showMCPManager.value = false
    showExtensions.value = false
    showCronManager.value = false
    showTodoManager.value = false
    showTraceViewer.value = false

    const terminalStore = useTerminalStore()
    const tabId = createTerminalTab({ autoCommand, env, cwd })
    if (tabId) {
      const tab = terminalStore.tabs.find(t => t.id === tabId)
      if (tab) {
        centerTabs.value.push({
          id: tabId,
          label: tab.label,
          icon: markRaw(TerminalIcon),
          closable: true
        })
      }
      activeCenterTab.value = tabId
    }
  }

  function openOrchestrationTab() {
    // 关闭所有可能阻塞中央面板的全屏视图
    showSettings.value = false
    showSkillsManager.value = false
    showOldSkills.value = false
    showAgentManager.value = false
    showMCPManager.value = false
    showExtensions.value = false
    showCronManager.value = false
    showTodoManager.value = false
    showTraceViewer.value = false

    // 如果已有编排 tab，直接激活它（不重复创建）
    const existing = centerTabs.value.find(t => t.id.startsWith('orchestration-'))
    if (existing) {
      activeCenterTab.value = existing.id
      return
    }

    const tabId = `orchestration-${Date.now()}`
    centerTabs.value.push({
      id: tabId,
      label: 'Orchestration',
      icon: markRaw(Workflow),
      closable: true
    })
    activeCenterTab.value = tabId
  }

  function openFactoryTab() {
    // 关闭所有可能阻塞中央面板的全屏视图
    showSettings.value = false
    showSkillsManager.value = false
    showOldSkills.value = false
    showAgentManager.value = false
    showMCPManager.value = false
    showExtensions.value = false
    showCronManager.value = false
    showTodoManager.value = false
    showTraceViewer.value = false

    const existing = centerTabs.value.find(t => t.id.startsWith('factory-'))
    if (existing) {
      activeCenterTab.value = existing.id
      return
    }

    const tabId = `factory-${Date.now()}`
    centerTabs.value.push({
      id: tabId,
      label: 'Factory',
      icon: markRaw(Workflow),
      closable: true
    })
    activeCenterTab.value = tabId
  }

  /**
   * Bot 视图里切换助手/频道是「换当前页面」，不是「再开一个 tab」：
   * 原地替换唯一的 Bot 主页 tab。非 Bot 视图保持每个目标一个 tab 的旧行为。
   */
  function openOrReplaceCenterTab(tabId: string, label: string, icon: LucideIcon): void {
    const existing = centerTabs.value.find(t => t.id === tabId)
    if (existing) {
      existing.label = label
      activeCenterTab.value = tabId
      return
    }

    if (botViewActive.value) {
      const base = centerTabs.value.find(t => isBotBaseTabId(t.id))
      if (base) {
        base.id = tabId
        base.label = label
        base.icon = icon
        base.closable = false
        activeCenterTab.value = tabId
        return
      }
    }

    centerTabs.value.push({
      id: tabId,
      label,
      icon,
      closable: !botViewActive.value,
    })
    activeCenterTab.value = tabId
  }

  /**
   * 打开 Router DM 中置 tab（PA-15 #144）。
   *
   * Router 是固定第一位的队友，点击侧边栏 Router 行即打开此 tab。
   * tab id 为 teammate-router（复用 teammate- 前缀路由），
   * ChatPanel 据此渲染 RouterDmView（SuperAgentView 的全部内容迁入此视图）。
   * 重复点击只激活；Bot 视图里它是主页 tab，会被其他助手/频道原地替换。
   * 旧 openSuperAgentTab 保留为别名以兼容仍引用它的入口（如通知点击）。
   */
  function openRouterTab() {
    // 关闭所有可能阻塞中央面板的全屏视图
    showSettings.value = false
    showSkillsManager.value = false
    showOldSkills.value = false
    showAgentManager.value = false
    showMCPManager.value = false
    showExtensions.value = false
    showCronManager.value = false
    showTodoManager.value = false
    showTraceViewer.value = false

    openOrReplaceCenterTab('teammate-router', i18n.global.t('team.routerName'), markRaw(Bot))
  }

  /**
   * 打开工作流页签（#163）。
   *
   * 工作流是 Bot 工作台 tab 行里的一个页面（不是侧边栏独立入口），
   * 与助手/频道共用同一个主页 tab：切到工作流时原地替换，不叠 tab。
   */
  function openWorkflowTab() {
    showSettings.value = false
    showSkillsManager.value = false
    showOldSkills.value = false
    showAgentManager.value = false
    showMCPManager.value = false
    showExtensions.value = false
    showCronManager.value = false
    showTodoManager.value = false
    showTraceViewer.value = false

    openOrReplaceCenterTab('workflow', i18n.global.t('team.workflowSection'), markRaw(Workflow))
  }

  /** Super Agent 中置 tab 固定为单例：重复点击只激活，不再入列。 */
  function openSuperAgentTab() {
    // 关闭所有可能阻塞中央面板的全屏视图
    showSettings.value = false
    showSkillsManager.value = false
    showOldSkills.value = false
    showAgentManager.value = false
    showMCPManager.value = false
    showExtensions.value = false
    showCronManager.value = false
    showTodoManager.value = false
    showTraceViewer.value = false

    const existing = centerTabs.value.find(t => t.id === 'super-agent')
    if (existing) {
      activeCenterTab.value = existing.id
      return
    }

    centerTabs.value.push({
      id: 'super-agent',
      label: i18n.global.t('superAgent.title'),
      icon: markRaw(Bot),
      closable: true
    })
    activeCenterTab.value = 'super-agent'
  }

  /**
   * 打开队友直接对话（DM）中置 tab（PA-05 #134 先落占位，PA-08 接消息收发）。
   * 重复点击只激活；队友改名后重开，标签随最新名字更新。
   * Bot 视图里它是主页 tab：切换到其他助手/频道时原地替换，不再叠 tab。
   */
  function openTeammateTab(teammateId: string, label: string) {
    // 关闭所有可能阻塞中央面板的全屏视图
    showSettings.value = false
    showSkillsManager.value = false
    showOldSkills.value = false
    showAgentManager.value = false
    showMCPManager.value = false
    showExtensions.value = false
    showCronManager.value = false
    showTodoManager.value = false
    showTraceViewer.value = false

    openOrReplaceCenterTab(`teammate-${teammateId}`, label, markRaw(MessagesSquare))
  }

  /**
   * 打开队友 DM 的新话题 tab（openbot thread 语义）。
   *
   * 每个话题一个 tab，id 按会话 id 派生；同一队友可以有多个话题 tab 并存，
   * 标签带上队友名以便与规范 DM tab 区分。
   */
  function openTeammateTopicTab(label: string, dmSessionId: string) {
    // 关闭所有可能阻塞中央面板的全屏视图
    showSettings.value = false
    showSkillsManager.value = false
    showOldSkills.value = false
    showAgentManager.value = false
    showMCPManager.value = false
    showExtensions.value = false
    showCronManager.value = false
    showTodoManager.value = false
    showTraceViewer.value = false

    const tabId = `${TEAMMATE_TOPIC_TAB_PREFIX}${dmSessionId}`
    const existing = centerTabs.value.find(t => t.id === tabId)
    if (existing) {
      existing.label = label
      activeCenterTab.value = tabId
      return
    }

    centerTabs.value.push({
      id: tabId,
      label,
      icon: markRaw(MessagesSquare),
      closable: true
    })
    activeCenterTab.value = tabId
  }

  /**
   * 打开频道会话中置 tab（PA-18 #147 先落占位，PA-19 接消息视图）。
   * 重复点击只激活；Bot 视图里复用主页 tab。
   */
  function openChannelTab(channelId: string, label: string) {
    // 关闭所有可能阻塞中央面板的全屏视图
    showSettings.value = false
    showSkillsManager.value = false
    showOldSkills.value = false
    showAgentManager.value = false
    showMCPManager.value = false
    showExtensions.value = false
    showCronManager.value = false
    showTodoManager.value = false
    showTraceViewer.value = false

    openOrReplaceCenterTab(`channel-${channelId}`, label, markRaw(Hash))
  }

  /** 打开助手设置（右侧 InfoPanel；每个助手一个标签）。 */
  function openTeammateSettings(teammateId: string, label: string) {
    openInfoTab({
      id: `team-agent-settings:${teammateId}`,
      type: 'team-agent-settings',
      title: label,
      icon: markRaw(Settings2),
      data: { teammateId },
      closeable: true,
    })
  }

  /** 打开频道设置（右侧 InfoPanel；每个频道一个标签）。 */
  function openChannelSettings(channelId: string, label: string) {
    openInfoTab({
      id: `team-channel-settings:${channelId}`,
      type: 'team-channel-settings',
      title: label,
      icon: markRaw(Settings2),
      data: { channelId },
      closeable: true,
    })
  }

  function closeCenterTab(tabId: string) {
    const index = centerTabs.value.findIndex(t => t.id === tabId)
    if (index === -1) return

    const closing = centerTabs.value[index]
    if (!closing.closable) {
      // Bot 主页 tab 不提供关闭按钮；删除助手/频道时退回 Router，
      // 避免主页还指向一个已不存在的目标。
      if (botViewActive.value && isBotBaseTabId(tabId)) openRouterTab()
      return
    }

    centerTabs.value.splice(index, 1)

    if (tabId.startsWith('terminal-')) {
      const terminalStore = useTerminalStore()
      terminalStore.closeTab(tabId)
    }

    if (activeCenterTab.value === tabId) {
      if (botViewActive.value) {
        // Bot 视图没有 'chat' 默认页：回退到视图内其余 tab，没有了就回 Router DM
        const fallback = centerTabs.value.find(t => t.id !== 'chat')
        if (fallback) {
          activeCenterTab.value = fallback.id
        } else {
          openRouterTab()
        }
      } else {
        activeCenterTab.value = centerTabs.value[0]?.id || 'chat'
      }
    }

    // 分屏联动：清理所有引用该 tab 的 pane（避免悬空显示已关闭的内容）
    try {
      useSplitLayoutStore().clearLeavesForTab(tabId)
    } catch { /* defensive */ }
  }

  function setProjectRoot(path: string) {
    projectRoot.value = path
    try {
      localStorage.setItem(PROJECT_ROOT_STORAGE_KEY, path)
    } catch { /* ignore */ }
  }

  function setMode(m: AppMode) {
    mode.value = m
    try {
      localStorage.setItem(MODE_STORAGE_KEY, m)
    } catch { /* ignore */ }
  }

  function setWorkWorkspace(path: string) {
    workWorkspace.value = path
    workWorkspaceConfirmed.value = true
    try {
      localStorage.setItem(WORK_WORKSPACE_STORAGE_KEY, path)
      localStorage.setItem(WORK_WORKSPACE_CONFIRMED_STORAGE_KEY, 'true')
    } catch { /* ignore */ }
  }

  function clearWorkWorkspace() {
    workWorkspace.value = ''
    workWorkspaceConfirmed.value = false
    try {
      localStorage.removeItem(WORK_WORKSPACE_STORAGE_KEY)
      localStorage.removeItem(WORK_WORKSPACE_CONFIRMED_STORAGE_KEY)
    } catch { /* ignore */ }
  }

  function closeProject() {
    projectRoot.value = ''
    try {
      localStorage.removeItem(PROJECT_ROOT_STORAGE_KEY)
    } catch { /* ignore */ }
    closeAllInfoTabs()
  }

  function pushToInput(payload: InputInjectPayload) {
    pendingInputInjection.value = payload
  }

  function consumeInputInjection(): InputInjectPayload | null {
    const p = pendingInputInjection.value
    pendingInputInjection.value = null
    return p
  }

  /** 补全协议: localhost/127.0.0.1/内网 IP 默认 http, 其余默认 https */
  function normalizeWebUrl(url: string): string {
    const trimmed = url.trim()
    if (/^(https?|file):\/\//i.test(trimmed)) return trimmed
    const isLocal = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\d{1,3}(\.\d{1,3}){3})(:\d+)?/i.test(trimmed)
    return (isLocal ? 'http://' : 'https://') + trimmed
  }

  /**
   * 内嵌浏览器面板（#171）：持久的 WebContentsView tab 由主进程 browserHostService
   * 持有，这里只开 InfoPanel 的 browser tab 并订阅投影。同一个 tab 全应用共享
   * （id 固定 'browser'），不像 webview 每个 URL 一个 tab。
   */
  function openBrowserPanel() {
    openInfoTab({
      id: 'browser',
      type: 'browser',
      title: i18n.global.t('browserPanel.title'),
      icon: markRaw(Globe),
      data: null,
      closeable: true,
    })
  }

  /** 将本地文件路径转为预览 URL 并在内置浏览器打开（用于预览 .html 等产物） */
  async function openFileInWebview(filePath: string) {
    // 优先使用本地 HTTP 预览服务器（解决 file:// 协议下 ES Module / CORS 问题）
    // 可读范围固定为产物所在目录：同目录与子目录的相对引用不断链，也不会把整个项目登记进去
    const previewUrl = await api.preview.getUrl(filePath)
    if (previewUrl) {
      openWebview(previewUrl)
      return
    }
    // Fallback: file:// 协议（preview server 不可用时）
    const normalized = filePath.replace(/\\/g, '/')
    const url = normalized.startsWith('/') ? `file://${normalized}` : `file:///${normalized}`
    openWebview(url)
  }

  function openWebview(url: string) {
    const normalizedUrl = normalizeWebUrl(url)

    const tabId = `webview::${normalizedUrl}`
    const existing = infoPanelTabs.value.find(t => t.id === tabId)
    if (existing) {
      activeInfoTabId.value = existing.id
      infoPanelVisible.value = true
      return
    }

    const webviewData: WebviewTabData = {
      url: normalizedUrl,
      history: [normalizedUrl],
      historyIndex: 0,
      title: ''
    }

    openInfoTab({
      id: tabId,
      type: 'webview',
      title: normalizedUrl,
      icon: markRaw(Globe),
      data: webviewData,
      closeable: true
    })

    console.log('[AppStore] Webview opened:', normalizedUrl)
  }

  function navigateWebview(url: string) {
    const normalizedUrl = normalizeWebUrl(url)

    const tab = activeInfoTab.value
    if (tab && tab.type === 'webview') {
      const data = tab.data as WebviewTabData
      data.history = data.history.slice(0, data.historyIndex + 1)
      data.history.push(normalizedUrl)
      data.historyIndex = data.history.length - 1
      data.url = normalizedUrl
    }

    console.log('[AppStore] Webview navigated to:', normalizedUrl)
  }

  function goBackWebview() {
    const tab = activeInfoTab.value
    if (tab && tab.type === 'webview') {
      const data = tab.data as WebviewTabData
      if (data.historyIndex > 0) {
        data.historyIndex--
        data.url = data.history[data.historyIndex]
        console.log('[AppStore] Webview go back to:', data.url)
      }
    }
  }

  function goForwardWebview() {
    const tab = activeInfoTab.value
    if (tab && tab.type === 'webview') {
      const data = tab.data as WebviewTabData
      if (data.historyIndex < data.history.length - 1) {
        data.historyIndex++
        data.url = data.history[data.historyIndex]
        console.log('[AppStore] Webview go forward to:', data.url)
      }
    }
  }

  function closeWebview() {
    const tab = activeInfoTab.value
    if (tab && tab.type === 'webview') {
      closeInfoTab(tab.id)
    }
    console.log('[AppStore] Webview closed')
  }

  /**
   * 在右侧面板打开 Office 文件预览（PPT/Word/Excel/PDF）。
   * 默认走 watch 模式：officecli 实时服务器让 LLM 编辑文档时右侧自动刷新；
   * pdf 不支持 watch，回退一次性 HTML 渲染（resolveOfficePreviewMode）。
   */
  function openOfficePreview(filePath: string, previewMode?: 'html' | 'screenshots' | 'watch') {
    const mode = previewMode ?? resolveOfficePreviewMode(filePath)
    officePreviewFile.value = filePath
    officePreviewMode.value = mode
    const fileName = filePath.replace(/\\/g, '/').split('/').pop() || filePath
    openInfoTab({
      id: 'office-preview',
      type: 'office-preview',
      title: fileName,
      icon: markRaw(FileText),
      data: { filePath, mode },
      closeable: true,
    })
  }

  /** 关闭 Office 文件预览 */
  function closeOfficePreview() {
    officePreviewFile.value = ''
    closeInfoTab('office-preview')
  }

  /**
   * 在右侧面板打开图片预览（png/jpg/svg 等，见 artifactFormat.isImagePreviewPath）。
   * 图片本体由 ImageViewer 经 preview server 的 URL 渲染——二进制图走文本 openFile
   * 只会显示乱码，所以入口统一路由到这里。
   */
  function openImageFile(filePath: string) {
    imagePreviewFile.value = filePath
    const fileName = filePath.replace(/\\/g, '/').split('/').pop() || filePath
    openInfoTab({
      id: `image::${filePath}`,
      type: 'image',
      title: fileName,
      icon: markRaw(ImageIcon),
      data: { filePath },
      closeable: true,
    })
  }

  function setWebviewLoading(loading: boolean) {
    isLoading.value = loading
  }

  function setWebviewTitle(title: string) {
    const tab = activeInfoTab.value
    if (tab && tab.type === 'webview') {
      const data = tab.data as WebviewTabData
      data.title = title
      tab.title = title || tab.title
    }
  }

  function openScmDiff(filePath: string, isStaged: boolean = false) {
    const tabId = `diff::${filePath}`
    const existing = infoPanelTabs.value.find(t => t.id === tabId)
    if (existing) {
      activeInfoTabId.value = existing.id
      infoPanelVisible.value = true
      // Keep staged status fresh in case the file was staged/unstaged since the tab was opened
      if (existing.data) {
        (existing.data as ScmDiffTabData).staged = isStaged
      }
      return
    }

    openInfoTab({
      id: tabId,
      type: 'diff',
      title: filePath.split(/[\\/]/).pop() || filePath,
      icon: markRaw(FileDiff),
      data: { filePath, staged: isStaged },
      closeable: true
    })
  }

  function openCommitDiff(commitHash: string, filePath?: string) {
    const tabId = filePath ? `diff::commit::${commitHash}::${filePath}` : `diff::commit::${commitHash}`
    const existing = infoPanelTabs.value.find(t => t.id === tabId)
    if (existing) {
      activeInfoTabId.value = existing.id
      infoPanelVisible.value = true
      return
    }

    openInfoTab({
      id: tabId,
      type: 'diff',
      title: filePath ? filePath.split(/[\\/]/).pop() || filePath : commitHash.slice(0, 8),
      icon: markRaw(FileDiff),
      data: { filePath: filePath ?? '', staged: false, commitHash } as ScmDiffTabData,
      closeable: true
    })
  }

  function getLanguageFromPath(path: string): string {
    const ext = path.split('.').pop()?.toLowerCase() || ''
    const languageMap: Record<string, string> = {
      'ts': 'typescript',
      'tsx': 'typescript',
      'js': 'javascript',
      'jsx': 'javascript',
      'py': 'python',
      'c': 'c',
      'cpp': 'cpp',
      'cc': 'cpp',
      'cxx': 'cpp',
      'h': 'c',
      'hpp': 'cpp',
      'sv': 'verilog',
      'svh': 'verilog',
      'svi': 'verilog',
      'v': 'verilog',
      'vh': 'verilog',
      'md': 'markdown',
      'json': 'json',
      'html': 'html',
      'css': 'css',
      'scss': 'scss',
      'less': 'less',
      'xml': 'xml',
      'yaml': 'yaml',
      'yml': 'yaml',
      'sh': 'bash',
      'bash': 'bash',
      'sql': 'sql',
      'go': 'go',
      'rs': 'rust',
      'java': 'java',
      'kt': 'kotlin',
      'swift': 'swift',
      'rb': 'ruby',
      'php': 'php',
      'vue': 'vue',
      'svelte': 'svelte'
    }
    return languageMap[ext] || 'plaintext'
  }

  return {
    theme,
    sidebarCollapsed,
    infoPanelVisible,
    infoPanelFullscreen,
    toggleInfoPanelFullscreen,
    exitInfoPanelFullscreen,
    fileEditDirtyPath,
    setFileEditDirtyPath,
    panelHome,
    showFileQuickOpen,
    infoPanelMode,
    currentFile,
    currentLine,
    currentEndLine,
    toolDiffData,
    completedToolActions,
    centerTabs,
    activeCenterTab,
    infoPanelTabs,
    activeInfoTabId,
    subagentPanelState,
    activeInfoTab,
    sideTasks,
    activeSideTaskSessionId,
    activeSideTask,
    addSideTask,
    openSideTaskPanel,
    selectSideTask,
    closeSideTask,
    askInSideTask,
    projectRoot,
    showHiddenFiles,
    mode,
    workWorkspace,
    workWorkspaceConfirmed,
    setMode,
    setWorkWorkspace,
    clearWorkWorkspace,
    showSkillsManager,
    showOldSkills,
    showTraceViewer,
    showSettings,
    showMCPManager,
    showAgentManager,
    showExtensions,
    extensionsCategory,
    openExtensions,
    closeExtensions,
    botViewActive,
    enterBotView,
    exitBotView,
    showConnectMobile,
    showCronManager,
    showTodoManager,
    showWorkGallery,
    showWorkOnboarding,
    webviewUrl,
    webviewHistory,
    currentHistoryIndex,
    webviewTitle,
    isLoading,
    isDark,
    pendingInputInjection,
    pushToInput,
    consumeInputInjection,
    toggleTheme,
    setTheme,
    toggleSidebar,
    toggleShowHiddenFiles,
    toggleSettings,
    showInfoPanel,
    openSubagentPanel,
    openWorkerTab,
    closeSubagentPanel,
    hideInfoPanel,
    toggleInfoPanel,
    goPanelHome,
    openTerminalInPanel,
    openArtifactsPanel,
    mountDesignPreviewTab,
    openDesignPreview,
    closeDesignPreview,
    openBlankWebview,
    showToolDiff,
    markToolActionCompleted,
    setCurrentFile,
    updateOpenFileContent,
    openFile,
    resolveSessionPath,
    getLanguageFromPath,
    createTerminalTab,
    openTerminalTab,
    openOrchestrationTab,
    openFactoryTab,
    openSuperAgentTab,
    openRouterTab,
    openWorkflowTab,
    openTeammateTab,
    openTeammateTopicTab,
    openChannelTab,
    openTeammateSettings,
    openChannelSettings,
    closeCenterTab,
    setProjectRoot,
    closeProject,
    openWebview,
    openBrowserPanel,
    openFileInWebview,
    navigateWebview,
    goBackWebview,
    goForwardWebview,
    closeWebview,
    setWebviewLoading,
    setWebviewTitle,
    openInfoTab,
    closeInfoTab,
    closeAllInfoTabs,
    openScmDiff,
    openCommitDiff,
    officePreviewFile,
    officePreviewMode,
    openOfficePreview,
    closeOfficePreview,
    imagePreviewFile,
    openImageFile,
    terminalDockVisible,
    terminalDockMounted,
    terminalDockHeight,
    toggleTerminalDock,
    setTerminalDockHeight
  }
})
