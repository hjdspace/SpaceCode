import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/stores/app'
import { useChatSessionStore } from '@/stores/chatSession'
import { useSettingsStore } from '@/stores/settings'
import { api } from '@/services/electronAPI'
import { recordRecentProjectRoot } from '@/utils/recentProjectRoots'
import { normalizeAbsolutePath } from '@/utils/normalizePath'
import { useDialog } from '@/composables/useDialog'

function dispatchSessionCreated() {
  window.dispatchEvent(new CustomEvent('session-created'))
}

/** openDefaultProject 的 in-flight 去重：连发消息时避免并发创建多个默认项目会话 */
let defaultProjectInFlight: Promise<boolean> | null = null

export type OpenProjectByPathOptions = {
  /** When true (e.g. app menu Open Folder), always start a new session like the legacy menu handler. */
  forceNewSession?: boolean
}

/**
 * Unified flow: pick folder → set app project root → register project → new session + tab.
 */
export function useOpenProjectWorkflow() {
  const { t } = useI18n()
  const appStore = useAppStore()
  const sessionStore = useChatSessionStore()
  const settingsStore = useSettingsStore()
  const { showAlert } = useDialog()

  function syncProjectRootToSettings(path: string) {
    settingsStore.projectRoot = path
    settingsStore.saveSettings()
  }

  async function openProjectFromPicker(): Promise<void> {
    try {
      const result = await api.selectFolder()
      if (result?.canceled || !result.filePaths?.length) return

      const folderPath = result.filePaths[0]
      appStore.setProjectRoot(folderPath)
      recordRecentProjectRoot(folderPath)
      // 用户重新添加一个曾被归档的目录：这一步是显式的找回动作，必须解除归档，
      // 否则新会话仍被 normalSessions 的归档过滤整组藏起来（无归档时静默返回 false）。
      sessionStore.unarchiveWorkspace(folderPath)
      sessionStore.addProject(folderPath)
      syncProjectRootToSettings(folderPath)
      sessionStore.createSession(t('common.newChat'), folderPath)
      dispatchSessionCreated()
    } catch (error) {
      console.error('[useOpenProjectWorkflow] openProjectFromPicker failed:', error)
      await showAlert('Failed to select folder. Please try again.')
    }
  }

  /**
   * Open a known project path (e.g. recent project pill): sync stores, reuse latest session or create one.
   */
  function openProjectByPath(path: string, options?: OpenProjectByPathOptions): void {
    if (!path) return

    try {
      // 会话记录里的 workingDirectory 是归一化过的，这里若拿原始写法（如 `D:\\AI\\SpaceCode`）
      // 去比，就永远匹配不上，于是重复建会话、并把未归一化的路径写进 currentProjectRoot。
      const projectPath = normalizeAbsolutePath(path)
      appStore.setProjectRoot(projectPath)
      recordRecentProjectRoot(projectPath)
      // 同 openProjectFromPicker：显式打开一个目录也要解除归档。
      sessionStore.unarchiveWorkspace(projectPath)
      sessionStore.addProject(projectPath)
      sessionStore.switchProject(projectPath)
      syncProjectRootToSettings(projectPath)

      if (options?.forceNewSession) {
        sessionStore.createSession(t('common.newChat'), projectPath)
        dispatchSessionCreated()
        return
      }

      const inProject = sessionStore.sessions.filter(
        (s) => (s.workingDirectory || '') === projectPath
      )
      if (inProject.length > 0) {
        const latest = [...inProject].sort(
          (a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0)
        )[0]
        sessionStore.selectSession(latest.id)
      } else {
        sessionStore.createSession(t('common.newChat'), projectPath)
        dispatchSessionCreated()
      }
    } catch (error) {
      console.error('[useOpenProjectWorkflow] openProjectByPath failed:', error)
    }
  }

  /**
   * Open the default workspace (文档/SpaceCode) without a picker:
   * used when the user sends a message before selecting any project folder.
   * Returns false when the default workspace is unavailable (caller should abort the send).
   */
  function openDefaultProject(): Promise<boolean> {
    if (defaultProjectInFlight) return defaultProjectInFlight

    defaultProjectInFlight = (async () => {
      try {
        const dir = await api.ensureDefaultWorkspace()
        if (!dir) {
          await showAlert(t('welcomeNoProject.defaultWorkspaceFailed'))
          return false
        }

        appStore.setProjectRoot(dir)
        recordRecentProjectRoot(dir)
        sessionStore.addProject(dir)
        sessionStore.switchProject(dir)
        syncProjectRootToSettings(dir)
        sessionStore.createSession(t('common.newChat'), dir)
        dispatchSessionCreated()
        return true
      } catch (error) {
        console.error('[useOpenProjectWorkflow] openDefaultProject failed:', error)
        await showAlert(t('welcomeNoProject.defaultWorkspaceFailed'))
        return false
      } finally {
        defaultProjectInFlight = null
      }
    })()

    return defaultProjectInFlight
  }

  return {
    openProjectFromPicker,
    openProjectByPath,
    openDefaultProject,
  }
}
