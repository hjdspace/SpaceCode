/**
 * 共享的 MCP 配置存储访问层。
 *
 * 历史：MCP 服务器配置原本只在 claudeCodeIPC.ts 中维护，仅供 UI 通过 IPC
 * 增删改查。但 buildArgs() 也需要在 spawn claude-code CLI 之前读取这份
 * 配置并通过 `--mcp-config <file>` 注入进去，否则用户在 UI 上启用的
 * MCP 服务器在对话里完全不可用。
 *
 * 把 MCP_CONFIG_PATH / loadMcpConfig 提到这个共享模块里，让两个调用方
 * （IPC handler + sessionProcess buildArgs）共用同一份解析逻辑。
 */
import { app } from 'electron'
import { existsSync, readFileSync, writeFileSync, statSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { warn, error as logError } from '../infra/logger'
import { builtinNameFromServerKey, resolveBuiltinMcp, usesPackageManagerLauncher } from './mcpConfigResolver'

/** MCP 服务器在持久化文件中可能携带的额外元字段（仅供 SpaceCode 内部使用） */
export interface PersistedMcpServer {
  command?: string
  args?: string[]
  env?: Record<string, string>
  enabled?: boolean
  type?: 'stdio' | 'sse' | 'http'
  url?: string
  headers?: Record<string, string>
  /** SpaceCode 内部来源标记：'settings.json' | 'builtin' | 'claude.json' */
  _source?: string
  /** 仅 store 侧需要的 id / name，文件里也可能持久化，写入 CLI 配置前必须剔除 */
  id?: string
  name?: string
  [key: string]: unknown
}

/** 写入 CLI `--mcp-config` 文件时使用的纯净格式（去掉所有元字段） */
export interface McpJsonConfig {
  mcpServers: Record<string, {
    type?: 'stdio' | 'sse' | 'http'
    command?: string
    args?: string[]
    env?: Record<string, string>
    url?: string
    headers?: Record<string, string>
  }>
}

/** 持久化文件路径：<userData>/mcp-servers.json */
export const MCP_CONFIG_PATH = join(app.getPath('userData'), 'mcp-servers.json')

/**
 * 从磁盘加载 MCP 配置。
 *
 * 兼容两种格式：
 * 1. 扁平：`{ "<name>": { command, args, ... } }`
 * 2. Claude Desktop 嵌套：`{ "mcpServers": { "<name>": {...} } }`
 *
 * 返回扁平后的 Record；任何错误都吃掉并返回 `{}`，避免阻塞会话启动。
 *
 * 按 (size, mtime) 复用解析结果：一次会话 spawn 里 buildArgs 要读它生成
 * `--mcp-config`，Pi 侧投影与设置页还要各读一次，每次都重新
 * readFileSync + JSON.parse。用文件指纹而不是"写入即失效"，是因为
 * 用户可能直接改这个文件 —— 手改必须像今天一样在下一次 spawn 生效。
 * 解析失败不缓存：那通常是半截写入，重试才有意义。
 *
 * 不变量：命中缓存时返回的是**同一个对象**，而调用方的写法是 load → 原地改 →
 * save（见 claudeCodeIPC 的 mcp:addServer / deleteServer / toggleEnabled）。这条
 * 链条之所以安全，靠的是 saveMcpConfig 同步作废缓存；任何"改了但不保存"的用法都
 * 会把未提交的改动留给下一个读取方。
 */
let readCache: { fingerprint: string; servers: Record<string, PersistedMcpServer> } | null = null

function configFileFingerprint(): string | null {
  try {
    const st = statSync(MCP_CONFIG_PATH)
    return `${st.size}:${Math.round(st.mtimeMs)}`
  } catch {
    return null
  }
}

export function loadMcpConfig(): Record<string, PersistedMcpServer> {
  const fingerprint = configFileFingerprint()
  if (fingerprint && readCache && readCache.fingerprint === fingerprint) return readCache.servers
  try {
    if (!existsSync(MCP_CONFIG_PATH)) return {}
    const raw = JSON.parse(readFileSync(MCP_CONFIG_PATH, 'utf-8'))
    const servers = (
      raw && typeof raw === 'object' &&
      raw.mcpServers && typeof raw.mcpServers === 'object' &&
      !raw.command && !raw.type
    )
      ? raw.mcpServers as Record<string, PersistedMcpServer>
      : raw as Record<string, PersistedMcpServer>
    if (fingerprint) readCache = { fingerprint, servers }
    return servers
  } catch (e) {
    warn('McpConfigStore', `Failed to load config: ${e}`)
    return {}
  }
}

/**
 * 读取用户级 Claude 配置里的 MCP 服务器（只读展示用）。
 *
 * 支持 `~/.claude.json` 的顶层 `mcpServers`、`~/.claude/settings.json` 的
 * `mcpServers` 以及 `~/.claude/mcp.json`（嵌套或扁平格式）。这些条目由 Claude Code
 * CLI 自己发现，SpaceCode 不通过 --mcp-config 重复注入，也不写入 mcp-servers.json。
 */
export function loadClaudeUserMcpServers(homeDir: string = homedir()): Record<string, PersistedMcpServer> {
  const result: Record<string, PersistedMcpServer> = {}
  const candidates = [
    join(homeDir, '.claude.json'),
    join(homeDir, '.claude', 'settings.json'),
    join(homeDir, '.claude', 'mcp.json'),
  ]

  for (const filePath of candidates) {
    try {
      if (!existsSync(filePath)) continue
      const raw = JSON.parse(readFileSync(filePath, 'utf-8'))
      if (!raw || typeof raw !== 'object') continue
      const nested = raw.mcpServers && typeof raw.mcpServers === 'object' && !Array.isArray(raw.mcpServers)
        ? raw.mcpServers
        : filePath.endsWith('mcp.json')
          ? raw
          : null
      if (!nested || typeof nested !== 'object') continue
      for (const [name, value] of Object.entries(nested as Record<string, unknown>)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue
        if (name === 'mcpServers' || result[name]) continue
        const entry = value as PersistedMcpServer
        // 顶层 Claude 配置不保存 enabled 字段，展示时默认启用
        result[name] = { ...entry, enabled: entry.enabled !== false, _source: 'claude.json' }
      }
    } catch (e) {
      warn('McpConfigStore', `Failed to load Claude user MCP config (${filePath}): ${e}`)
    }
  }

  return result
}

/** 写回 MCP 配置文件（覆盖式） */
export function saveMcpConfig(data: Record<string, PersistedMcpServer>): void {
  try {
    writeFileSync(MCP_CONFIG_PATH, JSON.stringify(data, null, 2), 'utf-8')
    // 写盘与 stat 的精度窗口内指纹可能不变，直接作废缓存而不是依赖它变化。
    readCache = null
  } catch (e) {
    logError('McpConfigStore', `Failed to save config: ${e}`)
    throw e
  }
}

/**
 * 从 PersistedMcpServer 形态转换成 CLI `--mcp-config` 文件期望的纯净 schema。
 *
 * 去掉的元字段：id / name / enabled / _source / 任何不在 schema 里的键。
 * 字段映射严格遵循 engine/src/services/mcp/types.ts 中的 schema：
 *   - stdio: { type?: 'stdio', command, args?, env? }
 *   - sse/http: { type, url, headers? }
 */
function toCliMcpServerConfig(server: PersistedMcpServer): McpJsonConfig['mcpServers'][string] | null {
  const type = (server.type || 'stdio') as 'stdio' | 'sse' | 'http'
  if (type === 'stdio') {
    if (!server.command) return null
    const config: McpJsonConfig['mcpServers'][string] = {
      type: 'stdio',
      command: server.command,
    }
    if (server.args && server.args.length > 0) config.args = server.args
    if (server.env && Object.keys(server.env).length > 0) config.env = server.env
    return config
  }
  // sse / http 走 URL
  if (!server.url) return null
  const config: McpJsonConfig['mcpServers'][string] = {
    type,
    url: server.url,
  }
  if (server.headers && Object.keys(server.headers).length > 0) config.headers = server.headers
  return config
}

/**
 * 历史 key → 当前 key 的别名映射（与 src/lib/builtinMcp.ts 的
 * DEPRECATED_BUILTIN_KEY_ALIASES 保持一致）。
 *
 * 主进程在 buildEnabledMcpConfig 里读 mcp-servers.json 时，磁盘上可能还
 * 残留旧 key（渲染层 syncBuiltinServers 的迁移尚未触发或尚未写回）。
 * 这里在生成 CLI 配置时把旧 key 重命名为新 key，避免旧 key（如
 * 'computer-use'，Claude Code 引擎保留名）直接传给 --mcp-config 导致
 * CLI 启动即 exit(1)。磁盘上的持久化清理仍由渲染层负责。
 */
const DEPRECATED_KEY_ALIASES: Record<string, string> = {
  'computer-use': 'sc-computer-use',
}

/** buildEnabledMcpConfig 的产出：CLI payload 之外附带本次注入的真实启动形态 */
export interface EnabledMcpConfig {
  /** 写入 `--mcp-config` 文件的内容（这一层以下必须是纯净 CLI schema） */
  mcpServers: McpJsonConfig['mcpServers']
  /**
   * 这次**实际注入**的条目里，是否有要靠 uvx/npx 在启动时做包解析的。
   *
   * 判据取自解析器覆盖之后的 command，所以内置预设已被本地安装直连时为 false，
   * 只有真走 launcher（含用户自建的手写 npx 条目）才是 true。供 sessionProcess
   * 决定 MCP_TIMEOUT 的握手预算。
   */
  usesPackageManagerLauncher: boolean
}

/**
 * 加载所有「启用」的 MCP 服务器，转换成 CLI `--mcp-config` 可用的格式。
 *
 * - 跳过 `enabled === false` 的服务器（包括内置但未开启的预设）。
 * - 跳过缺 command 或 url 的非法配置（避免 schema 校验失败导致 CLI 启动失败）。
 * - 跳过 `_source === 'claude.json'`：这些来自 ~/.claude.json，由 CLI 自己发现，
 *   不需要、也不应该通过 --mcp-config 重复注入。
 * - 旧 key 按 DEPRECATED_KEY_ALIASES 重命名为新 key，避免命中引擎保留名。
 *
 * @returns `null` 表示没有任何启用的服务器，调用方应跳过 `--mcp-config` 参数
 */
export function buildEnabledMcpConfig(): EnabledMcpConfig | null {
  const raw = loadMcpConfig()
  const mcpServers: McpJsonConfig['mcpServers'] = {}
  let usesLauncher = false

  for (const [name, server] of Object.entries(raw)) {
    if (!server || typeof server !== 'object') continue
    if (server.enabled === false) continue
    if (server._source === 'claude.json') continue
    const cliConfig = toCliMcpServerConfig(server)
    if (cliConfig) {
      // 旧 key → 新 key（避免 'computer-use' 等保留名直接传给 CLI）
      const resolvedName = DEPRECATED_KEY_ALIASES[name] ?? name
      mcpServers[resolvedName] = cliConfig

      // 内置 MCP 服务器路径解析委托给 mcpConfigResolver，
      // 与 mcp:probeServer handler 共享同一份解析逻辑。
      // - cdp-bridge / chrome-devtools：有本地安装则直连本地入口，否则钉版本
      //   回退 uvx/npx（去掉 @latest 的强制联网解析）；用户改写过 command 时
      //   （fallback-original）保留原配置。
      // - cua-driver / browser-use：缺失依赖时保留原始命令——CLI 启动时该
      //   服务器会失败，但不影响其他服务器。
      if (cliConfig.type === 'stdio') {
        const builtin = builtinNameFromServerKey(resolvedName)
        if (builtin) {
          const resolution = resolveBuiltinMcp(builtin, {
            command: cliConfig.command,
            args: cliConfig.args,
          })
          if (resolution.status === 'resolved') {
            cliConfig.command = resolution.config.command
            if (resolution.config.args) cliConfig.args = resolution.config.args
            if (resolution.config.env) {
              cliConfig.env = { ...cliConfig.env, ...resolution.config.env }
            }
          }
        }
      }

      // 握手预算按覆盖之后的最终形态判断：`missing` / `fallback-original`
      // 保留的原始 command 仍是 uvx/npx，照旧算 launcher。
      if (usesPackageManagerLauncher({
        type: cliConfig.type ?? 'stdio',
        command: cliConfig.command,
        args: cliConfig.args,
        url: cliConfig.url,
      })) {
        usesLauncher = true
      }
    }
  }

  if (Object.keys(mcpServers).length === 0) return null
  return { mcpServers, usesPackageManagerLauncher: usesLauncher }
}
