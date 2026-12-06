/**
 * 频道 store（PA-18 #147, PA-19 #148）：Renderer 侧频道投影与消息收发。
 *
 * 侧边栏投影：通过 `team.command` 发送 `team.channel.sidebarProjection` 获取活跃频道列表，
 * 每个频道携带成员、最后消息与当前用户未读数。
 *
 * 频道会话（PA-19）：
 * - `loadMessages` 分页加载频道消息并转为 Message[] 供 MessageList 渲染
 * - `sendMessage` 在频道发消息（人类用户身份），后续 @ 触发由视图层处理
 * - `loadOlder` 加载更早的历史分页
 * - `markRead` 将已读位推到最新 seq，未读清零
 *
 * 非桌面桥接返回空列表。
 */
import { defineStore } from 'pinia'
import { ref, reactive } from 'vue'
import { api } from '@/services/electronAPI'
import type {
  ChannelSidebarItem,
  ChannelMessageSummary,
  ChannelMessagePage,
  ChannelTaskSummary,
  ChannelTaskStatus,
} from '@/shared/channels/team'
import type { Message } from '@/types'

/** 频道消息缓存：channelId → 消息列表 + 分页状态 */
interface ChannelMessageCache {
  messages: Message[]
  hasMore: boolean
  oldestSeq: number | null
  loading: boolean
}

function createCache(): ChannelMessageCache {
  return {
    messages: [],
    hasMore: false,
    oldestSeq: null,
    loading: false,
  }
}

/** 将 ChannelMessageSummary 转为 Message（供 MessageList 渲染） */
function summaryToMessage(msg: ChannelMessageSummary): Message {
  const isUser = msg.authorKind === 'human'
  return {
    id: msg.id,
    role: isUser ? 'user' : 'assistant',
    content: msg.body,
    timestamp: new Date(msg.createdAt).getTime(),
    metadata: {
      authorId: msg.authorId,
      authorKind: msg.authorKind,
      channelId: msg.channelId,
      seq: msg.seq,
      replyToMessageId: msg.replyToMessageId,
    },
  }
}

export const useChannelStore = defineStore('channel', () => {
  const channels = ref<ChannelSidebarItem[]>([])
  const loaded = ref(false)
  let loading: Promise<void> | null = null

  /** 频道消息缓存：channelId → 缓存对象 */
  const messageCache = reactive<Record<string, ChannelMessageCache>>({})

  /** 幂等加载：首个调用拉取侧边栏投影；后续调用共享同一次加载。 */
  function ensureLoaded(): Promise<void> {
    if (loading) return loading
    if (loaded.value) return Promise.resolve()
    loading = (async () => {
      try {
        const result = await api.team.command({
          type: 'team.channel.sidebarProjection',
        })
        if (result.ok) {
          channels.value = result.value as ChannelSidebarItem[]
        }
        loaded.value = true
      } catch (err) {
        loading = null
        console.warn('[channel] failed to load sidebar projection:', err)
      }
    })()
    return loading
  }

  /** 刷新投影（频道消息变化后重拉）。 */
  async function refresh(): Promise<void> {
    loading = null
    loaded.value = false
    await ensureLoaded()
  }

  /** 根据 id 获取频道投影项。 */
  function channelById(id: string): ChannelSidebarItem | undefined {
    return channels.value.find((item) => item.channel.id === id)
  }

  // ── 频道消息（PA-19 #148） ────────────────────────────────────────────

  /** 确保缓存对象存在 */
  function ensureCache(channelId: string): ChannelMessageCache {
    if (!messageCache[channelId]) {
      messageCache[channelId] = createCache()
    }
    return messageCache[channelId]
  }

  /**
   * 加载频道最新一页消息（挂载频道 tab 时调用）。
   * 结果写入缓存，视图通过 getMessages 读取。
   */
  async function loadMessages(channelId: string): Promise<void> {
    const cache = ensureCache(channelId)
    if (cache.loading) return
    if (cache.messages.length > 0) return // 已加载过
    cache.loading = true
    try {
      const result = await api.team.command({
        type: 'team.channel.loadMessages',
        channelId,
      })
      if (result.ok) {
        const page = result.value as ChannelMessagePage
        cache.messages = page.messages.map(summaryToMessage)
        cache.hasMore = page.hasMore
        cache.oldestSeq = page.oldestSeq
      }
    } catch (err) {
      console.warn('[channel] failed to load messages:', err)
    } finally {
      cache.loading = false
    }
  }

  /** 加载更早的历史分页（用户点击「加载更早」时调用）。 */
  async function loadOlder(channelId: string): Promise<void> {
    const cache = ensureCache(channelId)
    if (cache.loading || !cache.hasMore || cache.oldestSeq === null) return
    cache.loading = true
    try {
      const result = await api.team.command({
        type: 'team.channel.loadMessages',
        channelId,
        beforeSeq: cache.oldestSeq,
      })
      if (result.ok) {
        const page = result.value as ChannelMessagePage
        const older = page.messages.map(summaryToMessage)
        cache.messages = [...older, ...cache.messages]
        cache.hasMore = page.hasMore
        cache.oldestSeq = page.oldestSeq
      }
    } catch (err) {
      console.warn('[channel] failed to load older messages:', err)
    } finally {
      cache.loading = false
    }
  }

  /** 获取频道的消息列表（响应式）。 */
  function getMessages(channelId: string): Message[] {
    return ensureCache(channelId).messages
  }

  /** 频道是否有更早的历史可加载。 */
  function hasOlderHistory(channelId: string): boolean {
    const cache = messageCache[channelId]
    return !!cache?.hasMore
  }

  /** 频道消息是否正在加载。 */
  function isLoadingMessages(channelId: string): boolean {
    return !!messageCache[channelId]?.loading
  }

  /**
   * 在频道发消息（人类用户身份）。
   * 消息落库后追加到本地缓存，并刷新侧边栏投影（最后消息/未读）。
   * @returns 发送是否成功
   */
  async function sendMessage(
    channelId: string,
    body: string,
    authorId: string = 'local-user',
  ): Promise<ChannelMessageSummary | null> {
    return persistMessage(channelId, body, authorId, 'human')
  }

  /** 将助手回复写入频道，并关联触发它的原消息。 */
  async function sendAgentMessage(
    channelId: string,
    body: string,
    authorId: string,
    replyToMessageId: string,
  ): Promise<ChannelMessageSummary | null> {
    return persistMessage(channelId, body, authorId, 'agent', replyToMessageId)
  }

  async function persistMessage(
    channelId: string,
    body: string,
    authorId: string,
    authorKind: 'human' | 'agent',
    replyToMessageId?: string,
  ): Promise<ChannelMessageSummary | null> {
    const messageId = crypto.randomUUID()
    try {
      const result = await api.team.command({
        type: 'team.channel.sendMessage',
        channelId,
        messageId,
        authorId,
        authorKind,
        body,
        replyToMessageId,
      })
      if (result.ok) {
        const summary = result.value as ChannelMessageSummary
        const cache = ensureCache(channelId)
        cache.messages.push(summaryToMessage(summary))
        // 刷新侧边栏投影（最后消息更新）
        void refresh()
        return summary
      }
      return null
    } catch (err) {
      console.warn('[channel] failed to send message:', err)
      return null
    }
  }

  /**
   * 标记频道已读：把当前用户已读位推到最新消息 seq，本地立即清零未读。
   * 后端 markRead 返回的 throughSeq 与 unreadCount 写回投影。
   */
  async function markRead(channelId: string): Promise<void> {
    const item = channelById(channelId)
    if (!item) return
    const throughSeq = item.lastMessage?.seq ?? 0
    // 本地立即清零（乐观更新）
    item.unreadCount = 0
    try {
      const result = await api.team.command({
        type: 'team.channel.markRead',
        channelId,
        memberId: 'local-user',
        throughSeq,
      })
      if (result.ok) {
        const value = result.value as { unreadCount: number }
        item.unreadCount = value.unreadCount
      }
    } catch (err) {
      console.warn('[channel] markRead failed:', err)
    }
  }

  // ── 频道任务（PA-20 #149） ────────────────────────────────────────────

  /** 频道任务缓存：channelId → 任务列表 */
  const taskCache = reactive<Record<string, ChannelTaskSummary[]>>({})

  /** 加载频道任务列表。 */
  async function loadTasks(channelId: string): Promise<void> {
    try {
      const result = await api.team.command({
        type: 'team.channel.listTasks',
        channelId,
      })
      if (result.ok) {
        taskCache[channelId] = result.value as ChannelTaskSummary[]
      }
    } catch (err) {
      console.warn('[channel] failed to load tasks:', err)
    }
  }

  /** 获取频道的任务列表（响应式）。 */
  function getTasks(channelId: string): ChannelTaskSummary[] {
    return taskCache[channelId] ?? []
  }

  /**
   * 在频道中指派任务（PA-20 #149）。
   * @returns 创建的任务，失败返回 null
   */
  async function assignTask(
    channelId: string,
    title: string,
    body: string,
    assigneeId: string,
    assignerId: string = 'local-user',
    escalateToRouter: boolean = false,
    sourceMessageId: string | null = null,
  ): Promise<ChannelTaskSummary | null> {
    try {
      const result = await api.team.command({
        type: 'team.channel.assignTask',
        channelId,
        title,
        body,
        assignerId,
        assigneeId,
        escalateToRouter,
        sourceMessageId,
      })
      if (result.ok) {
        const task = result.value as ChannelTaskSummary
        if (!taskCache[channelId]) taskCache[channelId] = []
        taskCache[channelId].push(task)
        void refresh()
        return task
      }
      return null
    } catch (err) {
      console.warn('[channel] failed to assign task:', err)
      return null
    }
  }

  /**
   * 更新频道任务状态（PA-20 #149）。
   * 用于任务状态变化实时反映在频道与工单卡。
   */
  async function updateTaskStatus(
    channelId: string,
    taskId: string,
    status: ChannelTaskStatus,
    ticketId?: string | null,
  ): Promise<void> {
    try {
      const result = await api.team.command({
        type: 'team.channel.updateTaskStatus',
        channelId,
        taskId,
        status,
        ticketId,
      })
      if (result.ok) {
        const updated = result.value as ChannelTaskSummary
        const tasks = taskCache[channelId]
        if (tasks) {
          const idx = tasks.findIndex((t) => t.id === taskId)
          if (idx >= 0) tasks[idx] = updated
        }
        void refresh()
      }
    } catch (err) {
      console.warn('[channel] failed to update task status:', err)
    }
  }

  return {
    channels,
    loaded,
    messageCache,
    ensureLoaded,
    refresh,
    channelById,
    markRead,
    loadMessages,
    loadOlder,
    getMessages,
    hasOlderHistory,
    isLoadingMessages,
    sendMessage,
    sendAgentMessage,
    // 频道任务（PA-20 #149）
    taskCache,
    loadTasks,
    getTasks,
    assignTask,
    updateTaskStatus,
  }
})
