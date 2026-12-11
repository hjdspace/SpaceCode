/**
 * 队列投影 store（#162）：主进程 SQLite 里 deliveries 的渲染层只读镜像。
 *
 * 快照来源两条（与 team 投影同一模式）：
 *  - `queue.snapshot` 拉取单会话（挂载 / 会话切换 / 恢复后）；
 *  - `queue:snapshot` 广播（任何写命令提交成功后主进程推全量）。
 * 广播按 sessionId 分桶缓存；消息队列的真相在主进程，这里不落盘、
 * 不做转换 —— 状态机守卫全在主进程，非法命令由稳定错误信封回绝。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '@/services/electronAPI'
import type { QueueCommand, QueueDelivery, QueueSnapshot } from '@/shared/channels/queue'

export const useQueueStore = defineStore('queue', () => {
  /** sessionId → 开放态 deliveries（主进程快照原样缓存）。 */
  const bySession = ref<Map<string, QueueDelivery[]>>(new Map())
  let subscribed = false

  function applySnapshot(snapshot: QueueSnapshot): void {
    if (!snapshot?.sessionId) return
    bySession.value.set(snapshot.sessionId, snapshot.deliveries ?? [])
    // 触发 Map 的响应式更新（Vue 3 对 Map 的 set 是响应式的，但引用替换更稳）
    bySession.value = new Map(bySession.value)
  }

  /** 幂等：首个调用订阅广播并拉快照；后续共享。 */
  function ensureSubscribed(): void {
    if (subscribed) return
    subscribed = true
    api.queue?.onSnapshot((snapshot) => {
      applySnapshot(snapshot)
    })
  }

  async function loadSnapshot(sessionId: string): Promise<void> {
    ensureSubscribed()
    const send = api.queue?.snapshot
    if (!send) return
    try {
      const result = await send(sessionId)
      if (result?.ok) applySnapshot(result.value)
    } catch (err) {
      console.warn('[queue] failed to load snapshot:', err)
    }
  }

  function deliveriesOf(sessionId: string | null | undefined): QueueDelivery[] {
    if (!sessionId) return []
    return bySession.value.get(sessionId) ?? []
  }

  /** 统一命令收口：失败返回 null（调用方各自降级），成功返回值。 */
  async function runCommand<T>(command: QueueCommand): Promise<T | null> {
    const send = api.queue?.command
    if (!send) return null
    try {
      const result = await send(command)
      if (!result?.ok) {
        console.warn('[queue] command failed:', result?.error?.code)
        return null
      }
      return result.value as T
    } catch (err) {
      console.warn('[queue] command threw:', err)
      return null
    }
  }

  return {
    bySession,
    ensureSubscribed,
    loadSnapshot,
    deliveriesOf,
    runCommand,
  }
})
