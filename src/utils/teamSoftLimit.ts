/**
 * 队友软上限与并发排队提示（PA-26 #155）。
 *
 * 纯函数：根据当前活跃队友数与软上限阈值，返回是否需要排队提示。
 * 软上限不阻断创建，只提示用户新的执行会排队。
 *
 * 软上限 = 队友数量阈值；超过后新的工作流运行/DM 会排队（不阻断）。
 * 硬上限不存在（issue 明确「不做硬性数量限制」）。
 */

/** 队友软上限默认值：超过此数量的活跃队友会触发排队提示。 */
export const TEAMMATE_SOFT_LIMIT = 8

/** 软上限状态。 */
export interface SoftLimitStatus {
  /** 当前活跃（未归档）队友数。 */
  activeCount: number
  /** 软上限阈值。 */
  limit: number
  /** 是否已达到或超过软上限。 */
  reached: boolean
  /** 超过软上限的队友数量（0 = 未超过）。 */
  excess: number
}

/**
 * 计算软上限状态。
 *
 * @param activeCount 当前活跃（未归档）队友数
 * @param limit 软上限阈值（默认 TEAMMATE_SOFT_LIMIT）
 * @returns 软上限状态
 */
export function computeSoftLimit(
  activeCount: number,
  limit: number = TEAMMATE_SOFT_LIMIT,
): SoftLimitStatus {
  const reached = activeCount >= limit
  const excess = reached ? activeCount - limit : 0
  return { activeCount, limit, reached, excess }
}
