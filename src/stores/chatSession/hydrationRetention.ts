/**
 * 已水合会话的有界收敛：把不在当前视图、又没有活跃任务/观察通道的
 * transcript-backed 会话退回「持久化瘦身态」，下次 selectSession 再按需水合。
 *
 * 安全前提：只在会话有转录真相源（transcriptBacked / engineSessionId）时允许
 * 瘦身；瘦身产物与落盘链路完全同构（保留 metadata 骨架与尾部消息），
 * 等价于应用重启后刚加载出来的状态，不会丢前端特有字段。
 */
import type { Message, Session } from '@/types'
import { prepareSessionsForStorage } from '@/services/sessionPersistence'

export const DEFAULT_HYDRATION_KEEP_RECENT = 3

export interface HydrationRetentionCandidate {
  id: string
  hydrated: boolean
  canRehydrate: boolean
  pinned: boolean
  lastAccessedAt: number
}

export interface HydrationEvictionSnapshot {
  messages: Message[]
  teammateTranscripts?: Session['teammateTranscripts']
}

/** 返回应被淘汰的会话 id（最久未访问在前）。 */
export function selectHydrationEvictions(
  candidates: ReadonlyArray<HydrationRetentionCandidate>,
  keepRecent: number = DEFAULT_HYDRATION_KEEP_RECENT,
): string[] {
  const eligible = candidates.filter(c => c.hydrated && c.canRehydrate && !c.pinned)
  if (eligible.length <= keepRecent) return []
  return [...eligible]
    .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt)
    .slice(0, eligible.length - Math.max(0, keepRecent))
    .map(c => c.id)
}

/** 生成与持久化瘦身一致的会话快照；无转录真相源时返回 null。 */
export function slimSessionForHydrationEviction(session: Session): HydrationEvictionSnapshot | null {
  if (!(session.transcriptBacked === true || !!session.engineSessionId)) return null
  const prepared = prepareSessionsForStorage([session])[0]
  if (!prepared) return null
  return {
    messages: prepared.messages,
    ...(prepared.teammateTranscripts ? { teammateTranscripts: prepared.teammateTranscripts } : {}),
  }
}
