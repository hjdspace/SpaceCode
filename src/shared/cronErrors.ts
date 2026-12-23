/**
 * 定时任务执行超时的共享口径（主进程调度器 / 执行器 / 渲染层错误分类共用）。
 *
 * 调度器按「连续多久没有引擎活动」判超时，而不是固定总时长：长时间正常产出事件
 * 的任务不该在某个固定时刻被误杀；只有引擎彻底沉默（挂死/断网卡住）才中止。
 */
export const CRON_INACTIVITY_TIMEOUT_MS = 10 * 60 * 1000
export const CRON_INACTIVITY_TIMEOUT_MINUTES = CRON_INACTIVITY_TIMEOUT_MS / 60_000

/**
 * 调度器补发的终态 result 的错误前缀。
 * 渲染层据此把这次超时映射成「定时任务超时」文案，而不是通用的「请求超时」。
 */
export const CRON_TIMEOUT_MARKER = 'CRON_EXECUTION_TIMEOUT'

export function formatCronTimeoutMessage(): string {
  return `${CRON_TIMEOUT_MARKER}: scheduled task timed out after ${CRON_INACTIVITY_TIMEOUT_MINUTES} minutes without engine activity`
}
