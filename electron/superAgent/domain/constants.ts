/**
 * Super Agent 领域层的公共常量（从 domain.ts 拆出，值保持原样）。
 */
import {
  SUPER_AGENT_DEFAULT_MAX_WORKERS,
  SUPER_AGENT_MIN_WORKERS,
} from '@/shared/channels/superAgent'
import type { SuperAgentExecutionPolicy } from '../model'

/** T12 #82：默认串行（1 worker，共享根目录）—— 与 T05 行为一致。 */
export const DEFAULT_EXECUTION_POLICY: SuperAgentExecutionPolicy = {
  mode: 'serial',
  maxWorkers: 1,
  worktree: 'none',
}

export const PARALLEL_MIN_WORKERS = SUPER_AGENT_MIN_WORKERS
/** 并行上限的默认安全阀（设置可配，默认 10）。 */
export const PARALLEL_MAX_WORKERS = SUPER_AGENT_DEFAULT_MAX_WORKERS

/** T17 #87：订阅寿命 —— 已结束（非 stopped）工单的订阅最多保留两周（§6.2）。 */
export const DEFAULT_SUBSCRIPTION_TTL_MS = 14 * 24 * 60 * 60 * 1000

/** T18 #88：waiting 回写指数退避基准与封顶（30s 起、每尝试翻倍、15min 封顶）。 */
export const SUPER_AGENT_OUTBOX_BACKOFF_BASE_MS = 30_000
export const SUPER_AGENT_OUTBOX_BACKOFF_CAP_MS = 15 * 60_000
