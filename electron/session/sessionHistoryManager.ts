import * as path from 'path'
import * as fs from 'fs'
import * as os from 'os'
import { info, warn, error, debug } from '../infra/logger'
import { findPiSessionRecord } from '../engine/engines/piSessionRegistry'
import { getPiFullSession, listPiSessions } from './piSessionHistory'
import { parseEngineUserPrompt } from '@/shared/promptEnvelope'
import type { SuperAgentSessionKind } from '@/shared/channels/superAgent'

export type HistoryEngineType = 'claude-code' | 'pi'

/**
 * getFullSession 的返回：transcript 行由各引擎写入磁盘，宿主原样透传给渲染层，
 * 行形状按引擎协议各自定义，这里统一按 unknown 数组承载。
 */
export interface FullSession {
  messages: unknown[]
  metadata?: SessionMetadata | null
  projectPath: string
  sessionId: string
  engineType?: HistoryEngineType
  engineSessionId?: string
}

export interface SessionLite {
  projectPath: string
  sessionId: string
  metadata?: SessionMetadata
  firstUserMessage?: string
  lastMessageTimestamp?: number
  engineType?: HistoryEngineType
  /** 引擎自己的会话 id（pi 的 JSONL 头），仅用于展示/诊断。 */
  engineSessionId?: string
  /**
   * Super Agent 拥有的会话种类（Router / Worker）。普通聊天不带这个字段。
   * 由 IPC 适配层按磁盘上的 Super Agent 状态贴上，渲染层据此决定侧边栏是否显示。
   */
  sessionType?: SuperAgentSessionKind
}

export interface SessionMetadata {
  customTitle?: string
  lastPrompt?: string
  gitBranch?: string
  timestamps?: {
    createdAt?: string
    lastMessageAt?: string
  }
}

function getClaudeConfigHomeDir(): string {
  // 与引擎 envUtils.ts 对齐：优先读 CLAUDE_CONFIG_DIR，否则回退到 XDG_CONFIG_HOME 或 ~/.claude
  if (process.env.CLAUDE_CONFIG_DIR) {
    return process.env.CLAUDE_CONFIG_DIR
  }
  const xdgConfigHome = process.env.XDG_CONFIG_HOME
  if (xdgConfigHome) {
    return path.join(xdgConfigHome, 'claude')
  }
  return path.join(os.homedir(), '.claude')
}

function getClaudeProjectsDir(): string {
  return path.join(getClaudeConfigHomeDir(), 'projects')
}

function sanitizePath(p: string): string {
  return p.replace(/[^a-zA-Z0-9]/g, '-')
}

function resolveRealPath(p: string): string {
  try {
    return fs.realpathSync(p).normalize('NFC')
  } catch {
    return p.normalize('NFC')
  }
}

function getProjectDir(projectPath: string): string {
  const resolvedPath = resolveRealPath(projectPath)
  return path.join(getClaudeProjectsDir(), sanitizePath(resolvedPath))
}

function decodeSanitizedPath(sanitized: string): string {
  if (/^[A-Z]--/.test(sanitized)) {
    // 盘符与根分隔符一起吃掉两个 '-'（`D:\` → `D--`），第三个字符才是路径首段；
    // 从 slice(2) 起替换会多留一个分隔符，还原出 `D:\\doc\\AI\\…`。
    const driveLetter = sanitized[0]
    const rest = sanitized.slice(3).replace(/-/g, path.sep)
    return `${driveLetter}:${path.sep}${rest}`
  }

  if (sanitized.startsWith('-')) {
    return sanitized.replace(/-/g, path.sep)
  }

  return sanitized
}

/**
 * 归一化绝对路径：统一分隔符、折叠重复分隔符、去尾部冗余。
 * 历史 JSONL 的 cwd 字段可能存在 `D:\\AI\SpaceCode` 这类坏格式，
 * 原样返回给渲染层会导致侧边栏按路径分组时出现重复项目，
 * 且"打开文件夹"（shell.openPath）失败。
 * Windows 盘符路径统一为反斜杠（UNC 前导 `\\` 与盘符根 `D:\` 保留）；
 * POSIX 绝对路径保持正斜杠。
 * 与渲染层 src/utils/normalizePath.ts 保持逻辑一致（electron 侧无法导入 src）。
 */
function normalizeAbsolutePath(input: string): string {
  if (!input) return input
  const trimmed = input.trim()
  if (!trimmed) return trimmed

  const isDrivePath = /^[A-Za-z]:[/\\]/.test(trimmed)
  if (!isDrivePath && trimmed.startsWith('/')) {
    return trimmed.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/'
  }

  let p = trimmed.replace(/\//g, '\\')
  const isUNC = p.startsWith('\\\\')
  const prefix = isUNC ? '\\\\' : ''
  const body = isUNC ? p.slice(2) : p
  p = prefix + body.replace(/\\{2,}/g, '\\')
  if (p.length > 3 && p.endsWith('\\')) {
    p = p.slice(0, -1)
  }
  return p
}

/**
 * 读一个**已定位到**的 transcript 文件。
 *
 * 项目路径优先取记录里的 cwd：目录名是 sanitizePath 的有损编码（'-'、'.' 与分隔符
 * 都映射成同一个 '-'），只有文件内部还留着原始路径。调用方拿到目录名时不要先反解
 * 再重新编码 —— 那样会凭空造出一个不存在的目录名。
 *
 * 性能：lite 侧车（<sessionId>.lite.json）缓存 firstUserMessage / lastMessageTimestamp /
 * cwd 的全文扫描结果，以 mtime+size 失效。转录未变时启动恢复只需 readdir + stat +
 * 读几 KB 的侧车，不再对每个 JSONL 全文读取 + 全行 JSON.parse。
 */
interface SessionLiteSidecar {
  mtimeMs: number
  size: number
  firstUserMessage?: string
  lastMessageTimestamp?: number
  realProjectPath?: string
}

const liteSidecarCache = new Map<string, SessionLiteSidecar>()

async function readSessionLiteSidecar(sessionPath: string, stat: fs.Stats): Promise<SessionLiteSidecar | null> {
  const sidecarPath = `${sessionPath}.lite.json`
  try {
    const sidecarStat = await fs.promises.stat(sidecarPath)
    // 侧车比转录新才可信（转录写完之后生成的）；否则视为过期。
    if (sidecarStat.mtimeMs < stat.mtimeMs) return null
    const cached = JSON.parse(await fs.promises.readFile(sidecarPath, 'utf8')) as SessionLiteSidecar
    if (cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached
    return null
  } catch {
    return null
  }
}

function writeSessionLiteSidecar(sessionPath: string, stat: fs.Stats, data: Omit<SessionLiteSidecar, 'mtimeMs' | 'size'>): void {
  try {
    fs.writeFileSync(`${sessionPath}.lite.json`, JSON.stringify({
      ...data,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    }), 'utf8')
  } catch {
    // 侧车写失败不影响正确性 —— 下次读取回退全文扫描。
  }
}

/** 从 JSONL 全文提取 lite 字段（侧车缺失/失效时的回退路径，也是侧车的数据来源）。 */
function scanSessionLiteFromContent(
  lines: string[],
): Pick<SessionLiteSidecar, 'firstUserMessage' | 'lastMessageTimestamp' | 'realProjectPath'> {
  let firstUserMessage: string | undefined
  let lastMessageTimestamp: number | undefined
  let realProjectPath: string | undefined

  for (const line of lines) {
    try {
      const msg = JSON.parse(line)

      if (!realProjectPath && msg.cwd && typeof msg.cwd === 'string') {
        realProjectPath = normalizeAbsolutePath(msg.cwd)
      }

      if (msg.type === 'user' && !firstUserMessage) {
        const content = msg.message?.content
        const rawText = typeof content === 'string'
          ? content
          : Array.isArray(content)
            ? (content.find((c: { type?: string; text?: string }) => c.type === 'text')?.text || '')
            : ''

        const previewText = rawText
          ? parseEngineUserPrompt(rawText).text
          : ''
        if (previewText) firstUserMessage = previewText
      }

      if (msg.timestamp) {
        const ts = new Date(msg.timestamp).getTime()
        if (!isNaN(ts)) {
          if (!lastMessageTimestamp || ts > lastMessageTimestamp) {
            lastMessageTimestamp = ts
          }
        }
      }
    } catch {
      // 坏行跳过 —— 与原实现一致。
    }
  }

  return { firstUserMessage, lastMessageTimestamp, realProjectPath }
}

/**
 * 会话摘要的进程内缓存：转录与 metadata 的 mtime + size 都未变时，再次列出会话
 * 不再读侧车与 metadata。列出一次的成本主要是每个会话的文件系统调用，所以
 * 同一目录下的会话并行读取，且只在目录里确有 metadata 文件时才去查它。
 */
interface CachedSessionLite {
  mtimeMs: number
  size: number
  metadataMtimeMs?: number
  metadataSize?: number
  realProjectPath?: string
  lite: SessionLite
}
const sessionLiteCache = new Map<string, CachedSessionLite>()

async function statIfExists(filePath: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.stat(filePath)
  } catch {
    return undefined
  }
}

async function readSessionLiteFromFile(
  sessionPath: string,
  projectPathHint: string,
  dirEntries: ReadonlySet<string>
): Promise<SessionLite | undefined> {
  const stat = await statIfExists(sessionPath)
  if (!stat) {
    debug('SessionHistory', `Session file not found: ${sessionPath}`)
    sessionLiteCache.delete(sessionPath)
    return undefined
  }
  const sessionId = path.basename(sessionPath, '.jsonl')
  const metadataName = `${sessionId}.metadata.json`
  const metadataStat = dirEntries.has(metadataName)
    ? await statIfExists(path.join(path.dirname(sessionPath), metadataName))
    : undefined

  const cached = sessionLiteCache.get(sessionPath)
  if (
    cached
    && cached.mtimeMs === stat.mtimeMs
    && cached.size === stat.size
    && cached.metadataMtimeMs === metadataStat?.mtimeMs
    && cached.metadataSize === metadataStat?.size
  ) {
    return { ...cached.lite, projectPath: cached.realProjectPath || projectPathHint }
  }

  const lite = await readSessionLiteUncached(sessionPath, projectPathHint, stat, metadataStat)
  if (lite) {
    sessionLiteCache.set(sessionPath, {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      metadataMtimeMs: metadataStat?.mtimeMs,
      metadataSize: metadataStat?.size,
      realProjectPath: lite.projectPath === projectPathHint ? undefined : lite.projectPath,
      lite,
    })
  }
  return lite
}

async function readSessionLiteUncached(
  sessionPath: string,
  projectPathHint: string,
  stat: fs.Stats,
  metadataStat: fs.Stats | undefined
): Promise<SessionLite | undefined> {
  const sessionId = path.basename(sessionPath, '.jsonl')

  let firstUserMessage: string | undefined
  let lastMessageTimestamp: number | undefined
  let metadata: SessionMetadata | undefined
  let realProjectPath: string | undefined

  if (metadataStat) {
    try {
      const raw = fs.readFileSync(
        path.join(path.dirname(sessionPath), `${sessionId}.metadata.json`),
        'utf8'
      )
      metadata = JSON.parse(raw)
      debug('SessionHistory', `Loaded metadata for session ${sessionId}`)
    } catch (e) {
      warn('SessionHistory', `Failed to parse metadata for ${sessionId}`, { error: String(e) })
    }
  }

  // 侧车命中：转录自上次扫描后未变，零全文读取。
  const sidecar = (await readSessionLiteSidecar(sessionPath, stat)) ?? liteSidecarCache.get(sessionPath)
  if (sidecar && sidecar.mtimeMs === stat.mtimeMs && sidecar.size === stat.size) {
    return {
      projectPath: sidecar.realProjectPath || projectPathHint,
      sessionId,
      metadata,
      firstUserMessage: sidecar.firstUserMessage,
      lastMessageTimestamp: metadata?.timestamps?.lastMessageAt
        ? new Date(metadata.timestamps.lastMessageAt).getTime()
        : sidecar.lastMessageTimestamp,
      engineType: 'claude-code',
    }
  }

  // 回退：全文扫描（原路径），扫完写侧车供下次命中。
  try {
    const fileContent = fs.readFileSync(sessionPath, 'utf8')
    const lines = fileContent.split('\n').filter(line => line.trim())

    const scanned = scanSessionLiteFromContent(lines)
    firstUserMessage = scanned.firstUserMessage
    lastMessageTimestamp = scanned.lastMessageTimestamp
    realProjectPath = scanned.realProjectPath

    const sidecarData: SessionLiteSidecar = {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ...scanned,
    }
    liteSidecarCache.set(sessionPath, sidecarData)
    writeSessionLiteSidecar(sessionPath, stat, scanned)

    if (lines.length === 0) {
      warn('SessionHistory', `Empty session file: ${sessionPath}`)
    }
  } catch (e) {
    error('SessionHistory', `Failed to read session file ${sessionPath}`, { error: String(e) })
    return undefined
  }

  // metadata 的时间戳与全文扫描同口径：metadata 优先（引擎权威），缺失才用扫描值。
  if (metadata?.timestamps?.lastMessageAt) {
    lastMessageTimestamp = new Date(metadata.timestamps.lastMessageAt).getTime()
  }

  return {
    projectPath: realProjectPath || projectPathHint,
    sessionId,
    metadata,
    firstUserMessage,
    lastMessageTimestamp,
    engineType: 'claude-code',
  }
}

/** 列出一个**已定位到**的项目目录里的全部会话。 */
async function listSessionsInProjectDir(
  projectDir: string,
  projectPathHint: string
): Promise<SessionLite[]> {
  let sessions: SessionLite[] = []

  try {
    const entries = fs.readdirSync(projectDir)
    info('SessionHistory', `Found ${entries.length} entries in ${projectDir}`)
    const dirEntries = new Set(entries)

    const sessionFiles = entries.filter(entry => {
      if (!entry.endsWith('.jsonl')) return false
      const sessionId = entry.slice(0, -'.jsonl'.length)
      return !sessionId.startsWith('.') && !sessionId.endsWith('.tmp')
    })
    // 并行读取：每个会话都要查文件状态，逐个同步等待是列表耗时的大头
    sessions = (
      await Promise.all(
        sessionFiles.map(entry => readSessionLiteFromFile(path.join(projectDir, entry), projectPathHint, dirEntries))
      )
    ).filter((session): session is SessionLite => !!session)
  } catch (e) {
    error('SessionHistory', `Failed to load sessions from directory ${projectDir}`, { error: String(e) })
  }

  sessions.sort((a, b) => (b.lastMessageTimestamp || 0) - (a.lastMessageTimestamp || 0))

  info('SessionHistory', `Loaded ${sessions.length} sessions for project ${projectPathHint}`)
  return sessions
}

async function loadSameProjectSessions(cwd: string): Promise<SessionLite[]> {
  const projectDir = getProjectDir(cwd)

  if (!fs.existsSync(projectDir)) {
    info('SessionHistory', `Project directory not found: ${projectDir}`)
    return []
  }

  return listSessionsInProjectDir(projectDir, cwd)
}

async function loadAllProjectsSessions(): Promise<SessionLite[]> {
  const projectsDir = getClaudeProjectsDir()
  
  if (!fs.existsSync(projectsDir)) {
    warn('SessionHistory', `Projects directory not found: ${projectsDir}`)
    return []
  }
  
  const allSessions: SessionLite[] = []
  
  try {
    const entries = fs.readdirSync(projectsDir)
    info('SessionHistory', `Found ${entries.length} project directories`)
    
    for (const entry of entries) {
      const entryPath = path.join(projectsDir, entry)

      try {
        if (!fs.statSync(entryPath).isDirectory()) continue
      } catch {
        continue
      }

      // 直接读这个目录，不要先把目录名反解成路径、再拿路径重算目录名：
      // 反解要求 realpathSync 能解析（路径必须真实存在），而 '-' 既是编码符也是路径里的
      // 真实字符，realpath 一旦解析失败（重名目录、符号链接、指向别处），重算出的目录名
      // 就和 entry 不是同一个目录，整个项目的历史会在启动恢复里凭空消失。
      // 反解结果只作为 projectPath 兜底：文件里带 cwd 时以 cwd 为准。
      const projectSessions = await listSessionsInProjectDir(entryPath, decodeSanitizedPath(entry))
      allSessions.push(...projectSessions)
    }
  } catch (e) {
    error('SessionHistory', `Failed to load all projects`, { error: String(e) })
  }
  
  const uniqueSessions = new Map<string, SessionLite>()
  for (const session of allSessions) {
    if (!uniqueSessions.has(session.sessionId)) {
      uniqueSessions.set(session.sessionId, session)
    }
  }
  
  const result = Array.from(uniqueSessions.values())
  result.sort((a, b) => (b.lastMessageTimestamp || 0) - (a.lastMessageTimestamp || 0))
  
  info('SessionHistory', `Total unique sessions: ${result.length}`)
  return result
}

/**
 * getFullSession 的全文缓存：同一会话反复切换/对账时避免重复读取+parse。
 * 以 mtime+size 失效 —— 引擎追加写转录必然改变两者之一。
 * 缓存的消息数组按只读约定共享（调用方 hydrate 后会重建自己的 Message[]，
 * 不改这份原始行数组）。
 */
const fullSessionCache = new Map<string, { mtimeMs: number; size: number; messages: unknown[] }>()

function readTranscriptLines(sessionPath: string): { lines: unknown[]; stat: fs.Stats } {
  const stat = fs.statSync(sessionPath)
  const cached = fullSessionCache.get(sessionPath)
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return { lines: cached.messages, stat }
  }

  const messages: unknown[] = []
  const fileContent = fs.readFileSync(sessionPath, 'utf8')
  const rawLines = fileContent.split('\n').filter(line => line.trim())

  for (const line of rawLines) {
    try {
      messages.push(JSON.parse(line))
    } catch (e) {
      warn('SessionHistory', `Failed to parse line in ${path.basename(sessionPath, '.jsonl')}`, { error: String(e) })
    }
  }

  // 缓存上限：防止长运行实例把全部历史转录都驻留在主进程内存。
  // 超限时按插入序淘汰（旧会话先走 —— 全文缓存的主要收益就是「刚访问过」的会话）。
  if (fullSessionCache.size >= FULL_SESSION_CACHE_LIMIT) {
    const oldest = fullSessionCache.keys().next().value
    if (oldest) fullSessionCache.delete(oldest)
  }
  fullSessionCache.set(sessionPath, { mtimeMs: stat.mtimeMs, size: stat.size, messages })
  return { lines: messages, stat }
}

const FULL_SESSION_CACHE_LIMIT = 8

async function loadFullSession(
  projectPath: string,
  sessionId: string
): Promise<FullSession | null> {
  const sessionPath = path.join(getProjectDir(projectPath), `${sessionId}.jsonl`)

  if (!fs.existsSync(sessionPath)) {
    debug('SessionHistory', `Session file not found: ${sessionPath}`)
    return null
  }

  let messages: unknown[]
  try {
    messages = readTranscriptLines(sessionPath).lines
  } catch (e) {
    error('SessionHistory', `Failed to read session file ${sessionPath}`, { error: String(e) })
    return null
  }

  let metadata: SessionMetadata | undefined
  const metadataPath = path.join(getProjectDir(projectPath), `${sessionId}.metadata.json`)

  if (fs.existsSync(metadataPath)) {
    try {
      metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'))
    } catch (e) {
      warn('SessionHistory', `Failed to parse metadata for ${sessionId}`, { error: String(e) })
    }
  }

  return {
    messages,
    metadata,
    projectPath,
    sessionId,
    engineType: 'claude-code',
  }
}

/**
 * 同一 SpaceCode 会话切换过引擎时，Claude 与 pi 两边的 JSONL 都可能存在。
 * 以最后一条消息时间为准选较新的一份；相等时保留先出现的那份（Claude）。
 */
function mergeEngineSessions(lists: SessionLite[][]): SessionLite[] {
  const byId = new Map<string, SessionLite>()
  for (const list of lists) {
    for (const session of list) {
      const existing = byId.get(session.sessionId)
      if (!existing || (session.lastMessageTimestamp ?? 0) > (existing.lastMessageTimestamp ?? 0)) {
        byId.set(session.sessionId, session)
      }
    }
  }
  return [...byId.values()].sort(
    (a, b) => (b.lastMessageTimestamp ?? 0) - (a.lastMessageTimestamp ?? 0),
  )
}

/**
 * 只读会话转录文件的 mtime；工厂观察用它挑「当前该看哪个阶段会话」。
 * 不解析内容 —— 轮询时每 2s 对十来个候选做一次 stat 是可接受的。
 */
export function sessionTranscriptMtime(
  projectPath: string,
  sessionId: string,
  engineType?: HistoryEngineType,
): number | null {
  if (engineType === 'pi' || (!engineType && findPiSessionRecord(sessionId))) {
    const record = findPiSessionRecord(sessionId)
    if (!record || !fs.existsSync(record.sessionFile)) return null
    try {
      return fs.statSync(record.sessionFile).mtimeMs
    } catch {
      return null
    }
  }
  try {
    return fs.statSync(path.join(getProjectDir(projectPath), `${sessionId}.jsonl`)).mtimeMs
  } catch {
    return null
  }
}

export const SessionHistoryManager = {
  async listProjectSessions(cwd: string): Promise<SessionLite[]> {
    const claudeSessions = await loadSameProjectSessions(cwd)
    return mergeEngineSessions([claudeSessions, listPiSessions(cwd)])
  },

  async listAllSessions(): Promise<SessionLite[]> {
    const claudeSessions = await loadAllProjectsSessions()
    return mergeEngineSessions([claudeSessions, listPiSessions()])
  },

  async getFullSession(
    projectPath: string,
    sessionId: string,
    engineType?: HistoryEngineType,
  ): Promise<FullSession | null> {
    if (engineType === 'pi') return getPiFullSession(sessionId, projectPath)
    if (!engineType && findPiSessionRecord(sessionId)) {
      // 老会话没有 engineType：注册表里有这个 id 就说明它跑过 pi。
      return getPiFullSession(sessionId, projectPath)
    }
    return loadFullSession(projectPath, sessionId)
  },

  getSessionTitle(session: SessionLite): string {
    if (session.metadata?.customTitle) {
      return session.metadata.customTitle
    }
    if (session.firstUserMessage) {
      const preview = session.firstUserMessage.slice(0, 60)
      return preview.length < session.firstUserMessage.length ? preview + '...' : preview
    }
    return `Session ${session.sessionId.slice(0, 8)}`
  },

  formatTimestamp(timestamp?: number): string {
    if (!timestamp) return ''

    const date = new Date(timestamp)
    const now = new Date()
    const diff = now.getTime() - date.getTime()

    if (diff < 24 * 60 * 60 * 1000) {
      return date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    }
    if (diff < 7 * 24 * 60 * 60 * 1000) {
      return date.toLocaleDateString(undefined, { weekday: 'short' })
    }
    return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  },

  /**
   * 构造子代理 sidechain transcript JSONL 的绝对路径。
   * 与引擎 getAgentTranscriptPath 逻辑一致：
   *   {configHome}/projects/{sanitizePath(realpath(cwd))}/{sessionId}/subagents/agent-{agentId}.jsonl
   * 前端用此路径直接轮询 transcript，绕过 .output 符号链接（Windows 上符号链接创建失败导致空文件）。
   */
  getAgentTranscriptPath(projectPath: string, sessionId: string, agentId: string): string {
    return path.join(getProjectDir(projectPath), sessionId, 'subagents', `agent-${agentId}.jsonl`)
  },

  /**
   * 按父 Agent 工具调用的 tool_use ID 反查 sidechain transcript 路径。
   *
   * 前台（同步）子代理的 tool_result 只有最终正文，不带 agentId/output_file，
   * 前端拿不到任何指向 sidechain 文件的线索。引擎在 spawn 时会写
   * `subagents/agent-{agentId}.meta.json`，其中含 toolUseId —— 这是两者唯一的连接。
   */
  findAgentTranscriptByToolUse(projectPath: string, sessionId: string, toolUseId: string): string | null {
    if (!projectPath || !sessionId || !toolUseId) return null
    const dir = path.join(getProjectDir(projectPath), sessionId, 'subagents')
    let entries: string[]
    try {
      entries = fs.readdirSync(dir)
    } catch {
      return null
    }
    for (const entry of entries) {
      if (!entry.endsWith('.meta.json')) continue
      let toolUseIdOfMeta: unknown
      try {
        toolUseIdOfMeta = JSON.parse(fs.readFileSync(path.join(dir, entry), 'utf8'))?.toolUseId
      } catch {
        continue
      }
      if (toolUseIdOfMeta !== toolUseId) continue
      const transcript = path.join(dir, entry.slice(0, -'.meta.json'.length) + '.jsonl')
      return fs.existsSync(transcript) ? transcript : null
    }
    return null
  },
}
