import type { Ref, ComputedRef } from 'vue'
import type { Session, Message, ToolCall, TeammateStatus } from '@/types'
import { createUuid } from '@/utils/uuid'
import {
  getRawTeammateName,
  getRawTeamName,
  isTeammateRawMessage,
  inferTeammateStatus,
  stringifyRawContent,
  ensureTeamContext,
  ensureSubagentTranscripts,
  recordAgentToolCall,
  markSubagentRunningForTask,
  isFileBackedTeammate,
  rekickAgentTranscriptPoll,
  resolveTeammateId,
  teammateIdForParentToolUse,
  registerTeammateForToolUse,
  normalizeTeammateId,
  AGENT_COLORS,
} from '@/services/teamTranscriptService'

/**
 * 引擎侧链消息的宽松形状：teammate / 子智能体转录只消费这些字段。
 * 各 channel 的完整 payload 定义见 src/stores/turn/eventHandlers/types.ts，
 * 调用方（turn store）已按 channel 收窄后传入。
 */
interface SidechainEngineMessage {
  uuid?: string
  id?: string
  type?: string
  role?: string
  timestamp?: string
  agentTaskId?: string
  taskId?: string
  agentId?: string
  agentName?: string
  name?: string
  agentType?: string
  subagent_type?: string
  teamName?: string
  team_name?: string
  team?: string
  status?: string
  state?: string
  event?: string
  subtype?: string
  isSidechain?: boolean
  message?: { id?: string; role?: string; content?: unknown }
  content?: unknown
  text?: string
  output?: unknown
  result?: unknown
  parent_tool_use_id?: string
  parentToolUseId?: string
}

/** system 帧 subtype === 'task_notification' 的任务终态通知 payload。 */
interface TaskNotificationPayload {
  subtype?: string
  status?: string
  task_id?: string
  tool_use_id?: string
  output_file?: string
  summary?: string
}

export interface TeammateSliceDeps {
  sessions: Ref<Session[]>
  currentSession: ComputedRef<Session | null>
  saveToStorage: () => void
}

function taskNotificationStatus(value: unknown): { toolStatus: ToolCall['status'], teammateStatus: TeammateStatus } | null {
  if (value === 'completed') return { toolStatus: 'completed', teammateStatus: 'completed' }
  if (value === 'failed' || value === 'stopped' || value === 'killed') return { toolStatus: 'error', teammateStatus: 'failed' }
  return null
}

function isUnsettledAgentTool(toolCall: ToolCall): boolean {
  return (toolCall.name === 'Agent' || toolCall.name === 'Task') &&
    (toolCall.status === 'running' || toolCall.status === 'pending')
}

/**
 * Teammate / 子智能体转录域：把引擎推送的 sidechain 消息归并到
 * `teammateTranscripts` 与 `teamContext`，并维护 Agent/Task 工具卡终态。
 *
 * 只写会话数据（不碰引擎进程），因此只依赖会话列表与持久化两个 seam。
 */
export function createTeammateSlice(deps: TeammateSliceDeps) {
  const { sessions, currentSession, saveToStorage } = deps

  function recordTeammateMessage(raw: unknown, targetSessionId: string): Message | null {
    if (!isTeammateRawMessage(raw)) return null
    const session = sessions.value.find(s => s.id === targetSessionId)
    if (!session) return null

    // raw.message 可能是双重序列化的 JSON 字符串或对象，这里只消费 id/role 两个字段
    const rawMsg = (typeof raw.message === 'object' && raw.message !== null ? raw.message : {}) as {
      id?: string
      role?: string
    }
    const teammateId = resolveTeammateId(targetSessionId, raw)
    const teamName = getRawTeamName(raw)
    const status = inferTeammateStatus(raw)
    const text = stringifyRawContent(raw)
    ensureTeamContext(session, teamName)

    const existing = session.teamContext!.teammates[teammateId]
    const name = existing?.name || getRawTeammateName(raw)
    const color = existing?.color || AGENT_COLORS[Object.keys(session.teamContext!.teammates).length % AGENT_COLORS.length]
    const transcript = session.teammateTranscripts![teammateId] || []
    const messageId = raw?.uuid || rawMsg.id || raw?.id || createUuid()
    const message: Message = {
      id: String(messageId),
      role: (raw?.role === 'user' || raw?.type === 'user' || rawMsg.role === 'user') ? 'user' : 'assistant',
      content: text,
      timestamp: raw?.timestamp ? Date.parse(raw.timestamp) || Date.now() : Date.now(),
      metadata: {
        agentTaskId: teammateId,
        agentName: name,
        teamName,
        status,
      }
    }

    if (isFileBackedTeammate(targetSessionId, teammateId)) {
      session.teamContext!.teammates[teammateId] = {
        name,
        agentType: existing?.agentType || raw?.agentType || raw?.subagent_type,
        status,
        color,
        messageCount: session.teammateTranscripts![teammateId]?.length || transcript.length,
      }
      rekickAgentTranscriptPoll(session, targetSessionId, teammateId)
      session.updatedAt = Date.now()
      session.lastActivityAt = Date.now()
      saveToStorage()
      return null
    }

    if (text.trim()) {
      const idx = transcript.findIndex(m => m.id === message.id)
      if (idx >= 0) {
        const next = [...transcript]
        next[idx] = { ...next[idx], content: text, metadata: { ...next[idx].metadata, status } }
        session.teammateTranscripts![teammateId] = next
      } else {
        session.teammateTranscripts![teammateId] = [...transcript, message]
      }
    }

    session.teamContext!.teammates[teammateId] = {
      name,
      agentType: existing?.agentType || raw?.agentType || raw?.subagent_type,
      status,
      color,
      messageCount: session.teammateTranscripts![teammateId]?.length || transcript.length
    }

    if ((status === 'completed' || status === 'failed') && !session.messages.some(m => m.metadata?.kind === 'task-notification' && m.metadata.agentTaskId === teammateId && m.metadata.status === status)) {
      session.messages.push({
        id: createUuid(),
        role: 'system',
        content: `${name} ${status === 'completed' ? 'completed' : 'failed'}.`,
        timestamp: Date.now(),
        metadata: {
          kind: 'task-notification',
          agentTaskId: teammateId,
          agentName: name,
          teamName,
          status,
        }
      })
    }

    session.updatedAt = Date.now()
    session.lastActivityAt = Date.now()
    saveToStorage()
    return message
  }

  /**
   * 记录子智能体（Agent tool）的 sidechain 消息到转录存储。
   * 与 recordTeammateMessage 的关键区别：
   *   - 不创建 teamContext（子智能体不属于 agent team）
   *   - 不向 session.messages 推送系统通知（不干扰主时间线）
   *   - 仍写入 teammateTranscripts 供 AgentToolCard 读取
   */
  function recordSubagentMessage(raw: SidechainEngineMessage, targetSessionId: string): Message | null {
    const session = sessions.value.find(s => s.id === targetSessionId)
    if (!session) return null

    // ★ 桥接 parent_tool_use_id 不匹配问题
    // 引擎的 sync Agent tool 进度消息使用 `agent_<assistant_message_id>` 作为
    // parent_tool_use_id，而非 Agent 工具的 tool_use ID。这导致 resolveTeammateId
    // 无法通过映射找到正确的 teammateId，消息被存储在不同的键下，
    // AgentToolCard 读取不到流式输出。
    // 此处检测未注册的 parent_tool_use_id，尝试匹配当前运行的 Agent/Task 工具调用，
    // 注册映射使后续消息（及 AgentToolCard）能归并到同一 teammateId。
    const parentId = raw?.parent_tool_use_id || raw?.parentToolUseId
    if (parentId && !teammateIdForParentToolUse(targetSessionId, parentId)) {
      for (const msg of session.messages) {
        if (!msg.toolCalls) continue
        for (const tc of msg.toolCalls) {
          if (isUnsettledAgentTool(tc)) {
            const registeredId = teammateIdForParentToolUse(targetSessionId, tc.id)
            if (registeredId) {
              registerTeammateForToolUse(targetSessionId, parentId, registeredId)
            }
          }
        }
      }
    }

    const subagentId = resolveTeammateId(targetSessionId, raw)
    const name = getRawTeammateName(raw)
    const status = inferTeammateStatus(raw)
    const text = stringifyRawContent(raw)
    ensureSubagentTranscripts(session)

    const transcript = session.teammateTranscripts![subagentId] || []
    const messageId = raw?.uuid || raw?.message?.id || raw?.id || createUuid()
    const message: Message = {
      id: String(messageId),
      role: (raw?.role === 'user' || raw?.type === 'user' || raw?.message?.role === 'user') ? 'user' : 'assistant',
      content: text,
      timestamp: raw?.timestamp ? Date.parse(raw.timestamp) || Date.now() : Date.now(),
      metadata: {
        agentTaskId: subagentId,
        agentName: name,
        teamName: 'Agent Team',
        status,
      }
    }

    if (isFileBackedTeammate(targetSessionId, subagentId)) {
      let changed = false
      if (status === 'completed' || status === 'failed') {
        changed = applySubagentTerminalStatus(session, subagentId, status, text)
      }
      rekickAgentTranscriptPoll(session, targetSessionId, subagentId)
      session.updatedAt = Date.now()
      session.lastActivityAt = Date.now()
      if (changed) saveToStorage()
      return null
    }

    if (text.trim()) {
      const idx = transcript.findIndex(m => m.id === message.id)
      if (idx >= 0) {
        const next = [...transcript]
        next[idx] = { ...next[idx], content: text, metadata: { ...next[idx].metadata, status } }
        session.teammateTranscripts![subagentId] = next
      } else {
        session.teammateTranscripts![subagentId] = [...transcript, message]
      }
    }

    if (status === 'completed' || status === 'failed') {
      applySubagentTerminalStatus(session, subagentId, status, text)
    }

    session.updatedAt = Date.now()
    session.lastActivityAt = Date.now()
    return message
  }

  function applySubagentTerminalStatus(
    session: Session,
    subagentId: string,
    status: TeammateStatus,
    text?: string
  ): boolean {
    let updated = false
    for (const msg of session.messages) {
      const toolCalls = msg.toolCalls
      if (!toolCalls) continue
      for (let i = 0; i < toolCalls.length; i++) {
        const tc = toolCalls[i]
        if (isUnsettledAgentTool(tc)) {
          const mappedTeammateId = teammateIdForParentToolUse(session.id, tc.id)
          const outputAgentId = (tc.output || '').match(/agentId:\s*([^\s]+)/)?.[1]
          if (mappedTeammateId === subagentId ||
              normalizeTeammateId(tc.id) === subagentId ||
              (!!outputAgentId && normalizeTeammateId(outputAgentId) === subagentId)) {
            const updatedToolCalls: ToolCall[] = [...toolCalls]
            updatedToolCalls[i] = {
              ...tc,
              status: status === 'failed' ? 'error' : 'completed',
              endTime: Date.now(),
              ...(text?.trim() ? { output: text.slice(0, 30000) } : {})
            }
            msg.toolCalls = updatedToolCalls
            recordAgentToolCall(session, updatedToolCalls[i], status)
            updated = true
            break
          }
        }
      }
    }

    const transcript = session.teammateTranscripts?.[subagentId]
    if (transcript?.length) {
      session.teammateTranscripts![subagentId] = transcript.map(m => ({
        ...m,
        metadata: { ...m.metadata, status }
      }))
      updated = true
    }

    if (session.teamContext?.teammates[subagentId]) {
      session.teamContext.teammates[subagentId].status = status
      updated = true
    }

    return updated
  }

  function handleTaskNotification(raw: TaskNotificationPayload | null, targetSessionId: string): void {
    if (!raw || raw.subtype !== 'task_notification') return
    const normalized = taskNotificationStatus(raw.status)
    if (!normalized) return
    // taskNotificationStatus 只会归一到 completed / failed，但 TeammateStatus 还含 running
    const finalStatus: 'completed' | 'failed' = normalized.teammateStatus === 'failed' ? 'failed' : 'completed'
    const session = sessions.value.find(s => s.id === targetSessionId)
    if (!session) return

    const taskId = typeof raw.task_id === 'string' ? raw.task_id : ''
    const toolUseId = typeof raw.tool_use_id === 'string' ? raw.tool_use_id : ''
    const outputFile = typeof raw.output_file === 'string' ? raw.output_file : ''
    const summary = typeof raw.summary === 'string' ? raw.summary : ''
    const finalText = [summary, outputFile ? `output_file: ${outputFile}` : ''].filter(Boolean).join('\n')
    let changed = false
    let taskOutputBackfilled = false

    for (const msg of session.messages) {
      const toolCalls = msg.toolCalls
      if (!toolCalls) continue
      // 逐条改写时以当前数组为基底，避免同一消息内多处命中互相覆盖
      let next: ToolCall[] | null = null
      for (let i = 0; i < toolCalls.length; i++) {
        const tc = (next ?? toolCalls)[i]
        if (tc.name === 'TaskOutput') {
          // TaskOutput 卡片是一次性快照，任务终态只能旁挂，不能改写 output
          if (taskId && tc.input?.task_id === taskId && tc.taskFinalStatus !== finalStatus) {
            next = next ?? [...toolCalls]
            next[i] = { ...tc, taskFinalStatus: finalStatus, taskFinalAt: Date.now() }
            taskOutputBackfilled = true
          }
          continue
        }
        if (tc.name !== 'Agent' && tc.name !== 'Task') continue
        const outputAgentId = typeof tc.output === 'string'
          ? tc.output.match(/agentId:\s*([^\s]+)/)?.[1]
          : undefined
        const matches = (!!toolUseId && tc.id === toolUseId) ||
          (!!taskId && !!outputAgentId && normalizeTeammateId(taskId) === normalizeTeammateId(outputAgentId)) ||
          (!!taskId && normalizeTeammateId(taskId) === normalizeTeammateId(tc.id))
        if (!matches) continue

        const nextOutput = finalText
          ? `${tc.output || ''}${tc.output ? '\n\n' : ''}${finalText}`.slice(0, 30000)
          : tc.output
        next = next ?? [...toolCalls]
        next[i] = {
          ...tc,
          status: normalized.toolStatus,
          output: nextOutput,
          endTime: Date.now(),
        }
        recordAgentToolCall(session, next[i], normalized.teammateStatus)
        changed = true

        const mappedTeammateId = teammateIdForParentToolUse(targetSessionId, tc.id)
        const subagentId = mappedTeammateId ||
          (taskId ? normalizeTeammateId(taskId) : normalizeTeammateId(tc.id))
        applySubagentTerminalStatus(session, subagentId, normalized.teammateStatus, finalText)
      }
      if (next) msg.toolCalls = next
    }

    if (!changed && taskId) {
      changed = applySubagentTerminalStatus(session, normalizeTeammateId(taskId), normalized.teammateStatus, finalText)
    }

    if (changed || taskOutputBackfilled) {
      session.updatedAt = Date.now()
      session.lastActivityAt = Date.now()
      saveToStorage()
    }
  }

  function markSubagentRunningByTaskId(taskId: string, targetSessionId: string): boolean {
    const session = sessions.value.find(s => s.id === targetSessionId)
    if (!session || !taskId) return false
    const changed = markSubagentRunningForTask(session, taskId)
    if (changed) {
      session.updatedAt = Date.now()
      session.lastActivityAt = Date.now()
      saveToStorage()
    }
    return changed
  }

  function viewTeammateTranscript(taskId: string) {
    const session = currentSession.value
    if (!session?.teamContext?.teammates[taskId]) return
    session.viewingAgentTaskId = taskId
    session.expandedView = 'teammates'
    saveToStorage()
  }

  function backToLeaderView() {
    const session = currentSession.value
    if (!session) return
    session.viewingAgentTaskId = undefined
    session.expandedView = session.teamContext ? 'teammates' : 'none'
    saveToStorage()
  }

  return {
    recordTeammateMessage,
    recordSubagentMessage,
    handleTaskNotification,
    markSubagentRunningByTaskId,
    viewTeammateTranscript,
    backToLeaderView,
  }
}

export type TeammateSlice = ReturnType<typeof createTeammateSlice>
