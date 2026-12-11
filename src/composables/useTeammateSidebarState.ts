/**
 * 队友侧边栏状态投影 composable（#161）。
 *
 * 把四个输入收在一处：
 * - 持久状态：`teammates.status`（主进程按 turn 事件写入）；
 * - 流式：该队友全部 DM 会话的 `turnStore.getIsLoading`（同窗口即时反馈）；
 * - 未读：团队投影的 `dmUnread`（主进程读位推导，多窗口共享）；
 * - Attention：未决的权限审批 / AskUserQuestion / pi 扩展对话框。
 *
 * 组件只渲染投影结果，不再各自拼状态。
 */
import {
  projectTeammateSidebarState,
  type TeammateAttention,
  type TeammateSidebarState,
} from '@/lib/teammateStatusProjection'
import type { PermissionRequest } from '@/services/permissionService'
import type { TeammateSummary } from '@/shared/channels/team'
import type { Session } from '@/types'
import { useTeamDmStore } from '@/stores/teamDm'
import { useTurnStore } from '@/stores/turn'

function readQuestionText(input: Record<string, unknown>): string | null {
  const questions = input.questions
  if (!Array.isArray(questions)) return null
  for (const entry of questions) {
    if (typeof entry !== 'object' || entry === null) continue
    const question = (entry as Record<string, unknown>).question
    if (typeof question === 'string' && question.trim()) return question.trim()
  }
  return null
}

function readCommand(input: Record<string, unknown>): string | null {
  const command = input.command
  return typeof command === 'string' && command.trim() ? command.trim() : null
}

function approvalDetail(request: PermissionRequest): string | null {
  return request.description?.trim()
    || request.title?.trim()
    || request.displayName?.trim()
    || request.decisionReason?.trim()
    || readCommand(request.input)
    || request.toolName
}

export function useTeammateSidebarState() {
  const teamDm = useTeamDmStore()
  const turnStore = useTurnStore()

  function sessionsOf(teammateId: string): Session[] {
    return teamDm.dmSessionsOfTeammate?.(teammateId) ?? []
  }

  function attentionOf(sessions: Session[]): TeammateAttention | undefined {
    for (const session of sessions) {
      const pending = turnStore.pendingPermissions?.get(session.id)
      if (!pending) continue
      for (const request of pending.values()) {
        if (request.toolName === 'AskUserQuestion') {
          return { reason: 'question', detail: readQuestionText(request.input) }
        }
        return { reason: 'approval', detail: approvalDetail(request) }
      }
    }
    for (const session of sessions) {
      const dialogs = turnStore.getExtensionDialogs?.(session.id) ?? []
      const dialog = dialogs.find(entry => entry.state === 'pending')
      if (dialog) {
        return {
          reason: 'question',
          detail: dialog.message?.trim() || dialog.title?.trim() || null,
        }
      }
    }
    return undefined
  }

  function stateOf(teammate: TeammateSummary): TeammateSidebarState {
    const sessions = sessionsOf(teammate.id)
    return projectTeammateSidebarState({
      teammateId: teammate.id,
      status: teammate.status,
      unreadCount: teamDm.unreadCount(teammate.id),
      isStreaming: sessions.some(session => turnStore.getIsLoading?.(session.id) === true),
      attention: attentionOf(sessions),
    })
  }

  return { stateOf }
}
