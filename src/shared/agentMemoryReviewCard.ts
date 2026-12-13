/**
 * 后台记忆 review 的 GenUI 审阅卡（#167）。
 *
 * 主进程只负责整理候选变更；卡片 schema 在渲染端按当前语言现场构建，
 * 因此主进程不必持有界面文案。卡片沿用 genui-card 的沙箱与样式规范：
 * 根节点是 div，TinyCard 放在 children 里，提交走 submit 动作。
 */
import type { AgentMemoryReviewOperation } from '@/shared/channels/team'

/** 审阅卡 id 前缀：提交端口据此把这类卡路由到记忆 review，而不是普通对话提交。 */
export const AGENT_MEMORY_REVIEW_CARD_PREFIX = 'memory-review:'
/** 审阅卡与结果行共用的消息 id 前缀：后台 review 读历史时据此跳过应用自己的 UI 记录。 */
export const AGENT_MEMORY_REVIEW_MESSAGE_PREFIX = 'memory-review'

export function memoryReviewCardId(reviewId: string): string {
  return `${AGENT_MEMORY_REVIEW_CARD_PREFIX}${reviewId}`
}

export function isMemoryReviewCardId(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith(AGENT_MEMORY_REVIEW_CARD_PREFIX)
}

export function memoryReviewIdFromCardId(id: string): string | null {
  if (!isMemoryReviewCardId(id)) return null
  const reviewId = id.slice(AGENT_MEMORY_REVIEW_CARD_PREFIX.length)
  return reviewId || null
}

export interface AgentMemoryReviewCardLabels {
  title: string
  intro: string
  add: string
  update: string
  forget: string
  apply: string
  cancel: string
}

function operationText(op: AgentMemoryReviewOperation, labels: AgentMemoryReviewCardLabels): string {
  const body = op.text?.trim() || op.memoryId || op.id
  switch (op.type) {
    case 'add':
      return `${labels.add}: ${body}`
    case 'update':
      return `${labels.update}: ${body}`
    case 'forget':
      return `${labels.forget}: ${body}`
    default:
      return body
  }
}

/**
 * 生成审阅卡。默认全部勾选；取消按钮同样走 submit，
 * 由宿主按 `action:'discard'` 整批丢弃（不写库）。
 */
export function buildAgentMemoryReviewCard(
  reviewId: string,
  operations: AgentMemoryReviewOperation[],
  labels: AgentMemoryReviewCardLabels,
): Record<string, unknown> {
  return {
    componentName: 'div',
    state: {
      selected: operations.map(op => op.id),
      reviewId,
    },
    css: [
      '.mem-title{margin:0 0 4px;font-size:15px;font-weight:600;color:var(--card-fg)}',
      '.mem-intro{margin:0 0 12px;font-size:12px;line-height:1.5;color:var(--card-muted)}',
      '.mem-list{margin:0 0 14px;display:flex;flex-direction:column;gap:8px}',
      '.mem-actions{display:flex;justify-content:flex-end;gap:8px}',
    ].join(''),
    children: [
      {
        componentName: 'TinyCard',
        children: [
          { componentName: 'h4', props: { className: 'mem-title' }, children: labels.title },
          { componentName: 'p', props: { className: 'mem-intro' }, children: labels.intro },
          {
            componentName: 'div',
            props: { className: 'mem-list' },
            children: [
              {
                componentName: 'TinyCheckboxGroup',
                props: {
                  modelValue: {
                    type: 'JSExpression',
                    model: true,
                    value: 'this.state.selected',
                  },
                  options: operations.map(op => ({
                    label: op.id,
                    text: operationText(op, labels),
                  })),
                },
              },
            ],
          },
          {
            componentName: 'div',
            props: { className: 'mem-actions' },
            children: [
              {
                componentName: 'TinyButton',
                props: {
                  onClick: {
                    type: 'JSFunction',
                    value: "function() { this.callAction('submit', { reviewId: this.state.reviewId, action: 'discard', selected: [] }); }",
                  },
                },
                children: labels.cancel,
              },
              {
                componentName: 'TinyButton',
                props: {
                  type: 'primary',
                  onClick: {
                    type: 'JSFunction',
                    value: "function() { this.callAction('submit', { reviewId: this.state.reviewId, action: 'apply', selected: this.state.selected }); }",
                  },
                },
                children: labels.apply,
              },
            ],
          },
        ],
      },
    ],
  }
}
