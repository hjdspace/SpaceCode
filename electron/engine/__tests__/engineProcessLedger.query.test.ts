// @vitest-environment node
import { describe, it, expect, vi } from 'vitest'

/**
 * 启动清扫真正依赖的那条查询：一次 PowerShell / CIM 批量取创建时刻。
 *
 * 单测里 child_process 被打桩，验证不到「PowerShell 输出能不能解析」；
 * 而这条链一旦解析失败，清扫会静默地什么都不做 —— 正是最危险的失败方式。
 * 这里跨到真实系统调用，只钉住格式与自洽性。
 */

vi.mock('../../infra/logger', () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }))

const { listWindowsProcessInfo, listPosixProcessInfo } = await import('../engineProcessLedger')

describe('进程存活信息枚举（真实系统调用）', () => {
  it.skipIf(process.platform !== 'win32')('按 pid 批量取到的创建时刻与命令行与当前进程吻合', async () => {
    const before = Date.now()
    const info = (await listWindowsProcessInfo([process.pid])).get(process.pid)

    expect(info).toBeDefined()
    // 测试进程刚起：创建时刻必然落在本次调用之前不远处
    expect(Math.abs(before - (info as { startedAtMs: number }).startedAtMs)).toBeLessThan(10 * 60_000)
    expect((info as { commandLine: string }).commandLine.length).toBeGreaterThan(0)
  })

  it.skipIf(process.platform !== 'win32')('查不到的 pid 不出现（进程已退出）', async () => {
    const info = await listWindowsProcessInfo([99_999_999])

    expect(info.size).toBe(0)
  })

  it.skipIf(process.platform === 'win32')('ps 取到的已运行时长能反推出合理的创建时刻', async () => {
    const before = Date.now()
    const info = (await listPosixProcessInfo([process.pid])).get(process.pid)

    expect(info).toBeDefined()
    expect(Math.abs(before - (info as { startedAtMs: number }).startedAtMs)).toBeLessThan(10 * 60_000)
    expect((info as { commandLine: string }).commandLine.length).toBeGreaterThan(0)
  })

  it.skipIf(process.platform === 'win32')('查不到的 pid 不出现（进程已退出）', async () => {
    const info = await listPosixProcessInfo([99_999_999])

    expect(info.size).toBe(0)
  })
})
