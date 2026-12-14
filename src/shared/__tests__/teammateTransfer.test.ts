/**
 * 迁移/模板格式解码（#172）——纯函数，主进程与测试共用。
 *
 * 断言的是文件格式契约：好文件往返还原、坏条目丢弃 + warning、
 * 高版本拒绝且不写任何数据、模板从严格拒。
 */
import { describe, expect, it } from 'vitest'
import {
  AgentTemplateFile,
  TRANSFER_FORMAT,
  TRANSFER_VERSION,
  TransferFormatError,
  TransferManifestFile,
  containsTransferSecret,
  decodeAgentTemplate,
  decodeTransferManifest,
} from '../teammateTransfer'

function makeAgent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    key: 'agent-1',
    name: 'Scout',
    title: 'Signals',
    instructions: 'Watch the signals.',
    provider: 'anthropic',
    model: 'claude-sonnet-4',
    reasoningEffort: 'high',
    backupModels: [],
    avatarSeed: 'teammate:scout',
    avatarHue: null,
    avatarColor: null,
    avatarUrl: null,
    avatarShape: null,
    avatarFace: null,
    directoryCount: 1,
    skills: [{ name: 'officecli' }],
    mcpServers: [],
    permissionProfile: 'default',
    automationEnabled: false,
    memories: [],
    ...overrides,
  }
}

function makeManifest(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    format: TRANSFER_FORMAT,
    version: TRANSFER_VERSION,
    source: { appVersion: '0.9.7', exportedAt: '2026-12-14T00:00:00.000Z' },
    agents: [makeAgent()],
    channels: [],
    settings: null,
    ...overrides,
  }
}

describe('decodeTransferManifest', () => {
  it('round-trips a valid manifest with agent, channel and settings', () => {
    const manifest = makeManifest({
      channels: [
        {
          key: 'channel-1',
          name: 'launch',
          purpose: 'Launch room',
          instructions: 'Ship weekly',
          members: ['agent-1'],
          coordinator: 'agent-1',
        },
      ],
      settings: {
        mcpServers: [
          {
            name: 'github',
            type: 'http',
            url: 'https://mcp.example.com',
            envNames: ['TOKEN'],
            headerNames: ['Authorization'],
            args: [],
          },
        ],
        groups: [{ name: 'Core', agentKeys: ['agent-1'] }],
      },
    })

    const { manifest: decoded, warnings } = decodeTransferManifest(
      JSON.stringify(manifest),
    )

    expect(warnings).toEqual([])
    expect(decoded.format).toBe(TRANSFER_FORMAT)
    expect(decoded.version).toBe(TRANSFER_VERSION)
    expect(decoded.source.appVersion).toBe('0.9.7')
    expect(decoded.source.exportedAt).toBe('2026-12-14T00:00:00.000Z')
    const agent = decoded.agents[0]
    expect(agent.key).toBe('agent-1')
    expect(agent.name).toBe('Scout')
    expect(agent.skills).toEqual([{ name: 'officecli' }])
    expect(agent.memories).toEqual([])
    expect(decoded.channels).toHaveLength(1)
    expect(decoded.channels[0].members).toEqual(['agent-1'])
    expect(decoded.channels[0].coordinator).toBe('agent-1')
    expect(decoded.settings?.mcpServers[0].envNames).toEqual(['TOKEN'])
    expect(decoded.settings?.mcpServers[0].headerNames).toEqual(['Authorization'])
    expect(decoded.settings?.groups).toEqual([{ name: 'Core', agentKeys: ['agent-1'] }])
  })

  it('carries inline skill markdown and memories with inclusion', () => {
    const manifest = makeManifest({
      agents: [
        makeAgent({
          skills: [{ name: 'my-skill', markdown: '---\nname: my-skill\n---\nDo things.' }],
          memories: [
            { text: 'User prefers terse replies', inclusion: 'essential' },
            { text: 'Project uses pnpm', inclusion: 'searchable' },
          ],
        }),
      ],
    })

    const { manifest: decoded } = decodeTransferManifest(JSON.stringify(manifest))

    expect(decoded.agents[0].skills[0].markdown).toBe('---\nname: my-skill\n---\nDo things.')
    expect(decoded.agents[0].memories).toEqual([
      { text: 'User prefers terse replies', inclusion: 'essential' },
      { text: 'Project uses pnpm', inclusion: 'searchable' },
    ])
  })

  it('rejects a newer version with a stable error and no partial data', () => {
    const manifest = makeManifest({ version: TRANSFER_VERSION + 1 })

    expect(() => decodeTransferManifest(JSON.stringify(manifest))).toThrowError(TransferFormatError)
    try {
      decodeTransferManifest(JSON.stringify(manifest))
    } catch (err) {
      expect((err as TransferFormatError).code).toBe('transferNewerVersion')
      expect((err as TransferFormatError).params.version).toBe(TRANSFER_VERSION + 1)
    }
  })

  it('rejects non-JSON, wrong format tag and empty agents', () => {
    expect(() => decodeTransferManifest('not json')).toThrowError(TransferFormatError)
    expect(() => decodeTransferManifest(JSON.stringify({ format: 'other', version: 1 })))
      .toThrowError(TransferFormatError)
    expect(() => decodeTransferManifest(JSON.stringify(makeManifest({ agents: [] }))))
      .toThrowError(TransferFormatError)
    try {
      decodeTransferManifest(JSON.stringify(makeManifest({ agents: [] })))
    } catch (err) {
      expect((err as TransferFormatError).code).toBe('transferEmpty')
    }
  })

  it('drops an invalid agent with a warning and keeps the rest', () => {
    const manifest = makeManifest({
      agents: [
        makeAgent({ key: 'agent-1' }),
        makeAgent({ key: 'agent-2', name: '' }),
        makeAgent({ key: 'agent-3', model: 'not a model!' }),
      ],
    })

    const { manifest: decoded, warnings } = decodeTransferManifest(JSON.stringify(manifest))

    expect(decoded.agents.map((agent) => agent.key)).toEqual(['agent-1'])
    expect(warnings.map((w) => w.key)).toEqual([
      'team.transfer.warnings.agentInvalid',
      'team.transfer.warnings.agentInvalid',
    ])
    expect(warnings[0].params.number).toBe(2)
  })

  it('drops duplicate agent keys with a warning', () => {
    const manifest = makeManifest({
      agents: [makeAgent({ key: 'a' }), makeAgent({ key: 'a', name: 'Copy' })],
    })

    const { manifest: decoded, warnings } = decodeTransferManifest(JSON.stringify(manifest))

    expect(decoded.agents).toHaveLength(1)
    expect(warnings.map((w) => w.key)).toEqual(['team.transfer.warnings.agentInvalid'])
  })

  it('drops channels that reference unknown agents or have no importable members', () => {
    const manifest = makeManifest({
      channels: [
        { key: 'c1', name: 'ok', purpose: '', instructions: '', members: ['agent-1'], coordinator: 'agent-1' },
        { key: 'c2', name: 'ghost', purpose: '', instructions: '', members: ['ghost-agent'], coordinator: null },
        { key: 'c3', name: '', purpose: '', instructions: '', members: ['agent-1'], coordinator: null },
      ],
    })

    const { manifest: decoded, warnings } = decodeTransferManifest(JSON.stringify(manifest))

    expect(decoded.channels.map((channel) => channel.name)).toEqual(['ok'])
    expect(warnings.map((w) => w.key)).toEqual([
      'team.transfer.warnings.channelNoMembers',
      'team.transfer.warnings.channelInvalid',
    ])
  })

  it('drops an invalid settings block with a warning instead of failing the file', () => {
    const manifest = makeManifest({ settings: { mcpServers: 'not a list' } })

    const { manifest: decoded, warnings } = decodeTransferManifest(JSON.stringify(manifest))

    expect(decoded.settings).toBeNull()
    expect(warnings.map((w) => w.key)).toEqual(['team.transfer.warnings.settingsInvalid'])
  })

  it('drops a single invalid MCP entry but keeps valid ones', () => {
    const manifest = makeManifest({
      settings: {
        mcpServers: [
          { name: 'ok', type: 'http' as const, url: 'https://x.example', envNames: [], headerNames: [], args: [] },
          { name: 'bad', url: 'https://x.example', envNames: 42 },
        ],
        groups: [],
      },
    })

    const { manifest: decoded, warnings } = decodeTransferManifest(JSON.stringify(manifest))

    expect(decoded.settings?.mcpServers.map((entry) => entry.name)).toEqual(['ok'])
    expect(warnings.map((w) => w.key)).toEqual(['team.transfer.warnings.mcpInvalid'])
  })

  it('normalizes the coordinator to null when it is not among members', () => {
    const manifest = makeManifest({
      channels: [
        { key: 'c1', name: 'ok', purpose: '', instructions: '', members: ['agent-1'], coordinator: 'ghost' },
      ],
    })

    const { manifest: decoded } = decodeTransferManifest(JSON.stringify(manifest))

    expect(decoded.channels[0].coordinator).toBeNull()
  })

  it('round-trips nullable avatar and permission fields', () => {
    const manifest = makeManifest({
      agents: [
        makeAgent({
          avatarHue: 150,
          avatarColor: '#3ecf8e',
          avatarShape: 'cercle',
          avatarFace: 'curieux',
          avatarUrl: 'https://example.com/a.png',
          permissionProfile: 'bypassPermissions',
          automationEnabled: true,
          backupModels: [{ provider: 'anthropic', model: 'claude-haiku-4', effort: 'low' }],
        }),
      ],
    })

    const { manifest: decoded } = decodeTransferManifest(JSON.stringify(manifest))

    const agent = decoded.agents[0]
    expect(agent.avatarHue).toBe(150)
    expect(agent.avatarColor).toBe('#3ecf8e')
    expect(agent.avatarShape).toBe('cercle')
    expect(agent.avatarFace).toBe('curieux')
    expect(agent.avatarUrl).toBe('https://example.com/a.png')
    expect(agent.permissionProfile).toBe('bypassPermissions')
    expect(agent.automationEnabled).toBe(true)
    expect(agent.backupModels).toEqual([{ provider: 'anthropic', model: 'claude-haiku-4', effort: 'low' }])
  })
})

describe('decodeAgentTemplate', () => {
  function makeTemplate(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      format: 'spacecode-agent-template',
      version: 1,
      source: { appVersion: '0.9.7', exportedAt: '2026-12-14T00:00:00.000Z' },
      name: 'Scout',
      title: 'Signals',
      instructions: 'Watch the signals.',
      provider: 'anthropic',
      model: 'claude-sonnet-4',
      reasoningEffort: 'high',
      avatarSeed: 'teammate:scout',
      avatarHue: null,
      avatarColor: null,
      avatarUrl: null,
      avatarShape: null,
      avatarFace: null,
      skills: [{ name: 'my-skill', markdown: '# my-skill\nbody' }],
      openers: ['帮我整理今天的信号'],
      ...overrides,
    }
  }

  it('round-trips a valid template including inline skill markdown', () => {
    const template: AgentTemplateFile = decodeAgentTemplate(JSON.stringify(makeTemplate()))

    expect(template.format).toBe('spacecode-agent-template')
    expect(template.name).toBe('Scout')
    expect(template.skills[0].markdown).toBe('# my-skill\nbody')
    expect(template.openers).toEqual(['帮我整理今天的信号'])
  })

  it('rejects a newer version', () => {
    expect(() => decodeAgentTemplate(JSON.stringify(makeTemplate({ version: 2 }))))
      .toThrowError(TransferFormatError)
  })

  it('is strict: any invalid field rejects the whole file', () => {
    expect(() => decodeAgentTemplate(JSON.stringify(makeTemplate({ name: '' }))))
      .toThrowError(TransferFormatError)
    expect(() => decodeAgentTemplate(JSON.stringify(makeTemplate({ avatarSeed: 'bad seed!' }))))
      .toThrowError(TransferFormatError)
    expect(() => decodeAgentTemplate('not json')).toThrowError(TransferFormatError)
    expect(() => decodeAgentTemplate(JSON.stringify({ format: 'other', version: 1 })))
      .toThrowError(TransferFormatError)
  })

  it('accepts a template without skills and openers', () => {
    const template = decodeAgentTemplate(JSON.stringify(makeTemplate({ skills: undefined, openers: undefined })))

    expect(template.skills).toEqual([])
    expect(template.openers).toEqual([])
  })
})

describe('containsTransferSecret', () => {
  it('flags known key formats', () => {
    expect(containsTransferSecret('use sk-ant-api03-1234567890abcdef to call')).toBe(true)
    expect(containsTransferSecret('token: ghp_1234567890abcdefghijklmnop')).toBe(true)
    expect(containsTransferSecret('-----BEGIN RSA PRIVATE KEY-----')).toBe(true)
    expect(containsTransferSecret('AKIAIOSFODNN7EXAMPLE1234')).toBe(true)
  })

  it('does not flag ordinary text', () => {
    expect(containsTransferSecret('Watch the signals and report back.')).toBe(false)
    expect(containsTransferSecret('api key 应该放在设置页，不要写在指令里。')).toBe(false)
    expect(containsTransferSecret('')).toBe(false)
  })
})

describe('type contract', () => {
  it('TransferManifestFile and AgentTemplateFile are the exported decode targets', () => {
    const manifest: TransferManifestFile = {
      format: TRANSFER_FORMAT,
      version: TRANSFER_VERSION,
      source: { appVersion: 'x', exportedAt: null },
      agents: [],
      channels: [],
      settings: null,
    }
    expect(manifest.format).toBe(TRANSFER_FORMAT)
  })
})
