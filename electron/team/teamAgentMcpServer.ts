/**
 * 队友工具面 MCP 服务器（#160）— 协议与安全外壳在 tools/loopbackMcpServer，
 * 这一层只提供工具表、说明书、投递广播与单例生命周期。
 *
 * 条目按会话生成（URL 带 sessionId / root / teammate），所以每个会话拿到的
 * 是「以谁的身份说话」的上下文，而不是第二份服务器实例。
 */
import { BrowserWindow } from 'electron'
import { statSync } from 'fs'
import { eventChannels } from '@/shared/channelMap'
import {
  TEAM_PREFIX,
  teamNamespace,
  type TeamDeliveryEvent,
  type TeamMailboxSendResult,
} from '@/shared/channels/team'
import { TEAM_AGENT_MCP_SERVER_KEY } from '@/shared/teamAgentTools'
import type { HandoffAttachment } from '@/types'
import type { TeamDatabase } from './database'
import {
  createLoopbackMcpServer,
  type LoopbackMcpEntry,
  type LoopbackMcpServer,
} from '../tools/loopbackMcpServer'
import { info, warn } from '../infra/logger'
import { callTeamAgentTool, TEAM_AGENT_MCP_TOOLS, type TeamAgentToolHost } from './teamAgentTools'
import { teammateDmEngineSessionId } from './dmSessionId'
import { findTeammateRow } from './teammates'

const SERVER_INSTRUCTIONS = [
  'You are one teammate among several in the user\'s personal team.',
  'send_message queues an asynchronous message for one or more teammates; list_agents lists who exists and who is busy; list_channels lists shared channels (read-only).',
  'Give the whole brief when delegating: the recipient does not see your conversation with the user.',
  'When you receive a message that expects a result, finish the whole request, then reply with send_message (replyToMessageId set, expectsReply false). If you end the turn without doing so, your final answer is sent back automatically.',
  'A message with expectsReply false expects no answer. Never reply with a bare acknowledgement.',
].join('\n')

const TEAM_EVENTS = eventChannels(teamNamespace.events, TEAM_PREFIX)

/** 展示附件：Mailbox 只存 type/ref，DM 折叠块需要名字与路径。 */
function describeAttachment(attachment: { type: string; ref: string }): HandoffAttachment {
  const name = attachment.ref.split(/[\\/]/).pop() || attachment.ref
  let size = 0
  if (attachment.type === 'file') {
    try { size = statSync(attachment.ref).size } catch { /* 文件不在本机：保留 0 */ }
  }
  return {
    name,
    size,
    mimeType: attachment.type === 'file' ? 'application/octet-stream' : attachment.type,
    path: attachment.ref,
  }
}

/**
 * Mailbox 行 → 渲染层投递事件。收件人 DM 会话 id 用与渲染层同一套规则派生；
 * 发件人名字在这里补齐，渲染层不必再等团队投影到达。
 */
export function deliveryEventFor(
  db: TeamDatabase,
  result: TeamMailboxSendResult,
  teamId: string = result.message.teamId,
): TeamDeliveryEvent {
  const message = result.message
  const sender = findTeammateRow(db.connection, teamId, message.fromTeammateId)
  return {
    messageId: message.id,
    teamId,
    fromTeammateId: message.fromTeammateId,
    fromTeammateName: sender?.name ?? message.fromTeammateId,
    toTeammateId: message.toTeammateId,
    sessionId: teammateDmEngineSessionId(message.toTeammateId),
    body: message.body,
    expectsReply: message.expectsReply,
    replyToMessageId: message.replyToMessageId,
    relayDepth: message.relayDepth,
    createdAt: message.createdAt,
    ...(message.attachments.length > 0
      ? { attachments: message.attachments.map(describeAttachment) }
      : {}),
  }
}

/** 投递即唤醒：广播给所有窗口，由收件人所在窗口的 teamDm 接管。 */
export function broadcastTeamDelivery(event: TeamDeliveryEvent): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(TEAM_EVENTS.onDelivery, event)
  }
}

export type TeamAgentMcpHost = TeamAgentToolHost & {
  /** 覆盖默认广播（测试注入）。 */
  deliverEvent?: (event: TeamDeliveryEvent) => void
}

let instance: LoopbackMcpServer | null = null
let starting: Promise<LoopbackMcpServer> | null = null

export function createTeamAgentMcpServer(host: TeamAgentMcpHost): LoopbackMcpServer {
  const emit = host.deliverEvent ?? broadcastTeamDelivery
  return createLoopbackMcpServer({
    serverKey: TEAM_AGENT_MCP_SERVER_KEY,
    instructions: SERVER_INSTRUCTIONS,
    logTag: 'TeamAgentMcp',
    tools: TEAM_AGENT_MCP_TOOLS,
    dispatch: (context, name, args) => callTeamAgentTool(name, args, {
      sessionId: context.sessionId,
      teammateId: context.teammateId ?? null,
      toolCallId: context.toolCallId,
    }, {
      ...host,
      deliver: (result, teamId) => emit(deliveryEventFor(host.db, result, teamId)),
    }),
    unexpectedErrorPrefix: 'The team tool failed unexpectedly',
  })
}

export function startTeamAgentMcpServer(host: TeamAgentMcpHost): Promise<LoopbackMcpServer> {
  if (instance) return Promise.resolve(instance)
  if (!starting) {
    const created = createTeamAgentMcpServer(host)
    starting = created
      .start()
      .then(() => {
        instance = created
        starting = null
        return created
      })
      .catch(err => {
        starting = null
        warn('TeamAgentMcp', 'Failed to start; teammate team tools will be unavailable', { error: String(err) })
        throw err
      })
  }
  return starting
}

/**
 * 注入给引擎的 MCP 条目。服务器没起来时返回 null —— 这一轮会话不带团队工具，
 * 而不是给引擎一个连不上的 URL 让它在握手阶段白等到超时。
 */
export function getTeamAgentMcpEntry(
  sessionId: string | null,
  projectRoot: string | null,
  teammateId: string | null,
): LoopbackMcpEntry | null {
  if (!instance || instance.port === 0) return null
  if (!teammateId) return null
  return instance.entry(sessionId, projectRoot, { teammate: teammateId })
}

export async function stopTeamAgentMcpServer(): Promise<void> {
  const current = instance
  instance = null
  starting = null
  if (current) {
    info('TeamAgentMcp', 'Stopping team agent MCP server')
    await current.stop()
  }
}
