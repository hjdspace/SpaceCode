import { electronAPI } from './_context'
import type { MarketplaceSkill, Skill } from '../../../electron/skills/skillsService'

/** skills:scan-local-library 响应（主进程 LocalSkill/LocalSkillBundle/LocalSkillPack 未导出，此处同构镜像） */
export interface LocalLibrarySkill {
  name: string
  description: string
  content: string
  category: string
  tags?: string[]
  sourceDir: string
  skillPath: string
  isInstalled: boolean
  installedScope?: 'global' | 'project'
  installedAt?: Date
  bundleId?: string
  bundleName?: string
  packId?: string
  packName?: string
  packCategory?: string
}

export interface LocalLibraryPack {
  id: string
  name: string
  description?: string
  category: string
  packDir: string
  categories: Array<{ name: string; skillCount: number }>
  skillCount: number
  installedCount: number
}

export interface LocalLibraryBundle {
  id: string
  name: string
  version?: string
  description?: string
  author?: string
  homepage?: string
  license?: string
  keywords?: string[]
  category: string
  bundleDir: string
  hasHooks: boolean
  hasCommands: boolean
  hasAgents: boolean
  skillCount: number
  isInstalled: boolean
  installedScope?: 'global' | 'project' | 'mixed'
}

export interface LocalLibraryPayload {
  skills: LocalLibrarySkill[]
  bundles: LocalLibraryBundle[]
  packs: LocalLibraryPack[]
}

export const skills = {
  getSkills: (cwd?: string): Promise<{ skills: Skill[] }> =>
    // type-assertion: electronAPI 面向 IPC 透传声明为 unknown，主进程返回 { skills: Skill[] }
    (electronAPI?.skills?.getSkills(cwd) || Promise.resolve({ skills: [] })) as Promise<{ skills: Skill[] }>,
  getBundledSkills: (): Promise<{ skills: Skill[] }> =>
    (electronAPI?.skills?.getBundledSkills() || Promise.resolve({ skills: [] })) as Promise<{ skills: Skill[] }>,
  createSkill: (name: string, scope: string, content: string, cwd?: string): Promise<{ skill: Skill } | null> =>
    (electronAPI?.skills?.createSkill(name, scope, content, cwd) || Promise.resolve(null)) as Promise<{ skill: Skill } | null>,
  saveSkill: (skill: Skill, content: string): Promise<{ skill: Skill } | null> =>
    (electronAPI?.skills?.saveSkill(skill, content) || Promise.resolve(null)) as Promise<{ skill: Skill } | null>,
  deleteSkill: (filePath: string): Promise<void> =>
    electronAPI?.skills?.deleteSkill(filePath) || Promise.resolve(),
  setSkillEnabled: (filePath: string, enabled: boolean, cwd?: string): Promise<{ success: boolean; filePath: string; enabled: boolean }> =>
    (electronAPI?.skills?.setSkillEnabled(filePath, enabled, cwd) || Promise.resolve({ success: false, filePath, enabled })) as Promise<{ success: boolean; filePath: string; enabled: boolean }>,
  searchMarketplace: (query: string): Promise<{ skills: MarketplaceSkill[]; fallback?: boolean }> =>
    (electronAPI?.skills?.searchMarketplace(query) || Promise.resolve({ skills: [] })) as Promise<{ skills: MarketplaceSkill[]; fallback?: boolean }>,
  installMarketplaceSkill: (source: string, skillId: string, global: boolean, cwd?: string): Promise<{ success: boolean; logs: string[]; installPath?: string; error?: string }> =>
    // type-assertion: electronAPI 面向 IPC 透传声明为 unknown，主进程返回 { success, logs, installPath?, error? }
    (electronAPI?.skills?.installMarketplaceSkill(source, skillId, global, cwd) || Promise.resolve({ success: false })) as Promise<{ success: boolean; logs: string[]; installPath?: string; error?: string }>,
  uninstallMarketplaceSkill: (skillName: string, global: boolean, cwd?: string): Promise<void> =>
    electronAPI?.skills?.uninstallMarketplaceSkill(skillName, global, cwd) || Promise.resolve(),
  fetchMarketplaceReadme: async (source: string, skillId: string): Promise<string | null> => {
    const result = await (electronAPI?.skills?.fetchMarketplaceReadme(source, skillId) || Promise.resolve(null))
    if (typeof result === 'string') return result
    if (result && typeof result === 'object' && 'content' in result) {
      const content = (result as { content?: unknown }).content
      return typeof content === 'string' ? content : null
    }
    return null
  },
  scanLocalLibrary: (dirPaths: string[], cwd?: string): Promise<LocalLibraryPayload> =>
    // type-assertion: 主进程返回 { skills, bundles, packs }（LocalSkill 等未导出，镜像见上）
    (electronAPI?.skills?.scanLocalLibrary(dirPaths, cwd) || Promise.resolve({ skills: [], bundles: [] })) as Promise<LocalLibraryPayload>,
  installLocal: (skillName: string, scope: string, cwd?: string, skillPath?: string): Promise<void> =>
    electronAPI?.skills?.installLocal(skillName, scope, cwd, skillPath) || Promise.resolve(),
  installLocalSkillsBatch: (
    skills: Array<{ name: string; skillPath?: string }>,
    scope: string,
    cwd?: string
  ): Promise<{ results: Array<{ name: string; success: boolean; error?: string }> }> =>
    electronAPI?.skills?.installLocalSkillsBatch(skills, scope, cwd) ||
    Promise.resolve({ results: skills.map((s) => ({ name: s.name, success: false, error: 'electronAPI unavailable' })) }),
  uninstallLocal: (skillName: string, cwd?: string): Promise<void> =>
    electronAPI?.skills?.uninstallLocal(skillName, cwd) || Promise.resolve(),
  installLocalBundle: (bundleId: string, scope: string, cwd?: string): Promise<void> =>
    electronAPI?.skills?.installLocalBundle(bundleId, scope, cwd) || Promise.resolve(),
  uninstallLocalBundle: (bundleName: string, cwd?: string): Promise<void> =>
    electronAPI?.skills?.uninstallLocalBundle(bundleName, cwd) || Promise.resolve(),
  addCustomDir: (dirPath: string): Promise<void> =>
    electronAPI?.skills?.addCustomDir(dirPath) || Promise.resolve(),
  removeCustomDir: (dirPath: string): Promise<void> =>
    electronAPI?.skills?.removeCustomDir(dirPath) || Promise.resolve(),
  getCustomDirs: (): Promise<{ directories: string[] }> =>
    (electronAPI?.skills?.getCustomDirs() || Promise.resolve({ directories: [] })) as Promise<{ directories: string[] }>,
}
