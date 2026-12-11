/**
 * 队列启动恢复（#162）— 照 OpenBot `boot-recovery.ts` 的收敛规则裁剪到单机形态。
 *
 * 重启后 deliveries 表里可能残留 starting / running 的条目：崩溃时进程没了，
 * 引擎到底有没有跑完那一轮无从知晓。这里读引擎转录（JSONL 唯一事实）逐条对账：
 *  - 找到 turn_uuid 对应的 user 消息，且其后出现了 assistant 回复 → completed；
 *  - 找到 user 消息但没有后续回复 → 该轮被砍，标 interrupted；
 *  - 没找到 user 消息（sendMessage IPC 没送达引擎就死了）→ 非插话的普通消息
 *    requeue（按原 queued_at 排回队列），插话（priority=now）标 interrupted。
 *
 * 转录定位只支持 claude-code 引擎（~/.claude/projects/<sanitized-cwd>/<sessionId>.jsonl）；
 * pi 的历史在 pi-sessions.json 注册表里，同一套读法经 SessionHistoryManager 间接生效 ——
 * 对账只需要「user 消息后面有没有 assistant」，不关心引擎方言。找不到转录文件
 * （没有 workingDirectory / 引擎还没写过任何东西）一律按 interrupted 收敛，绝不静默重放。
 */
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { findPiSessionRecord } from '../engine/engines/piSessionRegistry'
import type { TeamDatabase } from './database'
import { listUnresolvedDeliveries } from './deliveries'
import { isDeliveryReplayable } from './deliveryState'
import type { DeliveryRecord } from '@/shared/channels/queue'

/** 单条转录读取上限：引擎同款护栏（50MB），超出按 interrupted 收敛。 */
const MAX_TRANSCRIPT_READ_BYTES = 50 * 1024 * 1024

interface TranscriptEntry {
  type?: string
  uuid?: string
  timestamp?: string
  message?: {
    role?: string
    content?: unknown
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 与引擎 envUtils.ts / sessionHistoryManager.ts 同序：CLAUDE_CONFIG_DIR → XDG → ~/.claude */
function claudeProjectsDir(): string {
  if (process.env.CLAUDE_CONFIG_DIR) return path.join(process.env.CLAUDE_CONFIG_DIR, 'projects')
  if (process.env.XDG_CONFIG_HOME) return path.join(process.env.XDG_CONFIG_HOME, 'claude', 'projects')
  return path.join(os.homedir(), '.claude', 'projects')
}

/** 引擎同款 sanitize（[非字母数字] → '-'）；与 transcriptFileExists 的候选规则一致。 */
function transcriptCandidates(
  workingDirectory: string,
  sessionId: string,
  projectsDirOverride?: string,
): string[] {
  const projectsDir = projectsDirOverride ?? claudeProjectsDir()
  const candidates = new Set<string>()
  candidates.add(workingDirectory)
  try {
    candidates.add(fs.realpathSync(workingDirectory))
  } catch {
    // realpath 失败保留原路径候选
  }
  const out: string[] = []
  for (const candidate of candidates) {
    out.push(path.join(projectsDir, candidate.replace(/[^a-zA-Z0-9]/g, '-'), `${sessionId}.jsonl`))
  }
  return out
}

function piTranscriptCandidates(sessionId: string): string[] {
  const record = findPiSessionRecord(sessionId)
  return record ? [record.sessionFile] : []
}

/** 只读解析转录行；文件缺失 / 超限 / 全坏行返回 null。 */
function readTranscriptEntries(sessionFile: string): TranscriptEntry[] | null {
  let stat: fs.Stats
  try {
    stat = fs.statSync(sessionFile)
  } catch {
    return null
  }
  if (stat.size > MAX_TRANSCRIPT_READ_BYTES) return null
  let content: string
  try {
    content = fs.readFileSync(sessionFile, 'utf8')
  } catch {
    return null
  }
  const entries: TranscriptEntry[] = []
  for (const line of content.split('\n')) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line) as unknown
      if (isRecord(parsed)) entries.push(parsed as TranscriptEntry)
    } catch {
      // 坏行跳过
    }
  }
  return entries
}

/**
 * 转录里有没有「turnUuid 这条 user 消息 + 其后的 assistant 回复」。
 *
 * user 帧含 tool_result（role:'user' 的内容块），必须排除：只有真正带文本的
 * user 消息才算本轮的起点；assistant 帧同理排除合成 API 错误（无正文不计回复）。
 */
export function transcriptTurnOutcome(
  entries: TranscriptEntry[] | null,
  turnUuid: string,
): 'completed' | 'missing' {
  if (!entries || entries.length === 0) return 'missing'
  let foundUser = false
  for (const entry of entries) {
    if (!foundUser) {
      if (entry.type === 'user' && entry.uuid === turnUuid) foundUser = true
      continue
    }
    if (entry.type === 'assistant') {
      const content = entry.message?.content
      const hasText = typeof content === 'string'
        ? content.trim().length > 0
        : Array.isArray(content) && content.some(
            block => isRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0,
          )
      if (hasText) return 'completed'
    }
    // 转录到头还没有 assistant：引擎在回复前崩溃
  }
  return 'missing'
}

/** 单条 unresolved delivery 的裁决输入。 */
export interface ReconcileInput {
  record: DeliveryRecord
  /** 会话工作目录（找不到转录时必须）；null 表示无从对账。 */
  workingDirectory: string | null
  /**
   * 引擎 projects 根目录覆盖（测试注入）。缺省读 CLAUDE_CONFIG_DIR 环境链 ——
   * 与引擎 envUtils.ts / sessionHistoryManager.ts 同序。
   */
  projectsDirOverride?: string
}

export type ReconcileVerdict = 'completed' | 'interrupted' | 'requeue'

/**
 * 读转录给出单条裁决。
 *
 * 收敛规则：找不到转录（文件缺失 / 超限 / 无 workingDirectory）一律按
 * interrupted 收敛 —— OpenBot 的 boot-recovery 对「读不到历史」也走
 * interrupted，绝不静默重放一条不知道跑没跑过的消息。
 */
export function judgeDelivery(input: ReconcileInput): ReconcileVerdict {
  const { record, workingDirectory, projectsDirOverride } = input
  if (record.status !== 'starting' && record.status !== 'running') return 'interrupted'

  const files = workingDirectory
    ? transcriptCandidates(workingDirectory, record.sessionId, projectsDirOverride)
    : piTranscriptCandidates(record.sessionId)
  // 无候选文件 = 无从对账（引擎可能还没写过任何东西，也可能转录被清）：按 interrupted。
  if (files.length === 0) return 'interrupted'
  let outcome: 'completed' | 'missing' = 'missing'
  let foundTranscript = false
  for (const file of files) {
    const entries = readTranscriptEntries(file)
    if (entries !== null) foundTranscript = true
    outcome = transcriptTurnOutcome(entries, record.turnUuid ?? '')
    if (outcome === 'completed') break
    if (record.turnUuid === null) break
  }

  if (outcome === 'completed') return 'completed'
  // 转录整份缺失（读不到 / 全坏行）按 interrupted；转录存在但缺这条 user
  // 消息只可能是「IPC 没送达引擎」——普通消息重放安全，插话不重放。
  if (!foundTranscript) return 'interrupted'
  return isDeliveryReplayable(record.payload) ? 'requeue' : 'interrupted'
}

export interface QueueBootRecoveryResult {
  /** 每条 unresolved delivery 的裁决（主进程直接交给 queueService.reconcile）。 */
  verdicts: Array<{ deliveryId: string; verdict: ReconcileVerdict }>
  /** 工作目录缺失等无法对账的条目数（按 interrupted 处理）。 */
  unreconcilable: number
}

export interface JudgeUnresolvedOptions {
  resolveWorkingDirectory: (sessionId: string) => string | null
  /** 引擎 projects 根目录覆盖（测试注入；生产走 CLAUDE_CONFIG_DIR 环境链）。 */
  projectsDirOverride?: string
}

/**
 * 启动对账入口：扫描全部 starting/running 的 delivery，逐条读转录裁决。
 * 纯读 + 判定，不写库 —— 写入统一走 queueService.execute 的 queue.reconcile
 * （转换守卫与广播在那里）。
 */
export function judgeUnresolvedDeliveries(
  db: TeamDatabase,
  options: JudgeUnresolvedOptions,
): QueueBootRecoveryResult {
  const unresolved = listUnresolvedDeliveries(db.connection)
  const verdicts: QueueBootRecoveryResult['verdicts'] = []
  let unreconcilable = 0
  for (const record of unresolved) {
    const workingDirectory = options.resolveWorkingDirectory(record.sessionId)
    const verdict = judgeDelivery({
      record,
      workingDirectory,
      ...(options.projectsDirOverride !== undefined ? { projectsDirOverride: options.projectsDirOverride } : {}),
    })
    if (workingDirectory === null && verdict !== 'completed') unreconcilable += 1
    verdicts.push({ deliveryId: record.id, verdict })
  }
  return { verdicts, unreconcilable }
}
