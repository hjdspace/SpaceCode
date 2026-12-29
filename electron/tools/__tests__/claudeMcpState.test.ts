// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { join } from 'path'

/**
 * `~/.claude.json` 是 Claude Code 的全局状态文件：读取要按引擎口径合并
 * user/local scope 并识别项目级 disabledMcpServers；写入只能动
 * `disabledMcpServers` 一个键，其余字段必须原样保留，损坏文件拒绝写。
 */

const store = vi.hoisted(() => ({
  files: new Map<string, string>(),
  writes: 0,
  writeShouldThrow: false,
}))

vi.mock('fs', () => ({
  existsSync: (p: string) => store.files.has(String(p)),
  readFileSync: (p: string) => {
    const value = store.files.get(String(p))
    if (value === undefined) throw new Error(`ENOENT: no such file, open '${p}'`)
    return value
  },
  writeFileSync: (p: string, data: string) => {
    if (store.writeShouldThrow) throw new Error('EACCES: permission denied')
    store.writes++
    store.files.set(String(p), String(data))
  },
  renameSync: (from: string, to: string) => {
    const value = store.files.get(String(from))
    if (value === undefined) throw new Error(`ENOENT: rename source '${from}'`)
    store.files.delete(String(from))
    store.files.set(String(to), value)
  },
  unlinkSync: (p: string) => {
    store.files.delete(String(p))
  },
  realpathSync: (p: string) => String(p),
}))

vi.mock('../../infra/logger', () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}))

import {
  readClaudeMcpState,
  resolveClaudeProjectKey,
  setClaudeMcpEnabled,
} from '../claudeMcpState'

const HOME = '/fake-home'
const CLAUDE_JSON = join(HOME, '.claude.json')
const REPO = '/repo'
const REPO_GIT = join(REPO, '.git')

function seedClaudeJson(value: unknown): void {
  store.files.set(CLAUDE_JSON, JSON.stringify(value, null, 2))
}

function readClaudeJson(): any {
  return JSON.parse(store.files.get(CLAUDE_JSON) as string)
}

beforeEach(() => {
  store.files.clear()
  store.writes = 0
  store.writeShouldThrow = false
  // 默认把 REPO 当成 git 根
  store.files.set(REPO_GIT, '')
})

describe('resolveClaudeProjectKey', () => {
  it('walks up to the git root and normalizes separators to forward slashes', () => {
    const key = resolveClaudeProjectKey(join(REPO, 'packages', 'app'))
    expect(key).not.toContain('\\')
    expect(key.endsWith('/repo')).toBe(true)
  })

  it('falls back to the project directory when there is no .git', () => {
    const noGit = '/plain/dir'
    expect(resolveClaudeProjectKey(noGit).endsWith('/plain/dir')).toBe(true)
  })
})

describe('readClaudeMcpState', () => {
  it('merges user and local scopes with local winning, and marks disabled entries', () => {
    seedClaudeJson({
      mcpServers: {
        shared: { command: 'user-shared' },
        'user-only': { command: 'user-cmd', args: ['a'] },
      },
      projects: {
        [REPO]: {
          mcpServers: {
            shared: { command: 'local-shared' },
            'local-only': { type: 'http', url: 'https://example.com/mcp' },
          },
          disabledMcpServers: ['local-only'],
        },
      },
    })

    const state = readClaudeMcpState(REPO, { homeDir: HOME })

    expect(state.path).toBe(CLAUDE_JSON)
    expect(state.projectKey).toBe(resolveClaudeProjectKey(REPO))
    expect(state.disabled).toEqual(['local-only'])
    expect(state.servers).toEqual([
      {
        name: 'local-only',
        scope: 'local',
        config: { type: 'http', url: 'https://example.com/mcp' },
        enabled: false,
        shadowedByManaged: false,
      },
      {
        name: 'shared',
        scope: 'local',
        config: { command: 'local-shared' },
        enabled: true,
        shadowedByManaged: false,
      },
      {
        name: 'user-only',
        scope: 'user',
        config: { command: 'user-cmd', args: ['a'] },
        enabled: true,
        shadowedByManaged: false,
      },
    ])
  })

  it('reads ~/.claude/settings.json and ~/.claude/mcp.json as user fallbacks', () => {
    seedClaudeJson({ mcpServers: { shared: { command: 'from-claude-json' } } })
    store.files.set(
      join(HOME, '.claude', 'settings.json'),
      JSON.stringify({
        mcpServers: {
          shared: { command: 'from-settings' },
          remote: { type: 'http', url: 'https://example.com/mcp' },
        },
      }),
    )
    store.files.set(
      join(HOME, '.claude', 'mcp.json'),
      JSON.stringify({ flat: { command: 'flat-mcp' } }),
    )

    const servers = readClaudeMcpState(REPO, { homeDir: HOME }).servers
    const byName = Object.fromEntries(servers.map(item => [item.name, item]))
    expect(byName.shared.config.command).toBe('from-claude-json')
    expect(byName.remote.config.url).toBe('https://example.com/mcp')
    expect(byName.flat.config.command).toBe('flat-mcp')
    expect(servers.every(item => item.scope === 'user')).toBe(true)
  })

  it('marks entries shadowed by an enabled managed server', () => {
    seedClaudeJson({ mcpServers: { both: { command: 'claude-cmd' } } })
    const state = readClaudeMcpState(REPO, {
      homeDir: HOME,
      managed: { both: { command: 'managed-cmd', enabled: true } },
    })
    expect(state.servers[0].shadowedByManaged).toBe(true)

    const disabledManaged = readClaudeMcpState(REPO, {
      homeDir: HOME,
      managed: { both: { command: 'managed-cmd', enabled: false } },
    })
    expect(disabledManaged.servers[0].shadowedByManaged).toBe(false)
  })

  it('ignores corrupt files instead of throwing', () => {
    store.files.set(CLAUDE_JSON, '{broken')
    expect(readClaudeMcpState(REPO, { homeDir: HOME }).servers).toEqual([])
  })
})

describe('setClaudeMcpEnabled', () => {
  it('adds the name to disabledMcpServers and preserves every other field', () => {
    seedClaudeJson({
      numStartups: 7,
      projects: {
        [REPO]: {
          allowedTools: ['Bash'],
          mcpServers: { srv: { command: 'x' } },
        },
      },
    })

    expect(setClaudeMcpEnabled('srv', false, REPO, { homeDir: HOME })).toEqual({ ok: true })

    const json = readClaudeJson()
    expect(json.numStartups).toBe(7)
    expect(json.projects[REPO].allowedTools).toEqual(['Bash'])
    expect(json.projects[REPO].mcpServers).toEqual({ srv: { command: 'x' } })
    expect(json.projects[REPO].disabledMcpServers).toEqual(['srv'])
  })

  it('removes the name when enabling and is idempotent without writing', () => {
    seedClaudeJson({
      projects: { [REPO]: { disabledMcpServers: ['srv', 'other'] } },
    })

    expect(setClaudeMcpEnabled('srv', true, REPO, { homeDir: HOME })).toEqual({ ok: true })
    expect(readClaudeJson().projects[REPO].disabledMcpServers).toEqual(['other'])

    const writesBefore = store.writes
    expect(setClaudeMcpEnabled('srv', true, REPO, { homeDir: HOME })).toEqual({ ok: true })
    expect(store.writes).toBe(writesBefore)
  })

  it('creates the project entry when ~/.claude.json has none yet', () => {
    seedClaudeJson({ numStartups: 1 })
    expect(setClaudeMcpEnabled('srv', false, REPO, { homeDir: HOME })).toEqual({ ok: true })
    expect(readClaudeJson().projects[REPO].disabledMcpServers).toEqual(['srv'])
  })

  it('refuses to write a missing or corrupt file', () => {
    expect(setClaudeMcpEnabled('srv', false, REPO, { homeDir: HOME })).toEqual({
      ok: false,
      reason: 'unreadable',
    })

    store.files.set(CLAUDE_JSON, '{broken')
    expect(setClaudeMcpEnabled('srv', false, REPO, { homeDir: HOME })).toEqual({
      ok: false,
      reason: 'unreadable',
    })
  })

  it('rejects an empty project root instead of writing a bogus project entry', () => {
    seedClaudeJson({ projects: {} })
    expect(setClaudeMcpEnabled('srv', false, '', { homeDir: HOME })).toEqual({
      ok: false,
      reason: 'no-project',
    })
  })

  it('reports write failures without throwing', () => {
    seedClaudeJson({ projects: {} })
    store.writeShouldThrow = true
    expect(setClaudeMcpEnabled('srv', false, REPO, { homeDir: HOME })).toEqual({
      ok: false,
      reason: 'write-failed',
    })
  })
})
