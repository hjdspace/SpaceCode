/**
 * 团队投影 store（PA-05 #134）：Renderer 侧唯一队友名单来源。
 *
 * 消费两条投影通道：`state()` 快照 + `onProjection` 广播（均携带全量列表与
 * 领域水位 seq）。应用时按 seq 守卫：低于已应用水位的事件（迟到的旧投影）
 * 直接丢弃，名单单调前进不回滚。门面写命令（创建/编辑/归档）在服务端
 * publish 后经同一条投影事件回流，所以增删改后侧边栏实时更新，无需本地重放。
 * 非桌面桥接返回 unavailable / 空状态：降级为空名单，不抛错；信封之外的
 * 瞬时异常不缓存，下次挂载重试。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '@/services/electronAPI'
import type { TeammateSummary } from '@/shared/channels/team'

export const useTeamStore = defineStore('team', () => {
  const teammates = ref<TeammateSummary[]>([])
  const loaded = ref(false)
  /** 已应用的领域水位；初始 -1 表示尚未见过任何投影。 */
  let appliedSeq = -1
  let loading: Promise<void> | null = null
  let subscribed = false

  function applyTeammates(seq: number, next: TeammateSummary[]): void {
    if (seq < appliedSeq) return
    appliedSeq = seq
    teammates.value = next
    loaded.value = true
  }

  /** 幂等：首个调用订阅投影并拉快照；后续调用共享同一次加载。 */
  function ensureLoaded(): Promise<void> {
    if (loading) return loading
    if (!subscribed) {
      subscribed = true
      // 先订阅再拉快照：事件迟到也不丢，seq 守卫会把乱序的旧投影挡掉
      api.team.onProjection((event) => applyTeammates(event.seq, event.teammates))
    }
    loading = (async () => {
      try {
        const result = await api.team.state()
        if (result.ok) applyTeammates(result.value.seq, result.value.teammates)
        else loaded.value = true
      } catch (err) {
        // 信封之外的瞬时异常：不缓存失败，让下次挂载可以重试
        loading = null
        console.warn('[team] failed to load teammates projection:', err)
      }
    })()
    return loading
  }

  function teammateById(id: string): TeammateSummary | undefined {
    return teammates.value.find((teammate) => teammate.id === id)
  }

  return {
    teammates,
    loaded,
    ensureLoaded,
    teammateById,
  }
})
