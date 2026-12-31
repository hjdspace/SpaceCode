// @vitest-environment node
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'
import { SessionHistoryManager } from '../sessionHistoryManager'

/**
 * 会话列表的进程内缓存：每个会话的摘要只依赖转录内容，转录（mtime + size）未变时
 * 再次列出不应重读侧车与 metadata。列出一次要对每个会话做 5 次同步文件系统调用，
 * 263 个会话实测约 300ms。
 */
const osState = vi.hoisted(() => ({ home: '' }))
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>()
  const patched = { ...actual, homedir: () => osState.home }
  return { ...patched, default: patched }
})

// 记录模块内 fs.readFileSync / fs.statSync 访问过的路径（ESM 下无法直接 spy 命名空间导出）
const readPaths = vi.hoisted(() => [] as string[])
const statPaths = vi.hoisted(() => [] as string[])
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>()
  const readFileSync = actual.readFileSync as unknown as (...args: unknown[]) => unknown
  const statSync = actual.statSync as unknown as (...args: unknown[]) => unknown
  const asyncStat = actual.promises.stat.bind(actual.promises) as (...args: unknown[]) => Promise<unknown>
  const asyncReadFile = actual.promises.readFile.bind(actual.promises) as (...args: unknown[]) => Promise<unknown>
  return {
    ...actual,
    readFileSync: (...args: unknown[]) => {
      readPaths.push(String(args[0]))
      return readFileSync(...args)
    },
    statSync: (...args: unknown[]) => {
      statPaths.push(String(args[0]))
      return statSync(...args)
    },
    promises: {
      ...actual.promises,
      stat: async (...args: unknown[]) => {
        statPaths.push(String(args[0]))
        return asyncStat(...args)
      },
      readFile: async (...args: unknown[]) => {
        readPaths.push(String(args[0]))
        return asyncReadFile(...args)
      },
    },
  }
})

vi.mock('../../infra/logger', () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}))

let tmpRoot = ''
let savedXdg: string | undefined
let savedClaudeConfigDir: string | undefined

function projectDir(cwd: string): string {
  const slug = fs.realpathSync(cwd).normalize('NFC').replace(/[^a-zA-Z0-9]/g, '-')
  return path.join(osState.home, '.claude', 'projects', slug)
}

function writeSession(cwd: string, sessionId: string, firstMessage: string): void {
  const dir = projectDir(cwd)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, `${sessionId}.jsonl`),
    JSON.stringify({ type: 'user', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: firstMessage } }) + '\n',
    'utf8',
  )
}

function setup() {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'session-hist-cache-'))
  osState.home = path.join(tmpRoot, 'home')
  fs.mkdirSync(path.join(osState.home, '.claude'), { recursive: true })
  savedXdg = process.env.XDG_CONFIG_HOME
  savedClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR
  delete process.env.XDG_CONFIG_HOME
  delete process.env.CLAUDE_CONFIG_DIR
}

function teardown() {
  vi.restoreAllMocks()
  if (savedXdg !== undefined) process.env.XDG_CONFIG_HOME = savedXdg
  else delete process.env.XDG_CONFIG_HOME
  if (savedClaudeConfigDir !== undefined) process.env.CLAUDE_CONFIG_DIR = savedClaudeConfigDir
  else delete process.env.CLAUDE_CONFIG_DIR
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}

describe('SessionHistoryManager 会话摘要缓存', () => {
  beforeEach(() => {
    readPaths.length = 0
    statPaths.length = 0
    setup()
  })
  afterEach(teardown)

  it('转录未变化时再次列出会话不重读侧车与 metadata', async () => {
    const cwd = fs.mkdtempSync(path.join(tmpRoot, 'repo'))
    writeSession(cwd, 's1', '第一问')
    await SessionHistoryManager.listProjectSessions(cwd)

    const result = await SessionHistoryManager.listProjectSessions(cwd)

    expect(result[0].firstUserMessage).toBe('第一问')
    expect(readPaths.some(p => p.endsWith('.lite.json') || p.endsWith('.metadata.json'))).toBe(false)
  })

  it('项目目录里没有 metadata 文件时，不为每个会话查询 metadata 是否存在', async () => {
    const cwd = fs.mkdtempSync(path.join(tmpRoot, 'repo'))
    writeSession(cwd, 's1', '第一问')
    writeSession(cwd, 's2', '第二问')

    await SessionHistoryManager.listProjectSessions(cwd)

    expect(statPaths.filter(p => p.endsWith('.metadata.json'))).toEqual([])
  })

  it('转录变化后重新生成摘要', async () => {
    const cwd = fs.mkdtempSync(path.join(tmpRoot, 'repo'))
    writeSession(cwd, 's1', '旧问题')
    expect((await SessionHistoryManager.listProjectSessions(cwd))[0].firstUserMessage).toBe('旧问题')

    writeSession(cwd, 's1', '新问题更长的一句话')
    expect((await SessionHistoryManager.listProjectSessions(cwd))[0].firstUserMessage).toBe('新问题更长的一句话')
  })
})
