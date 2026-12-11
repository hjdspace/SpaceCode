// src/stores/turn/eventHandlers/compaction.ts
// 上下文压缩域：把两个引擎的压缩前/后帧落成时间线上的一条 compaction 事件。
//
// 信号口径：
// - claude-code：压缩开始/结束发 system/status（status='compacting' → null），
//   成功结束时另发 system/compact_boundary（trigger / pre_tokens / post_tokens）。
//   status 帧也承担权限模式广播（status=null + permissionMode），没有运行中的压缩时
//   直接忽略即可。
// - pi：compaction_start / compaction_end（reason / aborted / errorMessage /
//   tokensBefore / estimatedTokensAfter）。
//
// 完成帧同时带来压缩后的 token 数：写进上下文用量 store，芯片立刻显示压缩后的值，
// 而不是等下一次 API usage 才纠正。

import { createUuid } from '@/utils/uuid'
import { parseCompactDisplayTokens } from '@/utils/compactDisplay'
import type { TurnState } from '../types'
import type { EngineSystemPayload, EventHandlerContext } from './types'

type CompactionMeta = {
  trigger?: string
  preTokens?: number
  postTokens?: number
  aborted?: boolean
  errorMessage?: string
}

export interface CompactionHandlers {
  /** 消费压缩相关的 system 帧（status / compact_boundary / compaction_*）。 */
  handleSystem: (sessionId: string, data: EngineSystemPayload) => void
  /**
   * 消费 user 帧里的 /compact 回显文本。手动压缩时引擎把「压缩前 → 压缩后 tokens」
   * 写在这行里（compact_boundary 本身只有 pre_tokens），补上后芯片可立即校正。
   */
  handleUserOutput: (sessionId: string, content: string) => void
}

export function createCompactionHandlers(ctx: EventHandlerContext): CompactionHandlers {
  const { timeline, contextUsage, turnStates, logger } = ctx
  const {
    addTimelineEvent,
    finishCompactionEvent,
    patchCompactionEvent,
    hasRunningCompaction,
  } = timeline

  /** 最近一次已收口的压缩标记 id：compact_boundary / 回显文本可能在 status 结束之后才到，用它回填。 */
  const lastFinished = new Map<string, string>()

  const liveTurn = (sessionId: string): TurnState | undefined => {
    const ts = turnStates.get(sessionId)
    return ts && !ts.settled ? ts : undefined
  }

  const startCompaction = (sessionId: string, trigger?: string) => {
    const ts = liveTurn(sessionId)
    if (!ts) return
    // claude-code 压缩期间每 30s 重发一次 'compacting'（保活帧），不能重复插标记
    if (hasRunningCompaction(sessionId, ts)) return
    // 压缩把本轮输出切成两段：先收口上一段 text/reasoning，压缩后继续的输出才会
    // 新建事件排在提示条下方，而不是并回提示条上方那两个事件里。
    timeline.completeCurrentTextEvent(sessionId, ts)
    timeline.completeCurrentReasoningEvent(sessionId, ts)
    // 上一轮的标记不再接受回填：新的压缩开始了，迟到的回显文本属于这一轮
    lastFinished.delete(sessionId)
    addTimelineEvent(sessionId, ts, {
      id: createUuid(),
      type: 'compaction',
      timestamp: Date.now(),
      status: 'running',
      ...(trigger ? { compaction: { trigger } } : {}),
    })
    logger.info('ChatStore', `[${sessionId.slice(0, 8)}] compaction started | trigger=${trigger ?? '(unknown)'}`)
  }

  /** 没有 start 帧、也没有可回填的标记时（会话记忆压缩等），补一条已完成标记。 */
  const addCompletedMarker = (sessionId: string, ts: TurnState, meta: CompactionMeta) => {
    const id = createUuid()
    addTimelineEvent(sessionId, ts, {
      id,
      type: 'compaction',
      timestamp: Date.now(),
      status: 'completed',
      ...(Object.keys(meta).length > 0 ? { compaction: meta } : {}),
    })
    lastFinished.set(sessionId, id)
  }

  const finishCompaction = (sessionId: string, meta: CompactionMeta) => {
    const ts = liveTurn(sessionId)
    if (!ts) return
    // 1) 仍在运行的标记 → 收口
    const runningId = finishCompactionEvent(sessionId, ts, meta)
    if (runningId) {
      lastFinished.set(sessionId, runningId)
      return
    }
    // 2) status 帧已先收口、boundary / 回显随后到 → 回填同一条
    const lastId = lastFinished.get(sessionId)
    if (lastId && patchCompactionEvent(sessionId, ts, lastId, { compaction: meta })) {
      return
    }
    // 3) 完全没收到 start → 补一条已完成标记
    addCompletedMarker(sessionId, ts, meta)
  }

  /** status=null / '' 的结束帧：只关闭运行中的标记，不凭空新建。 */
  const closeCompaction = (sessionId: string) => {
    const ts = liveTurn(sessionId)
    if (!ts) return
    const id = finishCompactionEvent(sessionId, ts)
    if (id) lastFinished.set(sessionId, id)
  }

  const handleSystem = (sessionId: string, data: EngineSystemPayload) => {
    // 子代理（Agent tool）压缩不是主会话的上下文事件，别往主时间线上插提示条
    const sidechain = data as { parent_tool_use_id?: unknown; isSidechain?: unknown }
    if (sidechain.parent_tool_use_id || sidechain.isSidechain) return
    switch (data?.subtype) {
      case 'status':
        // 同一 subtype 还承担权限模式广播（status=null + permissionMode）。
        // 那不是压缩结束信号，误收会把正在跑的压缩标记提前关掉。
        if (data.permissionMode) return
        if (data.status === 'compacting') startCompaction(sessionId)
        else closeCompaction(sessionId)
        return
      case 'compact_boundary': {
        const meta: CompactionMeta = {
          ...(data.compact_metadata?.trigger ? { trigger: data.compact_metadata.trigger } : {}),
          ...(typeof data.compact_metadata?.pre_tokens === 'number'
            ? { preTokens: data.compact_metadata.pre_tokens }
            : {}),
          ...(typeof data.compact_metadata?.post_tokens === 'number'
            ? { postTokens: data.compact_metadata.post_tokens }
            : {}),
        }
        finishCompaction(sessionId, meta)
        if (typeof meta.postTokens === 'number') {
          contextUsage.applyCompactionResult?.(sessionId, meta.postTokens)
        }
        return
      }
      case 'compaction_start':
        startCompaction(sessionId, typeof data.reason === 'string' ? data.reason : undefined)
        return
      case 'compaction_end': {
        const aborted = data.aborted === true
        const errorMessage = typeof data.errorMessage === 'string' && data.errorMessage
          ? data.errorMessage
          : undefined
        const meta: CompactionMeta = {
          ...(typeof data.reason === 'string' ? { trigger: data.reason } : {}),
          ...(typeof data.tokensBefore === 'number' ? { preTokens: data.tokensBefore } : {}),
          ...(typeof data.estimatedTokensAfter === 'number'
            ? { postTokens: data.estimatedTokensAfter }
            : {}),
          ...(aborted ? { aborted: true } : {}),
          ...(errorMessage ? { errorMessage } : {}),
        }
        finishCompaction(sessionId, meta)
        if (!aborted && !errorMessage && typeof meta.postTokens === 'number') {
          contextUsage.applyCompactionResult?.(sessionId, meta.postTokens)
        }
        return
      }
      default:
        return
    }
  }

  /**
   * /compact 的回显文本（`Compacted … Context: ~150k → ~32k tokens`）。
   * 失败时引擎把错误写进 <local-command-stderr>，这时没有 compact_boundary，
   * 标记要在这里收口成失败，否则会停在 running。
   */
  const handleUserOutput = (sessionId: string, content: string) => {
    if (!content) return
    if (content.includes('local-command-stderr')) {
      // local-command-stderr 是所有斜杠命令共用的失败通道：只有本轮确实开过
      // 压缩标记时才归因给压缩，别给 /model 之类的失败凭空补一条压缩提示。
      const ts = liveTurn(sessionId)
      if (!ts) return
      const errorMessage = content.replace(/<[^>]+>/g, ' ').trim() || undefined
      const runningId = finishCompactionEvent(sessionId, ts, { errorMessage })
      if (runningId) {
        lastFinished.set(sessionId, runningId)
        return
      }
      const lastId = lastFinished.get(sessionId)
      if (lastId) patchCompactionEvent(sessionId, ts, lastId, { compaction: { errorMessage } })
      return
    }
    if (!content.includes('Context:')) return
    // 压缩摘要本身也是 user 帧（isCompactSummary），它带着压缩后的历史正文，
    // 不是命令回显 —— 只认 <local-command-stdout> 那一行。
    if (!content.includes('local-command-stdout')) return
    const parsed = parseCompactDisplayTokens(content)
    if (!parsed) return
    const ts = liveTurn(sessionId)
    const lastId = lastFinished.get(sessionId)
    if (ts && lastId) {
      patchCompactionEvent(sessionId, ts, lastId, {
        compaction: {
          ...(parsed.preTokens != null ? { preTokens: parsed.preTokens } : {}),
          ...(parsed.postTokens != null ? { postTokens: parsed.postTokens } : {}),
        },
      })
    }
    if (parsed.postTokens != null) {
      contextUsage.applyCompactionResult?.(sessionId, parsed.postTokens)
    }
  }

  return { handleSystem, handleUserOutput }
}