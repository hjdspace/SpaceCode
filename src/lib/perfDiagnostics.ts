import { api } from '@/services/electronAPI'

/**
 * 渲染进程性能诊断：
 * - 监听长任务（>200ms）并节流上报到 trace（主线程被谁堵住不再只能靠猜）；
 * - 窗口不可见（最小化/被遮挡）时给根节点打标，配合全局样式暂停无限动画，
 *   避免后台空转的 spinner/pulse 持续占用 GPU/合成器。
 */

const LONG_TASK_THRESHOLD_MS = 200
const REPORT_WINDOW_MS = 10_000
const MAX_REPORTS_PER_WINDOW = 5
const INACTIVE_ATTR = 'data-window-inactive'

let installed = false

function updateVisibilityFlag(): void {
  if (typeof document === 'undefined') return
  if (document.hidden) document.documentElement.setAttribute(INACTIVE_ATTR, 'true')
  else document.documentElement.removeAttribute(INACTIVE_ATTR)
}

interface LongTaskAttribution {
  containerType?: string
  containerName?: string
  containerSrc?: string
}

export function installPerfDiagnostics(): void {
  if (installed || typeof window === 'undefined') return
  installed = true

  updateVisibilityFlag()
  document.addEventListener('visibilitychange', updateVisibilityFlag)

  if (typeof PerformanceObserver === 'undefined') return
  let windowStart = Date.now()
  let reportCount = 0

  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        const duration = Math.round(entry.duration)
        if (duration < LONG_TASK_THRESHOLD_MS) continue

        const now = Date.now()
        if (now - windowStart > REPORT_WINDOW_MS) {
          windowStart = now
          reportCount = 0
        }
        if (reportCount >= MAX_REPORTS_PER_WINDOW) continue
        reportCount++

        const attribution = (entry as PerformanceEntry & { attribution?: LongTaskAttribution[] }).attribution?.[0]
        const detail = {
          durationMs: duration,
          startTime: Math.round(entry.startTime),
          containerType: attribution?.containerType,
          containerName: attribution?.containerName,
          containerSrc: attribution?.containerSrc,
        }
        console.warn('[Perf] long task', detail)
        try {
          api.trace?.event?.({
            source: 'renderer',
            sessionId: '',
            actor: 'system',
            type: 'log',
            title: `perf: longtask ${duration}ms`,
            metadata: { level: 'warn', ...detail },
          })
        } catch {
          // 诊断上报失败不能影响主流程
        }
      }
    })
    observer.observe({ entryTypes: ['longtask'] })
  } catch {
    // 环境不支持 longtask 时静默跳过
  }
}
