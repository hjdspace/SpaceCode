/**
 * 助手记忆的 renderer 命令封装（#167）。
 *
 * 统一把 `{ ok:false }` 信封转成可读错误，避免每个组件各写一遍；
 * 记忆读写的唯一权威仍在主进程仓储。
 */
import { api } from '@/services/electronAPI'
import type {
  AgentMemoryInclusion,
  AgentMemoryListResult,
  AgentMemoryReviewApplyResult,
  AgentMemorySummary,
  TeamCommand,
} from '@/shared/channels/team'

async function run<T>(command: TeamCommand): Promise<T> {
  const send = api.team?.command
  if (!send) throw new Error('unavailable')
  const result = await send(command)
  if (!result.ok) throw new Error(result.error.code)
  return result.value as T
}

export const agentMemoryApi = {
  list: (teammateId: string): Promise<AgentMemoryListResult> =>
    run({ type: 'team.memory.list', teammateId }),

  remember: (
    teammateId: string,
    text: string,
    inclusion: AgentMemoryInclusion = 'essential',
  ): Promise<AgentMemorySummary> =>
    run({ type: 'team.memory.remember', teammateId, text, inclusion }),

  update: (
    teammateId: string,
    memoryId: string,
    text: string,
    expectedRevision: number,
  ): Promise<AgentMemorySummary> =>
    run({ type: 'team.memory.update', teammateId, memoryId, text, expectedRevision }),

  forget: (teammateId: string, memoryId: string, expectedRevision?: number): Promise<{ deleted: boolean }> =>
    run({ type: 'team.memory.forget', teammateId, memoryId, expectedRevision }),

  setInclusion: (
    teammateId: string,
    memoryId: string,
    inclusion: AgentMemoryInclusion,
    expectedSelectionRevision?: number,
  ): Promise<AgentMemorySummary> =>
    run({
      type: 'team.memory.setInclusion',
      teammateId,
      memoryId,
      inclusion,
      expectedSelectionRevision,
    }),

  applyReview: (
    teammateId: string,
    reviewId: string,
    selected: string[],
  ): Promise<AgentMemoryReviewApplyResult> =>
    run({ type: 'team.memory.applyReview', teammateId, reviewId, selected }),

  discardReview: (teammateId: string, reviewId: string): Promise<{ discarded: boolean }> =>
    run({ type: 'team.memory.discardReview', teammateId, reviewId }),

  chatCleared: (teammateId: string): Promise<{ discarded: boolean }> =>
    run({ type: 'team.memory.chatCleared', teammateId }),
}
