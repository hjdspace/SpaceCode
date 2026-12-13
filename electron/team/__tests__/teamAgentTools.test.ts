// @vitest-environment node
/**
 * #160 队友工具面 — 跨 seam 集成测试。
 *
 * 用真实的 MCP 客户端走真实的 loopback HTTP 服务器 + 真实的 TeamService / SQLite：
 * 只测仓储的测试对「引擎能不能真正调用 send_message」零敏感，这里必须握手一次。
 *
 * 覆盖验收：
 *  - A 调 send_message 后 accepted，Mailbox 行落库且投递事件带作者与收件人会话 id；
 *  - 自发、已归档、未知队友、超接力上限四类拒绝都有稳定 code；
 *  - 连续接力超过 6 轮被拦下且 Router 收到抄送（copied_to_router=1）；
 *  - 同一工具调用 id 重放只落一行；
 *  - list_agents / list_channels 的只读投影。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Client } from '../../../engine/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js'
import { StreamableHTTPClientTransport } from '../../../engine/node_modules/@modelcontextprotocol/sdk/dist/esm/client/streamableHttp.js'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService, type TeamService } from '../service'
import { createTeamAgentMcpServer } from '../teamAgentMcpServer'
import { callTeamAgentTool } from '../teamAgentTools'
import { teammateDmEngineSessionId } from '../dmSessionId'
import {
  TEAM_MAILBOX_RELAY_LIMIT,
  type ChannelSummary,
  type MailboxMessageSummary,
  type TeamDeliveryEvent,
  type TeamMailboxMessagePage,
  type TeammateSummary,
} from '@/shared/channels/team'
import type { LoopbackMcpServer } from '../../tools/loopbackMcpServer'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-team-agent-tools-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return db
}

let idCounter = 0
function makeService(db: TeamDatabase) {
  return createTeamService({
    db,
    now: () => new Date('2026-12-05T09:00:00.000Z'),
    newTeammateId: () => `tm-${++idCounter}`,
    newMessageId: () => `mbx-${++idCounter}`,
  })
}

function createTeammate(service: TeamService, name: string): TeammateSummary {
  return service.execute({
    type: 'team.teammate.create',
    teammate: { name, model: 'm', provider: 'anthropic', instructions: '' },
  }) as TeammateSummary
}

function loadInbox(service: TeamService, teammateId: string): TeamMailboxMessagePage {
  return service.execute({ type: 'team.mailbox.load', teammateId }) as TeamMailboxMessagePage
}

function textOf(result: { content: Array<{ type: string; text: string }>; isError?: boolean }): string {
  return result.content[0]?.text ?? ''
}

describe('#160 队友工具面 — 真实 MCP 协议', () => {
  let db: TeamDatabase
  let service: TeamService
  let server: LoopbackMcpServer
  let client: Client | null = null
  const deliveries: TeamDeliveryEvent[] = []

  beforeEach(async () => {
    db = makeDatabase()
    service = makeService(db)
    server = createTeamAgentMcpServer({
      db,
      runtimeStatus: () => ({ working: false }),
      deliverEvent: (event) => deliveries.push(event),
    })
    await server.start()
  })

  afterEach(async () => {
    if (client) {
      await client.close()
      client = null
    }
    await server.stop()
    deliveries.length = 0
    while (openDatabases.length > 0) openDatabases.pop()!.close()
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
  })

  async function connect(sessionId: string, teammateId: string): Promise<Client> {
    const created = new Client({ name: 'spacecode-test-client', version: '1.0.0' })
    const entry = server.entry(sessionId, 'D:/work/demo', { teammate: teammateId })
    await created.connect(
      new StreamableHTTPClientTransport(new URL(entry.url), { requestInit: { headers: entry.headers } }),
    )
    client = created
    return created
  }

  it('lists the team tools including the five memory tools', async () => {
    const alice = createTeammate(service, 'Alice')
    const connected = await connect('sess-alice', alice.id)
    const tools = await connected.listTools()
    expect(tools.tools.map(tool => tool.name).sort()).toEqual([
      'forget_memory',
      'list_agents',
      'list_channels',
      'list_memories',
      'remember',
      'search_memories',
      'send_message',
      'set_memory_inclusion',
    ])
  })

  it('list_agents exposes teammates and their status', async () => {
    const alice = createTeammate(service, 'Alice')
    const bob = createTeammate(service, 'Bob')
    createTeammate(service, 'Carol')

    const connected = await connect('sess-alice', alice.id)
    const result = await connected.callTool({ name: 'list_agents', arguments: {} })
    const payload = JSON.parse(textOf(result as never)) as { agents: Array<{ id: string; name: string; status: string }> }
    expect(payload.agents.map(agent => agent.id)).toEqual(expect.arrayContaining([alice.id, bob.id]))
    expect(payload.agents.find(agent => agent.id === bob.id)).toMatchObject({ name: 'Bob', status: 'ready' })
  })

  it('list_channels reports active channels with member counts', async () => {
    const alice = createTeammate(service, 'Alice')
    const bob = createTeammate(service, 'Bob')
    const channel = service.execute({ type: 'team.channel.create', name: 'general', purpose: 'all hands' }) as ChannelSummary
    service.execute({ type: 'team.channel.addMember', channelId: channel.id, memberId: alice.id, role: 'agent' })
    service.execute({ type: 'team.channel.addMember', channelId: channel.id, memberId: bob.id, role: 'agent' })

    const connected = await connect('sess-alice', alice.id)
    const result = await connected.callTool({ name: 'list_channels', arguments: {} })
    const payload = JSON.parse(textOf(result as never)) as { channels: Array<{ id: string; name: string; memberCount: number }> }
    expect(payload.channels).toEqual([
      expect.objectContaining({ id: channel.id, name: 'general', memberCount: 2 }),
    ])
  })

  it('memory tools write, search in Chinese, move inclusion and forget', async () => {
    const alice = createTeammate(service, 'Alice')
    const connected = await connect('sess-alice', alice.id)

    const remembered = await connected.callTool({
      name: 'remember',
      arguments: { text: '部署走 staging 分支', inclusion: 'essential' },
    })
    expect(remembered.isError).toBeFalsy()
    const created = JSON.parse(textOf(remembered as never)) as { memory: {
      id: string
      text: string
      inclusion: string
      origin: string
      revision: number
      selectionRevision: number
    } }
    expect(created.memory).toMatchObject({
      text: '部署走 staging 分支',
      inclusion: 'essential',
      origin: 'automatic',
    })

    const searched = await connected.callTool({
      name: 'search_memories',
      arguments: { query: 'staging' },
    })
    expect(searched.isError).toBeFalsy()
    const found = JSON.parse(textOf(searched as never)) as { memories: Array<{ id: string }> }
    expect(found.memories.map(memory => memory.id)).toContain(created.memory.id)

    const listed = await connected.callTool({ name: 'list_memories', arguments: {} })
    const list = JSON.parse(textOf(listed as never)) as {
      essential: Array<{ id: string }>
      usage: { essentialCount: number; budgetBytes: number }
    }
    expect(list.usage).toMatchObject({ essentialCount: 1, budgetBytes: 8192 })

    const moved = await connected.callTool({
      name: 'set_memory_inclusion',
      arguments: {
        memoryId: created.memory.id,
        inclusion: 'searchable',
        expectedSelectionRevision: created.memory.selectionRevision,
      },
    })
    expect(moved.isError).toBeFalsy()
    expect(JSON.parse(textOf(moved as never)).memory.inclusion).toBe('searchable')

    const forgotten = await connected.callTool({
      name: 'forget_memory',
      arguments: { memoryId: created.memory.id, expectedRevision: created.memory.revision },
    })
    expect(forgotten.isError).toBeFalsy()
    expect(JSON.parse(textOf(forgotten as never))).toMatchObject({ deleted: true })

    const after = await connected.callTool({ name: 'list_memories', arguments: {} })
    expect(JSON.parse(textOf(after as never)).usage.essentialCount).toBe(0)
  })

  it('memory writes reject a stale revision with a stable code', async () => {
    const alice = createTeammate(service, 'Alice')
    const connected = await connect('sess-alice', alice.id)
    const remembered = await connected.callTool({
      name: 'remember',
      arguments: { text: 'release needs a changelog' },
    })
    const created = JSON.parse(textOf(remembered as never)) as { memory: { id: string } }

    const stale = await connected.callTool({
      name: 'forget_memory',
      arguments: { memoryId: created.memory.id, expectedRevision: 99 },
    })
    // 版本不符时仓储不改动；工具面给出稳定 code 让模型重读
    expect(stale.isError).toBe(true)
    expect(textOf(stale as never)).toContain('memoryRevisionConflict')
  })


  it('send_message returns accepted, persists the row and emits a delivery with author and session id', async () => {
    const alice = createTeammate(service, 'Alice')
    const bob = createTeammate(service, 'Bob')

    const connected = await connect('sess-alice', alice.id)
    const result = await connected.callTool({
      name: 'send_message',
      arguments: {
        recipientAgentIds: [bob.id],
        text: 'Please summarize the docs',
        expectsReply: true,
      },
    })
    expect(result.isError).toBeFalsy()
    const payload = JSON.parse(textOf(result as never)) as { status: string; messages: Array<{ id: string; toTeammateId: string }> }
    expect(payload.status).toBe('accepted')
    expect(payload.messages).toHaveLength(1)

    const inbox = loadInbox(service, bob.id)
    expect(inbox.messages).toHaveLength(1)
    expect(inbox.messages[0]).toMatchObject({
      fromTeammateId: alice.id,
      toTeammateId: bob.id,
      body: 'Please summarize the docs',
      expectsReply: true,
      copiedToRouter: true,
    })

    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]).toMatchObject({
      messageId: inbox.messages[0]!.id,
      fromTeammateId: alice.id,
      fromTeammateName: 'Alice',
      toTeammateId: bob.id,
      sessionId: teammateDmEngineSessionId(bob.id),
      expectsReply: true,
    })
  })

  it('refuses a message to itself with the stable refused code', async () => {
    const alice = createTeammate(service, 'Alice')
    const connected = await connect('sess-alice', alice.id)
    const result = await connected.callTool({
      name: 'send_message',
      arguments: { recipientAgentIds: [alice.id], text: 'hi me' },
    })
    expect(result.isError).toBe(true)
    expect(textOf(result as never)).toContain('refused')
  })

  it('refuses an unknown teammate with teammateNotFound', async () => {
    const alice = createTeammate(service, 'Alice')
    const connected = await connect('sess-alice', alice.id)
    const result = await connected.callTool({
      name: 'send_message',
      arguments: { recipientAgentIds: ['tm-ghost'], text: 'hello?' },
    })
    expect(result.isError).toBe(true)
    expect(textOf(result as never)).toContain('teammateNotFound')
  })

  it('refuses an archived teammate with teammateArchived', async () => {
    const alice = createTeammate(service, 'Alice')
    const bob = createTeammate(service, 'Bob')
    service.execute({ type: 'team.teammate.archive', teammateId: bob.id })

    const connected = await connect('sess-alice', alice.id)
    const result = await connected.callTool({
      name: 'send_message',
      arguments: { recipientAgentIds: [bob.id], text: 'still there?' },
    })
    expect(result.isError).toBe(true)
    expect(textOf(result as never)).toContain('teammateArchived')
  })
})

describe('#160 队友工具面 — 接力上限与幂等', () => {
  let db: TeamDatabase
  let service: TeamService

  beforeEach(() => {
    db = makeDatabase()
    service = makeService(db)
  })

  afterEach(() => {
    while (openDatabases.length > 0) openDatabases.pop()!.close()
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
  })

  function buildRelayChain(from: string, to: string): string {
    // depth 0..RELAY_LIMIT-1 连续接力：最后一条是 depth RELAY_LIMIT-1。
    let messageId: string | null = null
    let sender = from
    let recipient = to
    for (let i = 0; i < TEAM_MAILBOX_RELAY_LIMIT; i++) {
      const result = service.execute({
        type: 'team.mailbox.send',
        fromTeammateId: sender,
        toTeammateId: recipient,
        body: `relay ${i}`,
        ...(messageId ? { replyToMessageId: messageId } : {}),
      }) as { message: MailboxMessageSummary; relayBlocked: boolean }
      messageId = result.message.id
      const nextSender = recipient
      recipient = sender
      sender = nextSender
    }
    return messageId!
  }

  it('blocks the next relay with relayLimit, keeps the row and copies the Router', async () => {
    const alice = createTeammate(service, 'Alice')
    const bob = createTeammate(service, 'Bob')
    const lastMessageId = buildRelayChain(alice.id, bob.id)

    // A→B→A→…→B 共 RELAY_LIMIT 条后，链尾是 Bob 发给 Alice；Alice 回复 Bob
    // 就是第 RELAY_LIMIT 层，必须被拦下。
    const result = await callTeamAgentTool('send_message', {
      recipientAgentIds: [bob.id],
      text: 'one more hop',
      replyToMessageId: lastMessageId,
    }, {
      sessionId: 'sess-alice',
      teammateId: alice.id,
    }, {
      db,
      runtimeStatus: () => ({ working: false }),
    })

    expect(result.isError).toBe(true)
    expect(textOf(result as never)).toContain('relayLimit')

    const inbox = loadInbox(service, bob.id)
    const blocked = inbox.messages.find(message => message.body === 'one more hop')
    expect(blocked).toBeDefined()
    expect(blocked!.relayDepth).toBe(TEAM_MAILBOX_RELAY_LIMIT)
    expect(blocked!.copiedToRouter).toBe(true)
  })

  it('replays the same tool call id into one row', async () => {
    const alice = createTeammate(service, 'Alice')
    const bob = createTeammate(service, 'Bob')
    const host = { db, runtimeStatus: () => ({ working: false }) }
    const context = { sessionId: 'sess-alice', teammateId: alice.id, toolCallId: 'toolu_replay_01' }

    const first = await callTeamAgentTool('send_message', {
      recipientAgentIds: [bob.id],
      text: 'idempotent task',
    }, context, host)
    const second = await callTeamAgentTool('send_message', {
      recipientAgentIds: [bob.id],
      text: 'idempotent task',
    }, context, host)

    expect(first.isError).toBeFalsy()
    expect(second.isError).toBeFalsy()
    expect(loadInbox(service, bob.id).messages).toHaveLength(1)
  })

  it('a reply with no explicit messageId uses the tool call id for idempotency', async () => {
    const alice = createTeammate(service, 'Alice')
    const bob = createTeammate(service, 'Bob')
    const host = { db, runtimeStatus: () => ({ working: false }) }
    const request = await callTeamAgentTool('send_message', {
      recipientAgentIds: [bob.id],
      text: 'do the thing',
    }, { sessionId: 'sess-alice', teammateId: alice.id, toolCallId: 'toolu_req_01' }, host)
    const requestPayload = JSON.parse(textOf(request as never)) as { messages: Array<{ id: string }> }

    // Bob 端没有显式 replyToMessageId，只回给 Alice：幂等键仍是工具调用 id。
    const context = { sessionId: 'sess-bob', teammateId: bob.id, toolCallId: 'toolu_reply_01' }
    const first = await callTeamAgentTool('send_message', {
      recipientAgentIds: [alice.id],
      text: 'done',
      expectsReply: false,
      replyToMessageId: requestPayload.messages[0]!.id,
    }, context, host)
    const second = await callTeamAgentTool('send_message', {
      recipientAgentIds: [alice.id],
      text: 'done',
      expectsReply: false,
      replyToMessageId: requestPayload.messages[0]!.id,
    }, context, host)
    expect(first.isError).toBeFalsy()
    expect(second.isError).toBeFalsy()

    const inbox = loadInbox(service, alice.id)
    expect(inbox.messages.filter(message => message.body === 'done')).toHaveLength(1)
  })
})