/**
 * 队友工具面（#160）— 工具定义与调用分发。
 *
 * 语义移植自 OpenBot 的 `send_message` / `list_agents` / `list_channels`：
 * 只保留单机版最小集合，不提供 interrupt_agent / create_agent / update_profile。
 * 写入仍然走 mailbox 仓储（`sendMailboxMessage`），所以 Router 抄送、接力深度
 * 与路由校验和门面命令完全一致，工具面不是第二套写路径。
 *
 * 这一层不碰 Electron：投递广播与运行态由宿主注入，测试可以直接用真实的
 * TeamDatabase + 真实 mailbox 走一遍。
 */
import type { Database as DatabaseType } from 'better-sqlite3'
import {
  sendMailboxMessage,
} from './mailbox'
import { TeamDomainError } from './errors'
import type { TeamDatabase } from './database'
import { listChannelMembersRow, listChannelRows } from './channels'
import { listTeammateRows, rowToTeammate, type TeammateRow } from './teammates'
import {
  createAgentMemory,
  deleteAgentMemory,
  getAgentMemory,
  listAgentMemories,
  searchAgentMemories,
  setAgentMemoryInclusion,
} from './agentMemories'
import {
  AGENT_MEMORY_MAX_TEXT_LENGTH,
  AGENT_MEMORY_SEARCH_DEFAULT_LIMIT,
  AGENT_MEMORY_SEARCH_MAX_LIMIT,
  ROUTER_TEAMMATE_ID,
  TEAM_MAILBOX_RELAY_LIMIT,
  type AgentMemoryInclusion,
  type AgentMemorySummary,
  type MailboxAttachment,
  type TeamMailboxSendResult,
  type TeammateSummary,
  parseAgentMemoryInclusion,
} from '@/shared/channels/team'
import {
  TEAM_AGENT_MAX_PATHS,
  TEAM_AGENT_MAX_RECIPIENTS,
  TEAM_AGENT_MAX_TEXT_LENGTH,
  teamAgentToolMessageId,
  type TeamAgentChannelEntry,
  type TeamAgentErrorCode,
  type TeamAgentListEntry,
} from '@/shared/teamAgentTools'
import type { LoopbackMcpToolDefinition, LoopbackMcpToolResult } from '../tools/loopbackMcpServer'

export interface TeamAgentToolContext {
  sessionId: string | null
  /** 发件队友（注入 URL 的 `teammate` 参数）。 */
  teammateId: string | null
  /** Claude Code 透传的工具调用 id；pi 不传。 */
  toolCallId?: string | null
}

/** list_agents 需要的一次运行态查询结果。 */
export interface TeamAgentRuntime {
  working: boolean
  waitingFor?: string[]
}

export interface TeamAgentToolHost {
  db: TeamDatabase
  /** 写入完成后把投递推给收件人 DM（由宿主接线，避免这一层 import Electron）。 */
  deliver?: (result: TeamMailboxSendResult, teamId: string) => void
  /** 队友运行态（引擎进程），由宿主注入避免与引擎网关成环。参数是 teammateId。 */
  runtimeStatus: (teammateId: string) => TeamAgentRuntime
  now?: () => Date
}

const OBJECT_SCHEMA = { type: 'object', additionalProperties: false } as const

export const TEAM_AGENT_MCP_TOOLS: LoopbackMcpToolDefinition[] = [
  {
    name: 'send_message',
    description:
      'Queue an asynchronous message for one or more teammates. On a reply to a teammate message, pass that message id as replyToMessageId. Set expectsReply true (the default) for a request, question or delegated task: the recipient gets a turn and its result comes back to you. Set it false for information that must not be answered, such as your own result to a task; it ends the exchange.',
    inputSchema: {
      ...OBJECT_SCHEMA,
      properties: {
        recipientAgentIds: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: TEAM_AGENT_MAX_RECIPIENTS,
          description: 'Teammate ids from list_agents.',
        },
        text: { type: 'string', minLength: 1, maxLength: TEAM_AGENT_MAX_TEXT_LENGTH },
        paths: {
          type: 'array',
          items: { type: 'string' },
          maxItems: TEAM_AGENT_MAX_PATHS,
          description: 'Local file paths to hand over as attachments.',
        },
        replyToMessageId: { type: ['string', 'null'], description: 'The message this one answers.' },
        expectsReply: {
          type: 'boolean',
          description: 'True (default) for a request; false for information that ends the exchange.',
        },
      },
      required: ['recipientAgentIds', 'text'],
    },
  },
  {
    name: 'list_agents',
    description:
      'List the teammates of this team: id, name, title, status (working, queued or ready), queuedMessages and, while working, waitingFor. Call it before delegating to pick a teammate whose role fits.',
    inputSchema: { ...OBJECT_SCHEMA, properties: {} },
  },
  {
    name: 'list_channels',
    description:
      'List the active shared channels: id, name, purpose and memberCount. Read-only; use send_message for direct teammate work.',
    inputSchema: { ...OBJECT_SCHEMA, properties: {} },
  },
  {
    name: 'remember',
    description:
      'Store one durable fact about the user in your own memory. Use essential for a few facts you must know before replying in a new session; use searchable for everything else (retrieved with search_memories). Never store secrets or one-off task details.',
    inputSchema: {
      ...OBJECT_SCHEMA,
      properties: {
        text: { type: 'string', minLength: 1, maxLength: AGENT_MEMORY_MAX_TEXT_LENGTH },
        inclusion: { type: 'string', enum: ['essential', 'searchable'] },
      },
      required: ['text'],
    },
  },
  {
    name: 'search_memories',
    description:
      'Search your durable memories by text. Works for Chinese and English. Results are bounded and paged with limit/offset.',
    inputSchema: {
      ...OBJECT_SCHEMA,
      properties: {
        query: { type: 'string', minLength: 1 },
        limit: { type: 'integer', minimum: 1, maximum: AGENT_MEMORY_SEARCH_MAX_LIMIT },
        offset: { type: 'integer', minimum: 0 },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_memories',
    description:
      'List your memories grouped as essential and searchable, with the essential byte budget usage.',
    inputSchema: { ...OBJECT_SCHEMA, properties: {} },
  },
  {
    name: 'set_memory_inclusion',
    description:
      'Move a memory between essential (injected at session start) and searchable (retrieved on demand). Pass the current selectionRevision from list_memories; a stale revision is rejected.',
    inputSchema: {
      ...OBJECT_SCHEMA,
      properties: {
        memoryId: { type: 'string', minLength: 1 },
        inclusion: { type: 'string', enum: ['essential', 'searchable'] },
        expectedSelectionRevision: { type: 'integer', minimum: 1 },
      },
      required: ['memoryId', 'inclusion'],
    },
  },
  {
    name: 'forget_memory',
    description:
      'Delete one of your memories. Pass the current revision from list_memories; a stale revision is rejected.',
    inputSchema: {
      ...OBJECT_SCHEMA,
      properties: {
        memoryId: { type: 'string', minLength: 1 },
        expectedRevision: { type: 'integer', minimum: 1 },
      },
      required: ['memoryId'],
    },
  },
]

export const TEAM_AGENT_MCP_TOOL_NAMES = TEAM_AGENT_MCP_TOOLS.map(tool => tool.name)

function text(payload: unknown): LoopbackMcpToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] }
}

function fail(message: string): LoopbackMcpToolResult {
  return { content: [{ type: 'text', text: message }], isError: true }
}

/**
 * 稳定错误码 + 可读文案。模型看到的 code 是测试与排查的一部分，
 * 文案只解释「怎么改」，不回显内部异常或堆栈。
 */
const ERROR_TEXT: Record<TeamAgentErrorCode, string> = {
  refused: 'The request was refused',
  teammateNotFound: 'No teammate with that id. Call list_agents for the current ids.',
  teammateArchived: 'That teammate is archived and cannot receive messages. Choose another teammate from list_agents.',
  relayLimit: `The handoff chain reached its limit of ${TEAM_MAILBOX_RELAY_LIMIT} relays. The message was recorded for audit and copied to the Router, but it was not delivered. Give your result to the Router or to the user instead of continuing the chain.`,
  memoryNotFound: 'No memory with that id. Call list_memories for the current ids.',
  memoryRevisionConflict: 'The memory changed since you read it. Call list_memories and retry with the current revision.',
  invalidMemory: 'Check text, inclusion, memoryId and the revision values.',
}

function failCode(code: TeamAgentErrorCode, detail?: string): LoopbackMcpToolResult {
  const textValue = detail ? `${code}: ${detail}` : `${code}: ${ERROR_TEXT[code]}`
  return fail(textValue)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function teammateRowByAnyTeam(db: DatabaseType, teammateId: string): TeammateSummary | null {
  const row = db.prepare('SELECT * FROM teammates WHERE id = ?').get(teammateId) as TeammateRow | undefined
  return row ? rowToTeammate(row) : null
}

/** Router 是保留 id，可能没有实体行；它同样不能作为 DM 收件人被唤醒。 */
function isRouter(id: string): boolean {
  return id === ROUTER_TEAMMATE_ID
}

function normalizeRecipients(value: unknown): string[] | LoopbackMcpToolResult {
  if (!Array.isArray(value) || value.length === 0) return failCode('refused', 'recipientAgentIds must be a non-empty array.')
  if (value.length > TEAM_AGENT_MAX_RECIPIENTS) {
    return failCode('refused', `recipientAgentIds accepts at most ${TEAM_AGENT_MAX_RECIPIENTS} teammates.`)
  }
  const ids: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      return failCode('refused', 'recipientAgentIds must contain teammate ids.')
    }
    if (!ids.includes(item)) ids.push(item)
  }
  return ids
}

function normalizePaths(value: unknown): string[] | LoopbackMcpToolResult {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string' && item.trim().length > 0)) {
    return failCode('refused', 'paths must be an array of local file paths.')
  }
  if (value.length > TEAM_AGENT_MAX_PATHS) {
    return failCode('refused', `paths accepts at most ${TEAM_AGENT_MAX_PATHS} entries.`)
  }
  return value as string[]
}

function normalizeText(value: unknown): string | LoopbackMcpToolResult {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return failCode('refused', 'text is required.')
  }
  if (value.length > TEAM_AGENT_MAX_TEXT_LENGTH) {
    return failCode('refused', `text accepts at most ${TEAM_AGENT_MAX_TEXT_LENGTH} characters.`)
  }
  return value
}

function normalizeReplyTo(value: unknown): string | null | LoopbackMcpToolResult {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.trim().length === 0) {
    return failCode('refused', 'replyToMessageId must be a message id or null.')
  }
  return value.trim()
}

function normalizeExpectsReply(value: unknown): boolean {
  return value === undefined || value === null ? true : value === true
}

/** 工具调用 id → 幂等消息 id（agent 部分）。pi 不传调用 id 时退化为随机串（至少一次语义）。 */
function toolKeyFor(context: TeamAgentToolContext): string {
  const toolCallId = context.toolCallId?.trim()
  return toolCallId || `pi-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function mapDomainError(err: unknown): LoopbackMcpToolResult {
  if (err instanceof TeamDomainError) {
    switch (err.code) {
      case 'invalidMailboxBody':
        return failCode('refused', `text must be non-empty and at most ${TEAM_AGENT_MAX_TEXT_LENGTH} characters.`)
      case 'invalidMailboxAttachment':
        return failCode('refused', `paths accepts at most ${TEAM_AGENT_MAX_PATHS} file references.`)
      case 'mailboxRelayLimitReached':
        return failCode('relayLimit')
      case 'invalidMailboxMessage':
        return failCode('refused', 'Check recipientAgentIds, replyToMessageId and expectsReply.')
      case 'invalidAgentMemory':
        return failCode('invalidMemory')
      default:
        return fail(err.code)
    }
  }
  return fail(`The team tool failed: ${String(err)}`)
}

function callSendMessage(
  args: Record<string, unknown>,
  context: TeamAgentToolContext,
  host: TeamAgentToolHost,
): LoopbackMcpToolResult {
  const senderId = context.teammateId
  if (!senderId) return failCode('refused', 'Team tools are only available in a teammate DM session.')
  const sender = teammateRowByAnyTeam(host.db.connection, senderId)
  if (!sender) return failCode('teammateNotFound', 'The sender is not a teammate of this team.')
  if (sender.archivedAt !== null) return failCode('teammateArchived')

  const recipients = normalizeRecipients(args.recipientAgentIds)
  if ('content' in recipients) return recipients
  if (recipients.includes(senderId)) return failCode('refused', 'An agent cannot message itself.')

  for (const recipientId of recipients) {
    if (isRouter(recipientId)) continue
    const row = teammateRowByAnyTeam(host.db.connection, recipientId)
    if (!row || row.teamId !== sender.teamId) {
      return failCode('teammateNotFound', `Recipient ${recipientId} is not a teammate of this team.`)
    }
    if (row.archivedAt !== null) return failCode('teammateArchived', `Recipient ${recipientId} (${row.name}) is archived.`)
  }

  const textValue = normalizeText(args.text)
  if (typeof textValue !== 'string') return textValue
  const paths = normalizePaths(args.paths)
  if (!Array.isArray(paths)) return paths
  const replyTo = normalizeReplyTo(args.replyToMessageId)
  if (replyTo !== null && typeof replyTo !== 'string') return replyTo
  const expectsReply = normalizeExpectsReply(args.expectsReply)

  const attachments: MailboxAttachment[] = paths.map(path => ({ type: 'file', ref: path }))
  const now = host.now ?? (() => new Date())
  const at = now().toISOString()

  const messages: Array<{ id: string; toTeammateId: string; relayDepth: number; expectsReply: boolean }> = []
  const toolKey = toolKeyFor(context)
  for (const recipientId of recipients) {
    const messageId = teamAgentToolMessageId(toolKey, recipientId)
    try {
      const result = sendMailboxMessage(host.db.connection, {
        teamId: sender.teamId,
        fromTeammateId: senderId,
        toTeammateId: recipientId,
        body: textValue,
        attachments,
        expectsReply,
        replyToMessageId: replyTo,
        messageId,
        at,
      })
      if (result.relayBlocked) {
        // 落库与 Router 抄送已经发生；只是不再唤醒收件人（mailbox 已标记 copied_to_router）。
        return failCode('relayLimit', `messageId=${result.message.id}`)
      }
      // 工具调用重放（created=false）：回放既有行，不重复投递。
      if (result.created && !isRouter(recipientId)) host.deliver?.(result, sender.teamId)
      messages.push({
        id: result.message.id,
        toTeammateId: recipientId,
        relayDepth: result.message.relayDepth,
        expectsReply: result.message.expectsReply,
      })
    } catch (err) {
      return mapDomainError(err)
    }
  }

  return text({ status: 'accepted', messages })
}

function callListAgents(context: TeamAgentToolContext, host: TeamAgentToolHost): LoopbackMcpToolResult {
  const senderId = context.teammateId
  if (!senderId) return failCode('refused', 'Team tools are only available in a teammate DM session.')
  const sender = teammateRowByAnyTeam(host.db.connection, senderId)
  if (!sender) return failCode('teammateNotFound', 'The sender is not a teammate of this team.')

  const countUnread = host.db.connection.prepare(
    'SELECT COUNT(*) AS count FROM mailbox_messages WHERE team_id = ? AND to_teammate_id = ? AND read_at IS NULL',
  )
  const agents: TeamAgentListEntry[] = listTeammateRows(host.db.connection, sender.teamId).map((teammate) => {
    const queuedMessages = (countUnread.get(sender.teamId, teammate.id) as { count: number }).count
    const runtime = host.runtimeStatus(teammate.id)
    const status: TeamAgentListEntry['status'] = runtime.working
      ? 'working'
      : queuedMessages > 0 ? 'queued' : 'ready'
    const entry: TeamAgentListEntry = {
      id: teammate.id,
      name: teammate.name,
      title: teammate.title,
      status,
      queuedMessages,
    }
    if (runtime.working && runtime.waitingFor && runtime.waitingFor.length > 0) {
      entry.waitingFor = runtime.waitingFor
    }
    return entry
  })
  return text({ agents })
}

function callListChannels(context: TeamAgentToolContext, host: TeamAgentToolHost): LoopbackMcpToolResult {
  const senderId = context.teammateId
  if (!senderId) return failCode('refused', 'Team tools are only available in a teammate DM session.')
  const sender = teammateRowByAnyTeam(host.db.connection, senderId)
  if (!sender) return failCode('teammateNotFound', 'The sender is not a teammate of this team.')

  const channels: TeamAgentChannelEntry[] = listChannelRows(
    host.db.connection,
    sender.teamId,
    false,
  ).map(channel => ({
    id: channel.id,
    name: channel.name,
    purpose: channel.purpose,
    memberCount: listChannelMembersRow(host.db.connection, channel.id).length,
  }))
  return text({ channels })
}

function resolveMemorySender(
  context: TeamAgentToolContext,
  host: TeamAgentToolHost,
): { teammateId: string; teamId: string } | LoopbackMcpToolResult {
  const teammateId = context.teammateId
  if (!teammateId) return failCode('refused', 'Team tools are only available in a teammate DM session.')
  const sender = teammateRowByAnyTeam(host.db.connection, teammateId)
  if (!sender) return failCode('teammateNotFound', 'The sender is not a teammate of this team.')
  return { teammateId, teamId: sender.teamId }
}

function memoryInclusion(value: unknown): AgentMemoryInclusion {
  return parseAgentMemoryInclusion(value) ?? 'essential'
}

function callRemember(
  args: Record<string, unknown>,
  context: TeamAgentToolContext,
  host: TeamAgentToolHost,
): LoopbackMcpToolResult {
  const sender = resolveMemorySender(context, host)
  if ('content' in sender) return sender
  const row = teammateRowByAnyTeam(host.db.connection, sender.teammateId)
  if (row?.archivedAt !== null) return failCode('teammateArchived')
  if (typeof args.text !== 'string' || args.text.trim().length === 0) {
    return failCode('invalidMemory', 'text must be a non-empty string.')
  }
  try {
    const memory = createAgentMemory(host.db.connection, {
      teamId: sender.teamId,
      teammateId: sender.teammateId,
      text: args.text,
      origin: 'automatic',
      inclusion: memoryInclusion(args.inclusion),
      at: (host.now?.() ?? new Date()).toISOString(),
      newId: () => `mem-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    })
    return text({ memory })
  } catch (err) {
    return mapDomainError(err)
  }
}

function callSearchMemories(
  args: Record<string, unknown>,
  context: TeamAgentToolContext,
  host: TeamAgentToolHost,
): LoopbackMcpToolResult {
  const sender = resolveMemorySender(context, host)
  if ('content' in sender) return sender
  try {
    return text(searchAgentMemories(host.db.connection, {
      teammateId: sender.teammateId,
      query: args.query,
      limit: args.limit ?? AGENT_MEMORY_SEARCH_DEFAULT_LIMIT,
      offset: args.offset,
    }))
  } catch (err) {
    return mapDomainError(err)
  }
}

function callListMemories(
  context: TeamAgentToolContext,
  host: TeamAgentToolHost,
): LoopbackMcpToolResult {
  const sender = resolveMemorySender(context, host)
  if ('content' in sender) return sender
  try {
    return text(listAgentMemories(host.db.connection, sender.teammateId))
  } catch (err) {
    return mapDomainError(err)
  }
}

function callSetMemoryInclusion(
  args: Record<string, unknown>,
  context: TeamAgentToolContext,
  host: TeamAgentToolHost,
): LoopbackMcpToolResult {
  const sender = resolveMemorySender(context, host)
  if ('content' in sender) return sender
  if (typeof args.memoryId !== 'string' || args.memoryId.trim() === '') {
    return failCode('invalidMemory', 'memoryId is required.')
  }
  if (args.inclusion !== 'essential' && args.inclusion !== 'searchable') {
    return failCode('invalidMemory', 'inclusion must be essential or searchable.')
  }
  try {
    const memory: AgentMemorySummary = setAgentMemoryInclusion(host.db.connection, {
      teammateId: sender.teammateId,
      memoryId: args.memoryId,
      inclusion: args.inclusion,
      expectedSelectionRevision: typeof args.expectedSelectionRevision === 'number'
        ? args.expectedSelectionRevision
        : undefined,
      actor: 'agent',
      at: (host.now?.() ?? new Date()).toISOString(),
    })
    return text({ memory })
  } catch (err) {
    return mapDomainError(err)
  }
}

function callForgetMemory(
  args: Record<string, unknown>,
  context: TeamAgentToolContext,
  host: TeamAgentToolHost,
): LoopbackMcpToolResult {
  const sender = resolveMemorySender(context, host)
  if ('content' in sender) return sender
  if (typeof args.memoryId !== 'string' || args.memoryId.trim() === '') {
    return failCode('invalidMemory', 'memoryId is required.')
  }
  try {
    const current = getAgentMemory(host.db.connection, sender.teammateId, args.memoryId)
    if (!current) return failCode('memoryNotFound', `No memory ${args.memoryId} to delete.`)
    if (
      typeof args.expectedRevision === 'number'
      && current.revision !== args.expectedRevision
    ) {
      return failCode('memoryRevisionConflict')
    }
    const deleted = deleteAgentMemory(host.db.connection, {
      teammateId: sender.teammateId,
      memoryId: args.memoryId,
      expectedRevision: current.revision,
    })
    if (!deleted) return failCode('memoryRevisionConflict')
    return text({ deleted: true, memoryId: args.memoryId })
  } catch (err) {
    return mapDomainError(err)
  }
}

/**
 * 分发一次 tools/call。业务失败一律回 isError + 稳定 code，让模型自己纠正，
 * 而不是抛 JSON-RPC 错误（两个引擎都会把它变成一句无信息量的「工具调用失败」）。
 */
export async function callTeamAgentTool(
  name: string,
  rawArgs: unknown,
  context: TeamAgentToolContext,
  host: TeamAgentToolHost,
): Promise<LoopbackMcpToolResult> {
  const args: Record<string, unknown> = isRecord(rawArgs) ? rawArgs : {}
  switch (name) {
    case 'send_message':
      return callSendMessage(args, context, host)
    case 'list_agents':
      return callListAgents(context, host)
    case 'list_channels':
      return callListChannels(context, host)
    case 'remember':
      return callRemember(args, context, host)
    case 'search_memories':
      return callSearchMemories(args, context, host)
    case 'list_memories':
      return callListMemories(context, host)
    case 'set_memory_inclusion':
      return callSetMemoryInclusion(args, context, host)
    case 'forget_memory':
      return callForgetMemory(args, context, host)
    default:
      return fail(`Unknown tool "${name}". Available tools: ${TEAM_AGENT_MCP_TOOL_NAMES.join(', ')}.`)
  }
}
