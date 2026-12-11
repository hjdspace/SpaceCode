/**
 * 会话 → 工作目录登记表（#162 启动恢复用）。
 *
 * 引擎会话按 cwd 落转录（~/.claude/projects/<sanitized-cwd>/<sessionId>.jsonl），
 * 主进程只需要每次 startSession 时记下 cwd，恢复时就能定位转录 —— 不必把
 * workingDirectory 存进队列库（会话记录在渲染层 localStorage，主进程启动期
 * 拿不到，这是 issue 里「用引擎转录判断」的落地缝隙）。
 *
 * 注册表是运行期事实（内存即可）：恢复场景下转录定位走「本进程见过的 cwd」
 * +「从引擎转录侧车 / projects 目录反查」两条兜底；都 miss 时按 interrupted
 * 收敛（queueRecovery 的既有规则），绝不静默重放。
 */
import * as fs from 'fs'
import * as path from 'path'
import * as os from 'os'

/** SpaceCode 会话 id → cwd（本进程 startSession 见过的）。 */
const knownCwds = new Map<string, string>()

export function rememberSessionCwd(sessionId: string, cwd: string): void {
  if (!sessionId || !cwd) return
  knownCwds.set(sessionId, cwd)
}

export function findSessionCwd(sessionId: string): string | null {
  return knownCwds.get(sessionId) ?? null
}

/**
 * 兜底：从引擎 projects 目录反查该会话的转录所在项目目录，读首行 cwd 字段。
 * 只在启动恢复的「本进程还没见过这个会话」场景调用（崩溃后的第一个启动周期）。
 * 返回 null = 找不到转录（queueRecovery 按 interrupted 收敛）。
 */
export function discoverSessionCwd(sessionId: string): string | null {
  const known = findSessionCwd(sessionId)
  if (known) return known

  const claudeDir = process.env.CLAUDE_CONFIG_DIR
    ? process.env.CLAUDE_CONFIG_DIR
    : process.env.XDG_CONFIG_HOME
      ? path.join(process.env.XDG_CONFIG_HOME, 'claude')
      : path.join(os.homedir(), '.claude')
  const projectsDir = path.join(claudeDir, 'projects')
  let entries: string[]
  try {
    entries = fs.readdirSync(projectsDir)
  } catch {
    return null
  }
  for (const entry of entries) {
    const transcript = path.join(projectsDir, entry, `${sessionId}.jsonl`)
    try {
      if (!fs.existsSync(transcript)) continue
      // 只读首行找 cwd —— 50MB 上限内的首行永远很小。
      const fd = fs.openSync(transcript, 'r')
      try {
        const buffer = Buffer.alloc(64 * 1024)
        const read = fs.readSync(fd, buffer, 0, buffer.length, 0)
        const head = buffer.subarray(0, read).toString('utf8')
        const firstLine = head.split('\n')[0] ?? ''
        const parsed = JSON.parse(firstLine) as { cwd?: unknown }
        if (typeof parsed.cwd === 'string' && parsed.cwd.length > 0) {
          rememberSessionCwd(sessionId, parsed.cwd)
          return parsed.cwd
        }
      } finally {
        fs.closeSync(fd)
      }
    } catch {
      // 目录/文件不可读：跳过该项目
    }
  }
  return null
}
