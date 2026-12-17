/**
 * 侧栏「等待用户操作」的会话集合。
 *
 * 引擎被提问 / 工具授权 / 计划确认 / pi 扩展问卷按住时，这一轮并没有结束：
 * processStatus 仍是 active，会话条目左侧一直转圈，用户分不清「正在跑」和
 * 「卡在等我」。这里把两类 pending 源汇成一份 sessionId 集合，条目据此换成
 * 黄色叹号。
 *
 * 数据源直接读 permissionService / extensionDialogService 的响应式镜像，
 * 应答或取消后会自行从集合里消失，不需要事件同步。
 */
import { computed } from 'vue'
import { useTurnStore } from '@/stores/turn'

export function useSessionAwaitingInput() {
  const turnStore = useTurnStore()

  const awaitingInputSessions = computed(() => {
    // 权限通道：AskUserQuestion / ExitPlanMode / 普通工具授权
    const ids = new Set<string>(turnStore.pendingPermissions.keys())
    // pi 的扩展对话框不进 permissionService，独立查一份
    for (const sessionId of turnStore.getExtensionAwaitingSessionIds()) ids.add(sessionId)
    return ids
  })

  return { awaitingInputSessions }
}
