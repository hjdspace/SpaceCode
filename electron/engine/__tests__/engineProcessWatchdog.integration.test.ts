// @vitest-environment node
import { describe, it, expect, afterEach } from 'vitest'
import { spawn } from 'child_process'
import { addWatchdogPid, disposeEngineWatchdog, resetEngineWatchdogForTesting } from '../engineProcessWatchdog'

/**
 * 看门狗的真实链路：起 dummy 进程 → 登记 → 关停（等价于主进程消失、stdin EOF）
 * → dummy 必须真的被杀掉。
 *
 * 单测只能证明协议写对了，证明不了 taskkill / 脚本本身能跑 —— 而这正是
 * 「硬杀之后不留孤儿」的全部价值所在，所以这里跨过真实进程边界跑一次。
 */

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function waitForDeath(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true
    await sleep(100)
  }
  return !isAlive(pid)
}

afterEach(() => {
  resetEngineWatchdogForTesting()
})

describe('看门狗真实链路', () => {
  it('stdin EOF 后杀掉登记过的进程', async () => {
    const victim = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    expect(victim.pid).toBeTruthy()

    try {
      addWatchdogPid(victim.pid!)
      // 看门狗起进程 + 读 stdin 需要一点时间；登记消息是同一根管道，顺序有保证
      await sleep(300)
      expect(isAlive(victim.pid!)).toBe(true)

      disposeEngineWatchdog()

      await expect(waitForDeath(victim.pid!, 8_000)).resolves.toBe(true)
    } finally {
      try {
        victim.kill('SIGKILL')
      } catch {
        // 已经被看门狗杀掉了
      }
    }
  }, 20_000)

  it('注销后的进程不会被看门狗误杀', async () => {
    const survivor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    expect(survivor.pid).toBeTruthy()

    try {
      addWatchdogPid(survivor.pid!)
      const { removeWatchdogPid } = await import('../engineProcessWatchdog')
      removeWatchdogPid(survivor.pid)
      await sleep(300)

      disposeEngineWatchdog()

      await sleep(1_500)
      expect(isAlive(survivor.pid!)).toBe(true)
    } finally {
      try {
        survivor.kill('SIGKILL')
      } catch {
        // 已退出
      }
    }
  }, 20_000)
})
