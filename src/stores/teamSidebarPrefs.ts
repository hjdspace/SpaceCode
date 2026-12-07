/**
 * Bot 工作台侧边栏偏好：置顶与隐藏（openbot 同款，纯本地持久化）。
 *
 * 置顶是跨助手/频道的统一顺序数组；隐藏只针对个人助手。两者都是本机 UI 偏好，
 * 不写团队库 —— 与 openbot 的 localStorage 语义一致。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'

const STORAGE_KEY = 'spacecode:team-sidebar-prefs:v1'

export type PinnedSidebarItem =
  | { kind: 'agent'; id: string }
  | { kind: 'channel'; id: string }

interface SidebarPrefsSnapshot {
  pinned: PinnedSidebarItem[]
  hiddenAgents: string[]
}

function readSnapshot(): SidebarPrefsSnapshot {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return { pinned: [], hiddenAgents: [] }
    const parsed = JSON.parse(raw) as Partial<SidebarPrefsSnapshot>
    const pinned = Array.isArray(parsed.pinned)
      ? parsed.pinned.filter(
          (entry): entry is PinnedSidebarItem =>
            !!entry
            && (entry.kind === 'agent' || entry.kind === 'channel')
            && typeof entry.id === 'string'
            && entry.id.length > 0,
        )
      : []
    const hiddenAgents = Array.isArray(parsed.hiddenAgents)
      ? parsed.hiddenAgents.filter((id): id is string => typeof id === 'string' && id.length > 0)
      : []
    return { pinned, hiddenAgents }
  } catch {
    return { pinned: [], hiddenAgents: [] }
  }
}

function pinnedKey(item: PinnedSidebarItem): string {
  return `${item.kind}:${item.id}`
}

export const useTeamSidebarPrefsStore = defineStore('teamSidebarPrefs', () => {
  const initial = readSnapshot()
  const pinned = ref<PinnedSidebarItem[]>(initial.pinned)
  const hiddenAgents = ref<string[]>(initial.hiddenAgents)

  function persist(): void {
    try {
      localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ pinned: pinned.value, hiddenAgents: hiddenAgents.value }),
      )
    } catch {
      /* localStorage 不可用时退化为会话级偏好 */
    }
  }

  function isPinned(kind: PinnedSidebarItem['kind'], id: string): boolean {
    const key = `${kind}:${id}`
    return pinned.value.some((entry) => pinnedKey(entry) === key)
  }

  function pin(kind: PinnedSidebarItem['kind'], id: string): void {
    if (isPinned(kind, id)) return
    pinned.value = [...pinned.value, { kind, id }]
    persist()
  }

  function unpin(kind: PinnedSidebarItem['kind'], id: string): void {
    const key = `${kind}:${id}`
    if (!pinned.value.some((entry) => pinnedKey(entry) === key)) return
    pinned.value = pinned.value.filter((entry) => pinnedKey(entry) !== key)
    persist()
  }

  function togglePin(kind: PinnedSidebarItem['kind'], id: string): void {
    if (isPinned(kind, id)) unpin(kind, id)
    else pin(kind, id)
  }

  /** 置顶顺序（统一数组，跨助手与频道）。 */
  function pinnedItems(): PinnedSidebarItem[] {
    return pinned.value
  }

  function isAgentHidden(agentId: string): boolean {
    return hiddenAgents.value.includes(agentId)
  }

  /** 隐藏助手；同时取消置顶，避免它从两个列表里都消失。 */
  function hideAgent(agentId: string): void {
    if (!isAgentHidden(agentId)) {
      hiddenAgents.value = [...hiddenAgents.value, agentId]
    }
    unpin('agent', agentId)
    persist()
  }

  function restoreAgent(agentId: string): void {
    if (!isAgentHidden(agentId)) return
    hiddenAgents.value = hiddenAgents.value.filter((id) => id !== agentId)
    persist()
  }

  /** 删除实体后清理本地偏好里的悬空引用。 */
  function forget(kind: PinnedSidebarItem['kind'], id: string): void {
    unpin(kind, id)
    if (kind === 'agent' && isAgentHidden(id)) {
      hiddenAgents.value = hiddenAgents.value.filter((entry) => entry !== id)
      persist()
    }
  }

  return {
    pinned,
    hiddenAgents,
    isPinned,
    pin,
    unpin,
    togglePin,
    pinnedItems,
    isAgentHidden,
    hideAgent,
    restoreAgent,
    forget,
  }
})
