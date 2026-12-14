/**
 * 队友迁移服务的外部数据源（#172）——把对 electron app / 文件系统的依赖
 * 收成注入接口与生产装配，服务本体在纯 db + 注入下可测。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'

/** MCP 服务器定义（含 env/header 值；导出侧负责剥离）。 */
export interface McpServerWithSecrets {
  name: string
  type?: 'stdio' | 'sse' | 'http'
  command?: string
  args?: string[]
  env?: Record<string, string>
  headers?: Record<string, string>
  url?: string
}

/** 技能正文来源：名字 → SKILL.md 全文；读不到返回 null。 */
export type SkillContentSource = (name: string) => string | null

/**
 * 生产装配：按技能名读 SKILL.md 全文（项目目录优先，再全局目录）。
 * 与 skills:getSkills 的发现口径一致（`<name>/SKILL.md` 与平铺 `<name>.md`
 * 两种形态），但只做最小读取——导出只需要正文，不需要 front-matter 解析。
 */
export function createGlobalSkillContentSource(
  homeDir: string,
  projectDirs: readonly string[] = [],
): SkillContentSource {
  const roots: string[] = []
  for (const dir of projectDirs) {
    roots.push(join(dir, '.claude', 'commands'), join(dir, '.claude', 'skills'))
  }
  roots.push(join(homeDir, '.claude', 'commands'), join(homeDir, '.claude', 'skills'))
  return (name: string): string | null => {
    for (const root of roots) {
      const candidates = [join(root, name, 'SKILL.md'), join(root, `${name}.md`)]
      for (const candidate of candidates) {
        try {
          return readFileSync(candidate, 'utf-8')
        } catch {
          // 试下一个候选
        }
      }
    }
    return null
  }
}

/**
 * 生产装配：内联技能正文写回全局技能目录。
 * 已有同名技能返回 false（不覆盖用户自己的版本），新技能写
 * `~/.claude/skills/<name>/SKILL.md` 并返回 true。
 */
export function createGlobalSkillContentWriter(
  homeDir: string,
): (name: string, markdown: string) => boolean {
  return (name, markdown): boolean => {
    if (name.includes('/') || name.includes('\\') || name.includes('..')) return false
    const target = join(homeDir, '.claude', 'skills', name, 'SKILL.md')
    if (existsSync(target)) return false
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, markdown, 'utf-8')
    return true
  }
}

/**
 * 生产装配：MCP 服务器定义（含值）→ McpServerWithSecrets。
 * 直接读 `<userData>/mcp-servers.json`（与 loadMcpConfig 同源；导出是低频
 * 操作，这里不做缓存）。saveMcpConfig 走同一个文件的写路径。
 */
export function createMcpServersFileSource(userDataDir: string): {
  load: () => McpServerWithSecrets[]
  save: (server: McpServerWithSecrets & { enabled: boolean }) => void
} {
  const filePath = () => join(userDataDir, 'mcp-servers.json')
  const read = (): Record<string, Record<string, unknown>> => {
    try {
      return JSON.parse(readFileSync(filePath(), 'utf-8')) as Record<string, Record<string, unknown>>
    } catch {
      return {}
    }
  }
  const load = (): McpServerWithSecrets[] => {
    const out: McpServerWithSecrets[] = []
    for (const [name, value] of Object.entries(read())) {
      if (!value || typeof value !== 'object') continue
      const entry: McpServerWithSecrets = { name }
      if (value.type === 'stdio' || value.type === 'sse' || value.type === 'http') {
        entry.type = value.type
      }
      if (typeof value.command === 'string') entry.command = value.command
      if (Array.isArray(value.args)) {
        entry.args = value.args.filter((a): a is string => typeof a === 'string')
      }
      if (typeof value.url === 'string') entry.url = value.url
      if (value.env && typeof value.env === 'object') {
        entry.env = Object.fromEntries(
          Object.entries(value.env as Record<string, unknown>).filter(
            (pair): pair is [string, string] => typeof pair[1] === 'string',
          ),
        )
      }
      if (value.headers && typeof value.headers === 'object') {
        entry.headers = Object.fromEntries(
          Object.entries(value.headers as Record<string, unknown>).filter(
            (pair): pair is [string, string] => typeof pair[1] === 'string',
          ),
        )
      }
      out.push(entry)
    }
    return out
  }
  const save = (server: McpServerWithSecrets & { enabled: boolean }): void => {
    const current = read()
    current[server.name] = {
      ...(server.type ? { type: server.type } : {}),
      ...(server.command ? { command: server.command } : {}),
      ...(server.args ? { args: server.args } : {}),
      ...(server.url ? { url: server.url } : {}),
      ...(server.env ? { env: server.env } : {}),
      ...(server.headers ? { headers: server.headers } : {}),
      enabled: server.enabled,
      _source: 'transfer-import',
    }
    writeFileSync(filePath(), JSON.stringify(current, null, 2), 'utf-8')
  }
  return { load, save }
}
