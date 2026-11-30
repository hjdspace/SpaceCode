/**
 * splitLayout store — 中央区分屏布局
 *
 * 使用二叉分割树（Binary Split Tree）表达分屏：
 *  - Leaf  节点：一个具体的可视面板（绑定到一个 centerTab，即会话或终端）
 *  - Split 节点：两个孩子 + 方向（row=左右 / column=上下）+ 比例
 *
 * 该结构天然支持单屏 / 左右 / 上下 / L 形 / 2×2 十字等所有 ≤ 4 leaf 组合。
 *
 * 阶段约定：
 *  - 阶段 2：默认仅 1 个 leaf（content kind='main'）→ 行为等价于改造前。
 *  - 阶段 3：splitPane / closePane / setSplitRatio 启用；最多 4 leaf。
 *  - 阶段 4：跨进程持久化 + activePane 同步 chatStore.currentSessionId。
 */

import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

/** Leaf 承载的内容类型 */
export type PaneContentKind = 'main' | 'session' | 'terminal' | 'empty'

export interface PaneContent {
  kind: PaneContentKind
  /**
   * 关联的 centerTab id。
   * - kind='main'    → null（兼容 App.vue 现有 `centerTabs[0]='chat'` 单屏模式，由 leaf 内部根据 appStore.activeCenterTab 决定具体内容）
   * - kind='session' → `session-<sessionId>` 或 'chat'
   * - kind='terminal'→ `terminal-<n>`
   * - kind='empty'   → null（等待用户挑选）
   */
  tabId: string | null
}

export interface PaneLeaf {
  type: 'leaf'
  id: string
  content: PaneContent
}

export interface PaneSplit {
  type: 'split'
  id: string
  direction: 'row' | 'column'
  /** 第一个孩子占整段长度的比例，0~1 */
  ratio: number
  children: [PaneNode, PaneNode]
}

export type PaneNode = PaneLeaf | PaneSplit

const STORAGE_KEY = 'app_split_layout'
const MAX_LEAVES = 4

function uuid(): string {
  // crypto.randomUUID 在所有目标 Electron 版本均可用
  try {
    return crypto.randomUUID()
  } catch {
    return 'pane-' + Math.random().toString(36).slice(2) + Date.now().toString(36)
  }
}

function makeLeaf(content: PaneContent = { kind: 'main', tabId: null }): PaneLeaf {
  return { type: 'leaf', id: uuid(), content }
}

function isLeaf(node: PaneNode): node is PaneLeaf {
  return node.type === 'leaf'
}

/** 收集所有 leaf 节点（前序遍历） */
export function collectLeaves(node: PaneNode, acc: PaneLeaf[] = []): PaneLeaf[] {
  if (isLeaf(node)) {
    acc.push(node)
  } else {
    collectLeaves(node.children[0], acc)
    collectLeaves(node.children[1], acc)
  }
  return acc
}

export function countLeaves(node: PaneNode): number {
  return collectLeaves(node).length
}

/** 找到指定 paneId 所在节点（DFS） */
export function findLeaf(root: PaneNode, paneId: string): PaneLeaf | null {
  if (isLeaf(root)) return root.id === paneId ? root : null
  return findLeaf(root.children[0], paneId) ?? findLeaf(root.children[1], paneId)
}

/** 找到 paneId 的父 split + 自身索引 0/1（用于 closePane 提升兄弟节点）。
 *  同时支持 leaf 和 split 节点 id。 */
function findParent(
  root: PaneNode,
  paneId: string,
  parent: PaneSplit | null = null,
  index = -1,
): { parent: PaneSplit | null; index: number } | null {
  // 匹配当前节点自身（可能是 split 节点）
  if (root.id === paneId) {
    return { parent, index }
  }
  if (isLeaf(root)) return null
  // root 是 split → 递归孩子
  for (let i = 0; i < 2; i++) {
    const r = findParent(root.children[i], paneId, root, i)
    if (r) return r
  }
  return null
}

/**
 * 把 centerTab id 解析成 leaf 内容，用于固化 kind='main'（跟随全局标签）的 leaf。
 * 'chat' 只是「跟随当前会话」的别名，必须展开成具体 session —— 否则固化后的 leaf
 * 仍随 currentSessionId 变化，等于没分屏。
 */
export function contentForTab(tabId: string, currentSessionId: string): PaneContent {
  const resolvedTabId = tabId === 'chat' && currentSessionId ? `session-${currentSessionId}` : tabId
  const kind: PaneContentKind = resolvedTabId.startsWith('terminal-') ? 'terminal' : 'session'
  return { kind, tabId: resolvedTabId }
}

/** 简单深拷贝（结构体里没有响应式 / Symbol，JSON 足够） */
function clone<T>(v: T): T {
  return JSON.parse(JSON.stringify(v))
}

/** 持久化 JSON 反序列化结果的宽松形状，isValidNode 据此逐字段校验。 */
interface RawPaneNode {
  type?: unknown
  id?: unknown
  content?: unknown
  direction?: unknown
  ratio?: unknown
  children?: unknown
}

function isValidNode(n: unknown): n is PaneNode {
  if (!n || typeof n !== 'object') return false
  const node = n as RawPaneNode
  if (node.type === 'leaf') {
    const content = node.content as { kind?: unknown } | null
    return typeof node.id === 'string' && !!content && typeof content.kind === 'string'
  }
  if (node.type === 'split') {
    return (
      typeof node.id === 'string' &&
      (node.direction === 'row' || node.direction === 'column') &&
      typeof node.ratio === 'number' &&
      Array.isArray(node.children) &&
      node.children.length === 2 &&
      isValidNode(node.children[0]) &&
      isValidNode(node.children[1])
    )
  }
  return false
}

function defaultRoot(): PaneLeaf {
  // 默认 leaf 内容为 'main'：意为「跟随 appStore.activeCenterTab 渲染」，等价于改造前的单屏行为。
  return makeLeaf({ kind: 'main', tabId: null })
}

function containsSessionPane(node: PaneNode): boolean {
  if (isLeaf(node)) return node.content.kind === 'session'
  return containsSessionPane(node.children[0]) || containsSessionPane(node.children[1])
}

function clearSessionPanes(node: PaneNode): PaneNode {
  if (isLeaf(node)) {
    return node.content.kind === 'session'
      ? { ...node, content: { kind: 'empty', tabId: null } }
      : node
  }
  return {
    ...node,
    children: [clearSessionPanes(node.children[0]), clearSessionPanes(node.children[1])],
  }
}

function loadRootFromStorage(): PaneNode {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return defaultRoot()
    const parsed = JSON.parse(raw)
    if (parsed && isValidNode(parsed)) {
      // 限制 leaf ≤ 4，保护：超出则丢弃
      if (countLeaves(parsed) <= MAX_LEAVES) {
        // Session tabs are not persisted alongside the layout. Restoring a
        // session pane here would make SplitContainer select a historical
        // session during startup and hydrate its JSONL before the first paint.
        // Historical sessions are opened explicitly from the sidebar instead.
        const startupRoot = containsSessionPane(parsed) ? clearSessionPanes(parsed) : parsed
        const allEmpty = collectLeaves(startupRoot).every(l => l.content.kind === 'empty')
        if (!allEmpty) return startupRoot
      }
    }
  } catch { /* ignore */ }
  return defaultRoot()
}

export const useSplitLayoutStore = defineStore('splitLayout', () => {
  const root = ref<PaneNode>(loadRootFromStorage())
  const activePaneId = ref<string | null>(isLeaf(root.value) ? root.value.id : (collectLeaves(root.value)[0]?.id ?? null))

  // ─── Derived ────────────────────────────────────────────────────────────
  const leaves = computed<PaneLeaf[]>(() => collectLeaves(root.value))
  const leafCount = computed(() => leaves.value.length)
  const canSplit = computed(() => leafCount.value < MAX_LEAVES)
  const isSingleLeaf = computed(() => leafCount.value === 1)
  const activePane = computed<PaneLeaf | null>(() => {
    if (!activePaneId.value) return null
    return findLeaf(root.value, activePaneId.value)
  })

  // ─── Persistence ────────────────────────────────────────────────────────
  let _saveScheduled = false
  function saveSoon() {
    if (_saveScheduled) return
    _saveScheduled = true
    setTimeout(() => {
      _saveScheduled = false
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(root.value))
      } catch { /* ignore */ }
    }, 50)
  }

  // ─── Mutations ──────────────────────────────────────────────────────────

  /** 设置整棵树（持久化、校验） */
  function setRoot(node: PaneNode) {
    if (!isValidNode(node)) return
    if (countLeaves(node) > MAX_LEAVES) return
    root.value = clone(node)
    if (!activePaneId.value || !findLeaf(root.value, activePaneId.value)) {
      activePaneId.value = collectLeaves(root.value)[0]?.id ?? null
    }
    saveSoon()
  }

  /** 重置为单 leaf 默认布局 */
  function resetToSingle(content?: PaneContent) {
    const leaf = makeLeaf(content ?? { kind: 'main', tabId: null })
    root.value = leaf
    activePaneId.value = leaf.id
    saveSoon()
  }

  /** 替换 leaf 的内容（用于把某个 Tab 放入指定 pane） */
  function setPaneContent(paneId: string, content: PaneContent) {
    const leaf = findLeaf(root.value, paneId)
    if (!leaf) return
    leaf.content = clone(content)
    saveSoon()
  }

  function setActivePane(paneId: string) {
    if (findLeaf(root.value, paneId)) {
      activePaneId.value = paneId
    }
  }

  /**
   * 在指定 leaf 处插入分屏：当前 leaf 与新 leaf 成为同一个 split 的两个孩子。
   * - position='right'/'bottom' → 新 leaf 在第二个孩子
   * - position='left' /'top'    → 新 leaf 在第一个孩子
   * 已达最大 leaf 数时返回 null。
   */
  function splitPane(
    paneId: string,
    position: 'left' | 'right' | 'top' | 'bottom',
    newContent: PaneContent = { kind: 'empty', tabId: null },
  ): string | null {
    if (!canSplit.value) return null
    const target = findLeaf(root.value, paneId)
    if (!target) return null

    const direction: 'row' | 'column' = (position === 'left' || position === 'right') ? 'row' : 'column'
    const newLeaf = makeLeaf(newContent)
    const insertFirst = position === 'left' || position === 'top'

    const newSplit: PaneSplit = {
      type: 'split',
      id: uuid(),
      direction,
      ratio: 0.5,
      children: insertFirst ? [newLeaf, target] : [target, newLeaf],
    }

    if (root.value === target || (isLeaf(root.value) && root.value.id === target.id)) {
      root.value = newSplit
    } else {
      const found = findParent(root.value, paneId)
      if (!found || !found.parent) return null
      found.parent.children[found.index] = newSplit
    }

    activePaneId.value = newLeaf.id
    saveSoon()
    return newLeaf.id
  }

  /**
   * 把会话放进一个 pane 并聚焦（侧边栏「分屏」入口）。
   *
   * 已绑该 tabId 的 leaf 只聚焦不重开；基准 leaf 为空槽时直接填充；
   * 已达 MAX_LEAVES 时退化成在基准 leaf 内打开。
   *
   * @param tabId 目标会话的 centerTab id（`session-<id>`）
   * @param followedGlobalTab 全局标签快照：基准 leaf 为 'main' 时它实际跟随的内容，
   *                          必须在调用方切换会话之前取，否则两个 leaf 会绑到同一会话
   * @returns 承载该会话的 pane id；无可用 leaf 时返回 null
   */
  function openSessionPane(
    tabId: string,
    followedGlobalTab: { activeCenterTab: string; currentSessionId: string },
  ): string | null {
    const existing = leaves.value.find(l => l.content.tabId === tabId)
    if (existing) {
      setActivePane(existing.id)
      return existing.id
    }

    const base = activePane.value ?? leaves.value[0]
    if (!base) return null

    if (base.content.kind === 'main') {
      const { activeCenterTab, currentSessionId } = followedGlobalTab
      setPaneContent(base.id, contentForTab(activeCenterTab, currentSessionId))
    }

    if (base.content.kind === 'empty') {
      setPaneContent(base.id, { kind: 'session', tabId })
      setActivePane(base.id)
      return base.id
    }

    const newPaneId = splitPane(base.id, 'right', { kind: 'session', tabId })
    if (newPaneId) return newPaneId

    setPaneContent(base.id, { kind: 'session', tabId })
    setActivePane(base.id)
    return base.id
  }

  /** 关闭 pane：移除 leaf，把兄弟节点提升至父节点位置（split → leaf 或保留 split）。
   *
   *  注意：`findParent` 现在同时匹配 leaf 和 split 节点，因此
   *  `findParent(root.value, found.parent.id)` 可以正确找到祖父 split。 */
  function closePane(paneId: string) {
    const found = findParent(root.value, paneId)
    if (!found) return
    if (!found.parent) {
      // 关闭最后一个 leaf → 回退到默认 root
      resetToSingle()
      return
    }
    const sibling = found.parent.children[1 - found.index]
    // 找祖父并替换
    const grand = findParent(root.value, found.parent.id)
    if (grand && grand.parent) {
      grand.parent.children[grand.index] = sibling
    } else {
      // parent 就是根
      root.value = sibling
    }
    // 修正 activePane
    if (activePaneId.value === paneId) {
      activePaneId.value = collectLeaves(root.value)[0]?.id ?? null
    }
    saveSoon()
  }

  /** 调整 split 比例（拖拽分隔条） */
  function setSplitRatio(splitId: string, ratio: number) {
    const r = Math.min(0.9, Math.max(0.1, ratio))
    const walk = (n: PaneNode): boolean => {
      if (isLeaf(n)) return false
      if (n.id === splitId) {
        n.ratio = r
        return true
      }
      return walk(n.children[0]) || walk(n.children[1])
    }
    if (walk(root.value)) saveSoon()
  }

  /**
   * 当 centerTab 被关闭时调用，把所有引用该 tabId 的 leaf 重置为 empty。
   * 如果重置后所有 leaf 都变成 empty → 恢复为默认 root（kind='main'），
   * 避免用户陷入「空 pane 死锁」。
   */
  function clearLeavesForTab(tabId: string) {
    let changed = false
    for (const leaf of collectLeaves(root.value)) {
      if (leaf.content.tabId === tabId) {
        leaf.content = { kind: 'empty', tabId: null }
        changed = true
      }
    }
    if (changed) {
      // 检查是否所有 leaf 都是 empty
      const allEmpty = collectLeaves(root.value).every(l => l.content.kind === 'empty')
      if (allEmpty) {
        resetToSingle()
        return
      }
      // 修正 activePane：如果指向被清空的 leaf 则跳转
      const pa = activePaneId.value
      if (pa && findLeaf(root.value, pa)?.content.kind === 'empty') {
        const next = collectLeaves(root.value).find(l => l.content.kind !== 'empty')
        activePaneId.value = next?.id ?? null
      }
      saveSoon()
    }
  }

  return {
    // state
    root,
    activePaneId,
    // getters
    leaves,
    leafCount,
    canSplit,
    isSingleLeaf,
    activePane,
    // mutations
    setRoot,
    resetToSingle,
    setPaneContent,
    setActivePane,
    splitPane,
    openSessionPane,
    closePane,
    setSplitRatio,
    clearLeavesForTab,
    // constants
    MAX_LEAVES,
  }
})
