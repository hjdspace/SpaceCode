/**
 * 团队投影 store（PA-05 #134）：Renderer 侧唯一队友名单来源。
 *
 * 消费两条投影通道：`state()` 快照 + `onProjection` 广播（均携带全量列表与
 * 领域水位 seq）。应用时按 seq 守卫：低于已应用水位的事件（迟到的旧投影）
 * 直接丢弃，名单单调前进不回滚。门面写命令（创建/编辑/归档）在服务端
 * publish 后经同一条投影事件回流，所以增删改后侧边栏实时更新，无需本地重放。
 * 非桌面桥接返回 unavailable / 空状态：降级为空名单，不抛错；信封之外的
 * 瞬时异常不缓存，下次挂载重试。
 *
 * PA-06 #135：投影同时携带侧边栏分组布局；布局命令（建组/改名/删除/移动）
 * 走门面 `command`，成功后立即应用返回的布局（revision 单调守卫，过期响应
 * 不回滚），失败把错误载荷交回调用方做本地化提示。
 */
import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '@/services/electronAPI'
import {
  defaultTeamSidebarLayout,
  type TeamCommand,
  type TeamErrorPayload,
  type TeamSidebarLayout,
  type TeammateDraft,
  type TeammatePatch,
  type TeammateSummary,
} from '@/shared/channels/team'
import type { AutomationAgentState, AutomationAgentStates } from '@/shared/automation'

export const useTeamStore = defineStore('team', () => {
  const teammates = ref<TeammateSummary[]>([])
  /** DM 未读数（#161）：主进程从读位推导，键为 teammateId；多窗口共享。 */
  const dmUnread = ref<Record<string, number>>({})
  /** 本地脚本开关（#168）：键为 teammateId，缺失表示未开启。 */
  const automation = ref<AutomationAgentStates>({})
  const layout = ref<TeamSidebarLayout>(defaultTeamSidebarLayout())
  const loaded = ref(false)
  /** 已应用的领域水位；初始 -1 表示尚未见过任何投影。 */
  let appliedSeq = -1
  /** 已应用的布局版本；布局命令响应与投影共用这条守卫。 */
  let appliedRevision = -1
  let loading: Promise<void> | null = null
  let subscribed = false

  function applyLayout(next: TeamSidebarLayout | undefined): void {
    if (!next || next.revision < appliedRevision) return
    appliedRevision = next.revision
    layout.value = next
  }

  function applyTeammates(
    seq: number,
    next: TeammateSummary[],
    nextUnread?: Record<string, number>,
    nextAutomation?: AutomationAgentStates,
  ): void {
    if (seq < appliedSeq) return
    appliedSeq = seq
    teammates.value = next
    dmUnread.value = nextUnread ?? {}
    automation.value = nextAutomation ?? {}
    loaded.value = true
  }

  /** 幂等：首个调用订阅投影并拉快照；后续调用共享同一次加载。 */
  function ensureLoaded(): Promise<void> {
    if (loading) return loading
    if (!subscribed) {
      subscribed = true
      // 先订阅再拉快照：事件迟到也不丢，seq 守卫会把乱序的旧投影挡掉
      api.team.onProjection((event) => {
        applyTeammates(event.seq, event.teammates, event.dmUnread, event.automation)
        applyLayout(event.layout)
      })
    }
    loading = (async () => {
      try {
        const result = await api.team.state()
        if (result.ok) {
          applyTeammates(result.value.seq, result.value.teammates, result.value.dmUnread, result.value.automation)
          applyLayout(result.value.layout)
        } else loaded.value = true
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

  /** 布局命令统一收尾：成功应用返回布局，失败把稳定错误载荷交回调用方。 */
  async function runLayoutCommand(
    command: TeamCommand,
  ): Promise<TeamErrorPayload | null> {
    try {
      const result = await api.team.command(command)
      if (result.ok) {
        // 布局命令的返回值就是新布局投影；防御性收窄，避免误吞其它命令返回值
        const value = result.value as Partial<TeamSidebarLayout>
        if (typeof value.revision === 'number' && Array.isArray(value.groups)) {
          applyLayout(value as TeamSidebarLayout)
        }
        return null
      }
      return result.error
    } catch (err) {
      console.warn('[team] layout command failed:', err)
      return {
        code: 'unknown',
        category: 'unknown',
        i18nKey: 'team.errors.unknown',
        params: {},
        known: false,
      }
    }
  }

  function createGroup(
    name: string,
    parentId: string | null = null,
  ): Promise<TeamErrorPayload | null> {
    return runLayoutCommand({
      type: 'team.layout.createGroup',
      name,
      parentId,
    })
  }

  function renameGroup(
    groupId: string,
    name: string,
  ): Promise<TeamErrorPayload | null> {
    return runLayoutCommand({ type: 'team.layout.renameGroup', groupId, name })
  }

  function deleteGroup(groupId: string): Promise<TeamErrorPayload | null> {
    return runLayoutCommand({ type: 'team.layout.deleteGroup', groupId })
  }

  function moveGroup(
    groupId: string,
    parentId: string | null,
  ): Promise<TeamErrorPayload | null> {
    return runLayoutCommand({ type: 'team.layout.moveGroup', groupId, parentId })
  }

  function moveMember(
    memberId: string,
    groupId: string | null,
    beforeMemberId: string | null = null,
  ): Promise<TeamErrorPayload | null> {
    return runLayoutCommand({
      type: 'team.layout.moveMember',
      memberId,
      groupId,
      beforeMemberId,
    })
  }

  /** 编辑队友；成功后投影回流，侧边栏与设置面板同步更新。 */
  async function updateTeammate(
    teammateId: string,
    patch: TeammatePatch,
  ): Promise<TeamErrorPayload | null> {
    return runTeammateCommand({
      type: 'team.teammate.update',
      teammateId,
      patch,
    })
  }

  /** 创建队友；成功返回新实体，失败返回稳定错误载荷。 */
  async function createTeammate(
    draft: TeammateDraft,
  ): Promise<TeammateSummary | TeamErrorPayload> {
    try {
      const result = await api.team.command({ type: 'team.teammate.create', teammate: draft })
      if (result.ok) return result.value as TeammateSummary
      return result.error
    } catch (err) {
      console.warn('[team] create teammate failed:', err)
      return {
        code: 'unknown',
        category: 'unknown',
        i18nKey: 'team.errors.unknown',
        params: {},
        known: false,
      }
    }
  }

  /** 归档队友（UI 中的「删除助手」）：未完成工单交接后从名单移除。 */
  async function archiveTeammate(
    teammateId: string,
    handoverTeammateId?: string,
  ): Promise<TeamErrorPayload | null> {
    return runTeammateCommand({
      type: 'team.teammate.archive',
      teammateId,
      ...(handoverTeammateId ? { handoverTeammateId } : {}),
    })
  }

  /** 本地脚本开关（#168）：成功后立即落到本地投影（投影回流同值，幂等）。 */
  async function setAutomation(
    teammateId: string,
    enabled: boolean,
    runsPerHour?: number,
  ): Promise<TeamErrorPayload | null> {
    try {
      const result = await api.team.command({
        type: 'team.automation.set',
        teammateId,
        enabled,
        ...(runsPerHour === undefined ? {} : { runsPerHour }),
      })
      if (!result.ok) return result.error
      const value = result.value as AutomationAgentState
      automation.value = { ...automation.value, [teammateId]: value }
      return null
    } catch (err) {
      console.warn('[team] automation command failed:', err)
      return {
        code: 'unknown',
        category: 'unknown',
        i18nKey: 'team.errors.unknown',
        params: {},
        known: false,
      }
    }
  }

  /** 某队友的本地脚本配置；未开启返回 null。 */
  function automationOf(teammateId: string): AutomationAgentState | null {
    return automation.value[teammateId] ?? null
  }

  async function runTeammateCommand(command: TeamCommand): Promise<TeamErrorPayload | null> {
    try {
      const result = await api.team.command(command)
      return result.ok ? null : result.error
    } catch (err) {
      console.warn('[team] teammate command failed:', err)
      return {
        code: 'unknown',
        category: 'unknown',
        i18nKey: 'team.errors.unknown',
        params: {},
        known: false,
      }
    }
  }

  return {
    teammates,
    dmUnread,
    layout,
    automation,
    loaded,
    ensureLoaded,
    teammateById,
    createTeammate,
    updateTeammate,
    archiveTeammate,
    setAutomation,
    automationOf,
    createGroup,
    renameGroup,
    deleteGroup,
    moveGroup,
    moveMember,
  }
})
