// @vitest-environment node
/**
 * Pure parsing helpers of pluginsService: CLI JSON salvage, catalog-driven
 * installed/available merging, manifest enrichment and component extraction.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const electronMock = vi.hoisted(() => ({
  getPath: vi.fn(() => ''),
}))

vi.mock('electron', () => ({
  app: {
    getPath: electronMock.getPath,
    getAppPath: vi.fn(() => ''),
    get isPackaged() {
      return false
    },
  },
  ipcMain: { handle: vi.fn() },
  shell: {},
  net: { fetch: vi.fn() },
}))

import { buildPluginList, extractPluginComponents, parseCliJsonOutput, scanPluginDirectory, type CatalogEntry } from '../pluginsService'

let workDir: string

beforeEach(() => {
  workDir = mkdtempSync(join(tmpdir(), 'plugins-service-test-'))
  electronMock.getPath.mockReturnValue(workDir)
})

afterEach(() => {
  rmSync(workDir, { recursive: true, force: true })
})

describe('parseCliJsonOutput', () => {
  it('parses plain JSON', () => {
    expect(parseCliJsonOutput('{"installed":[],"available":[]}')).toEqual({ installed: [], available: [] })
  })

  it('returns null for empty output', () => {
    expect(parseCliJsonOutput('   ')).toBeNull()
  })

  it('salvages JSON after leading log lines', () => {
    const out = 'loading marketplace...\nwarn: slow network\n{"installed":[{"id":"a@m"}],"available":[]}'
    expect(parseCliJsonOutput(out)).toEqual({ installed: [{ id: 'a@m' }], available: [] })
  })

  it('falls back to first-to-last brace slice for pretty-printed JSON with prefixes', () => {
    const out = 'log line\n{\n  "installed": [],\n  "available": []\n}\ntrailing note'
    expect(parseCliJsonOutput(out)).toEqual({ installed: [], available: [] })
  })

  it('returns null for non-JSON garbage', () => {
    expect(parseCliJsonOutput('plugin list failed')).toBeNull()
  })
})

describe('extractPluginComponents', () => {
  it('flattens component arrays and counts each type', () => {
    const entry: CatalogEntry = {
      components: {
        commands: ['deploy', { name: 'rollback' }],
        skills: ['review'],
        agents: [{ name: 'planner' }],
        hooks: ['post-edit'],
        mcpServers: ['db'],
        lspServers: [],
      },
    }
    const { components, componentCounts } = extractPluginComponents(entry)
    expect(componentCounts).toEqual({
      skills: 1,
      commands: 2,
      agents: 1,
      hooks: 1,
      mcpServers: 1,
      lspServers: 0,
      bin: 0,
    })
    expect(components).toEqual([
      { type: 'skill', name: 'review' },
      { type: 'command', name: 'deploy' },
      { type: 'command', name: 'rollback' },
      { type: 'agent', name: 'planner' },
      { type: 'hook', name: 'post-edit' },
      { type: 'mcp', name: 'db' },
    ])
  })

  it('returns zero counts when components are missing or malformed', () => {
    const { components, componentCounts } = extractPluginComponents(undefined)
    expect(components).toEqual([])
    expect(componentCounts).toEqual({
      skills: 0,
      commands: 0,
      agents: 0,
      hooks: 0,
      mcpServers: 0,
      lspServers: 0,
      bin: 0,
    })
    expect(extractPluginComponents({ components: { skills: 'nope' } as unknown as Record<string, unknown> }).components).toEqual([])
  })
})

describe('buildPluginList', () => {
  it('enriches installed entries from manifest and catalog, parses marketplace from id', () => {
    const installPath = join(workDir, 'cache', 'my-plugin')
    mkdirSync(join(installPath, '.claude-plugin'), { recursive: true })
    writeFileSync(
      join(installPath, '.claude-plugin', 'plugin.json'),
      JSON.stringify({
        name: 'manifest-name',
        description: 'from manifest',
        version: '2.1.0',
        author: { name: 'Ada' },
        keywords: ['k'],
      }),
    )

    const catalog: Record<string, CatalogEntry> = {
      'my-plugin@official': {
        unique_installs: 42,
        marketplace_entry: {
          description: 'catalog desc',
          author: { name: 'Catalog Author' },
          category: 'productivity',
          homepage: 'https://example.com',
        },
        components: { skills: ['s1', 's2'], commands: ['c1'] },
      },
      'offer@community': {
        unique_installs: 1500,
        marketplace_entry: {
          description: 'offer desc',
          author: { name: 'Grace' },
          category: 'dev',
        },
        components: { agents: ['a1'], mcpServers: ['m1'] },
      },
    }

    const { installed, available } = buildPluginList(
      [
        {
          id: 'my-plugin@official',
          version: '1.0.0',
          scope: 'user',
          enabled: true,
          installPath,
          installedAt: '2026-01-01',
          lastUpdated: '2026-01-02',
        },
      ],
      [
        { pluginId: 'my-plugin@official', name: 'dup', description: 'dup', marketplaceName: 'official' },
        { pluginId: 'offer@community', name: 'offer', description: '', marketplaceName: 'community', installCount: 1500 },
      ],
      catalog,
    )

    expect(installed).toHaveLength(1)
    expect(installed[0]).toMatchObject({
      id: 'my-plugin@official',
      name: 'manifest-name',
      description: 'from manifest',
      version: '1.0.0',
      scope: 'user',
      enabled: true,
      marketplaceName: 'official',
      author: 'Ada',
      category: 'productivity',
      homepage: 'https://example.com',
    })
    expect(installed[0].componentCounts).toMatchObject({ skills: 2, commands: 1 })
    expect(installed[0].components).toHaveLength(3)

    expect(available).toHaveLength(1)
    expect(available[0]).toMatchObject({
      pluginId: 'offer@community',
      name: 'offer',
      description: 'offer desc',
      marketplaceName: 'community',
      author: 'Grace',
      category: 'dev',
      installCount: 1500,
    })
    expect(available[0].componentCounts).toMatchObject({ agents: 1, mcpServers: 1 })
  })

  it('falls back gracefully for missing manifest and malformed raw entries', () => {
    const { installed, available } = buildPluginList(
      [
        null,
        { id: '' },
        { id: 'bare@market' },
      ],
      [
        { pluginId: '' },
        null,
        { pluginId: 'solo', marketplaceName: '' },
      ],
      {},
    )

    expect(installed).toHaveLength(1)
    expect(installed[0]).toMatchObject({
      id: 'bare@market',
      name: 'bare',
      description: '',
      version: '',
      scope: 'user',
      enabled: true,
      marketplaceName: 'market',
    })

    expect(available).toHaveLength(1)
    expect(available[0]).toMatchObject({
      pluginId: 'solo',
      name: 'solo',
      marketplaceName: 'unknown',
    })
  })

  it('treats enabled=false as disabled and invalid raw payloads as empty lists', () => {
    const { installed, available } = buildPluginList(
      [{ id: 'off@m', enabled: false }],
      undefined,
      {},
    )
    expect(installed[0].enabled).toBe(false)
    expect(available).toEqual([])

    expect(buildPluginList('not-array', {}, {}).installed).toEqual([])
  })
})

describe('scanPluginDirectory', () => {
  it('discovers skills, commands, agents, hooks, mcp/lsp servers and bins from on-disk layout', () => {
    const root = join(workDir, 'demo-plugin')
    mkdirSync(join(root, 'skills', 'review'), { recursive: true })
    writeFileSync(join(root, 'skills', 'review', 'SKILL.md'), '# review')
    mkdirSync(join(root, 'commands'), { recursive: true })
    writeFileSync(join(root, 'commands', 'deploy.md'), '# deploy')
    mkdirSync(join(root, 'agents'), { recursive: true })
    writeFileSync(join(root, 'agents', 'planner.md'), '# planner')
    mkdirSync(join(root, 'hooks'), { recursive: true })
    writeFileSync(
      join(root, 'hooks', 'hooks.json'),
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash' }], Stop: [] } }),
    )
    writeFileSync(
      join(root, '.mcp.json'),
      JSON.stringify({ mcpServers: { database: { command: 'db-mcp' } } }),
    )
    writeFileSync(
      join(root, '.lsp.json'),
      JSON.stringify({ lspServers: { ts: { command: 'ts-lsp' } } }),
    )
    mkdirSync(join(root, 'bin'), { recursive: true })
    writeFileSync(join(root, 'bin', 'run-tool'), '#!/bin/sh')

    const { components, componentCounts } = scanPluginDirectory(root)

    expect(componentCounts).toEqual({
      skills: 1,
      commands: 1,
      agents: 1,
      hooks: 2,
      mcpServers: 1,
      lspServers: 1,
      bin: 1,
    })
    expect(components).toEqual(expect.arrayContaining([
      { type: 'skill', name: 'review' },
      { type: 'command', name: 'deploy' },
      { type: 'agent', name: 'planner' },
      { type: 'hook', name: 'PreToolUse' },
      { type: 'hook', name: 'Stop' },
      { type: 'mcp', name: 'database' },
      { type: 'lsp', name: 'ts' },
      { type: 'bin', name: 'run-tool' },
    ]))
  })
})
