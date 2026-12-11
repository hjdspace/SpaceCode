/**
 * 队友状态机（#161）。
 *
 * `teammates.status` 的唯一写者是主进程：turn 生命周期事件与 attention
 * （权限审批 / AskUserQuestion / 扩展对话框）经 tracker 聚合后调用
 * `TeamService.observeTeammateStatus`，本模块只负责守卫合法转换。
 *
 * 关键不变量：
 * - `waiting` 只能由 `attention` 进入；
 * - `failed` 只能由 `error` 进入，且不会被普通收口抹掉；
 * - 进程挂起（`suspended`）只允许发生在空闲态。
 */
import type { TeammateStatus } from '@/shared/channels/team'

export type TeammateStatusCause =
  | 'turn-start'
  | 'turn-settled'
  | 'attention'
  | 'error'
  | 'suspended'

export interface TeammateStatusSignal {
  teammateId: string
  cause: TeammateStatusCause
}

export type TeammateStatusDecision =
  | { kind: 'change'; status: TeammateStatus }
  | { kind: 'same' }
  | { kind: 'illegal' }

const SAME: TeammateStatusDecision = { kind: 'same' }
const ILLEGAL: TeammateStatusDecision = { kind: 'illegal' }

function change(status: TeammateStatus): TeammateStatusDecision {
  return { kind: 'change', status }
}

export function decideTeammateStatus(
  current: TeammateStatus,
  signal: TeammateStatusSignal,
): TeammateStatusDecision {
  switch (signal.cause) {
    case 'turn-start':
      return current === 'working' ? SAME : change('working')
    case 'attention':
      return current === 'waiting' ? SAME : change('waiting')
    case 'turn-settled':
      return current === 'working' || current === 'waiting' || current === 'responded'
        ? change('idle')
        : SAME
    case 'error':
      return current === 'failed' ? SAME : change('failed')
    case 'suspended':
      // 所有已知会话都挂起时，工作/等待态只可能是上一次运行残留，允许收敛到 asleep。
      if (current === 'failed') return SAME
      return current === 'asleep' ? SAME : change('asleep')
    default:
      return ILLEGAL
  }
}
