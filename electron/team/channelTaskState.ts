/**
 * 频道任务状态机（#164）。
 *
 * 状态只由主进程权威推进；渲染层拿到的是投影，不再自行 patch。
 * 迁移把旧的 pending/assigned 折叠进 queued —— 旧数据没有调度者，
 * 重新排队比假装「已分配」更接近事实。
 */
import { teamError } from './errors'
import type { ChannelTaskState } from '@/shared/channels/team'

/** 终态：completed / cancelled 不允许回到执行路径；failed 允许按原指令重试。 */
export const CHANNEL_TASK_TERMINAL_STATES: readonly ChannelTaskState[] = [
  'completed',
  'cancelled',
]

/**
 * 允许的状态转换。
 *
 * - queued → running：调度器拿到并发槽位。
 * - running → waiting：回合里挂住了工具审批。
 * - waiting → running：审批被回答，引擎继续。
 * - queued/running/waiting → paused：人停下来。
 * - paused/failed → queued：恢复或重试。
 */
const TRANSITIONS: Record<ChannelTaskState, readonly ChannelTaskState[]> = {
  queued: ['running', 'paused', 'cancelled', 'failed'],
  running: ['waiting', 'completed', 'failed', 'paused', 'cancelled'],
  waiting: ['running', 'completed', 'failed', 'paused', 'cancelled'],
  paused: ['queued', 'cancelled', 'failed'],
  completed: [],
  failed: ['queued', 'cancelled'],
  cancelled: [],
}

export function canTransitionChannelTask(
  from: ChannelTaskState,
  to: ChannelTaskState,
): boolean {
  return TRANSITIONS[from].includes(to)
}

/** 非法转换在落库前拦下，抛稳定错误码。 */
export function assertChannelTaskTransition(
  from: ChannelTaskState,
  to: ChannelTaskState,
): void {
  if (!canTransitionChannelTask(from, to)) {
    throw teamError('invalidChannelInput', { from, to })
  }
}
