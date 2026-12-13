/**
 * 每队友每小时配额（#168）。
 *
 * OpenBot 用 `automationRunsPerHour`（默认 30）限制脚本的实际动作次数；
 * 读请求与审批应答不计数 —— 那两类由调用方（server 路由）决定是否 consume。
 *
 * 单机版把计数放在内存里：应用重启即清零，配额是防脚本打爆引擎的刹车，
 * 不是计费凭据，不需要跨重启精确。
 */
const HOUR_MS = 60 * 60 * 1000

export interface AutomationQuota {
  /** 尝试消费一次配额；超限返回 false 且不写入计数。 */
  consume(teammateId: string, limit: number, at: Date): boolean
  /** 当前窗口内已用次数（诊断 / 测试用）。 */
  used(teammateId: string, at: Date): number
  reset(): void
}

export function createAutomationQuota(windowMs: number = HOUR_MS): AutomationQuota {
  const stamps = new Map<string, number[]>()

  function prune(teammateId: string, at: Date): number[] {
    const cutoff = at.getTime() - windowMs
    const kept = (stamps.get(teammateId) ?? []).filter((stamp) => stamp > cutoff)
    stamps.set(teammateId, kept)
    return kept
  }

  return {
    consume(teammateId, limit, at) {
      const kept = prune(teammateId, at)
      if (kept.length >= Math.max(1, limit)) return false
      kept.push(at.getTime())
      return true
    },
    used(teammateId, at) {
      return prune(teammateId, at).length
    },
    reset() {
      stamps.clear()
    },
  }
}
