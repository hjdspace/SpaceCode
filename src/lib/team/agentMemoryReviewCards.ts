/**
 * 后台记忆 review 的渲染端装配（#167）。
 *
 * 主进程只推候选变更；这里按当前语言生成 GenUI 审阅卡，并把它挂成一条
 * assistant 消息（metadata.genUiCards），复用既有沙箱与卡片样式。
 */
import { i18n } from '@/i18n'
import { GENUI_SANDBOX_PROTOCOL_VERSION } from '@/shared/genuiSandbox'
import {
  AGENT_MEMORY_REVIEW_MESSAGE_PREFIX,
  buildAgentMemoryReviewCard,
  memoryReviewCardId,
  type AgentMemoryReviewCardLabels,
} from '@/shared/agentMemoryReviewCard'
import type { AgentMemoryReviewEvent } from '@/shared/channels/team'
import type { GenuiCardRecord } from '@/types/genui'
import type { Message } from '@/types'

function t(key: string, params?: Record<string, unknown>): string {
  const globalT = i18n.global.t as unknown as (k: string, named?: Record<string, unknown>) => string
  return globalT(key, params ?? {})
}

export function memoryReviewMessageId(reviewId: string): string {
  return `${AGENT_MEMORY_REVIEW_MESSAGE_PREFIX}:${reviewId}`
}

export function memoryReviewLabels(): AgentMemoryReviewCardLabels {
  return {
    title: t('team.memory.review.title'),
    intro: t('team.memory.review.intro'),
    add: t('team.memory.review.add'),
    update: t('team.memory.review.update'),
    forget: t('team.memory.review.forget'),
    apply: t('team.memory.review.apply'),
    cancel: t('team.memory.review.cancel'),
  }
}

export function buildAgentMemoryReviewMessage(event: AgentMemoryReviewEvent): Message {
  const card: GenuiCardRecord = {
    id: memoryReviewCardId(event.reviewId),
    schema: buildAgentMemoryReviewCard(event.reviewId, event.operations, memoryReviewLabels()),
    protocolVersion: GENUI_SANDBOX_PROTOCOL_VERSION,
  }
  return {
    id: memoryReviewMessageId(event.reviewId),
    role: 'assistant',
    content: t('team.memory.review.chatLine'),
    timestamp: Date.now(),
    metadata: { genUiCards: [card] },
  }
}
