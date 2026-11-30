/**
 * 桌面 / 平台渠道的结果与摘要文案渲染（从 service.ts 拆出，纯函数）。
 */
import type { SuperAgentReport } from '../model'

/** 人消息与报告摘录：压成一行，超长截断（acknowledgement 与桌面结果气泡共用）。 */
export function superAgentExcerpt(text: string | null | undefined, limit = 80): string {
  const normalized = (text ?? '').replace(/\s+/g, ' ').trim()
  if (normalized === '') return '（无内容）'
  return normalized.length > limit ? `${normalized.slice(0, limit)}…` : normalized
}

/** 收尾气泡的状态标签；主进程文案，不走渲染端 i18n。 */
function superAgentResultOutcomeLabel(report: SuperAgentReport): string {
  return report.kind === 'ready' ? '已完成 · 待验收' : '已放弃'
}

/**
 * 桌面结果气泡：只留一行兜底 —— 状态、工单标题与 summary 首句。
 *
 * Worker 原文不整份刷进聊天：面向人的收尾汇报由 Router 的中继轮负责（见
 * `renderSuperAgentRouterEvent`），`details` 与产物走工单卡。这行留着是 #101
 * 的兜底语义 —— Router 那一轮失败或引擎不可用时，人仍收到一句如实的收尾。
 */
export function renderSuperAgentDesktopResultReply(
  ticketTitle: string,
  report: SuperAgentReport,
): string {
  return [
    `**${superAgentResultOutcomeLabel(report)}**`,
    ticketTitle,
    superAgentExcerpt(report.summary),
  ].join('\n\n')
}

/**
 * 平台渠道（飞书/GitHub）的结果正文：那边没有 Router 的语音，Worker 自己写的
 * summary/details 是这张工单唯一能到达人的文字，另起段落原样带上才能在气泡里
 * 渲染出层次。
 */
export function renderSuperAgentResultReply(
  ticketTitle: string,
  report: SuperAgentReport,
): string {
  return [
    `**${superAgentResultOutcomeLabel(report)}**`,
    ticketTitle,
    report.summary,
    report.details ?? '',
  ]
    .map((part) => part.trim())
    .filter(Boolean)
    .join('\n\n')
}
