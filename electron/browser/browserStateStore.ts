/**
 * 浏览器 tab 状态的磁盘读写。独立于 browserState.ts（纯校验），因为测试环境
 * 需要 fs 而校验逻辑不需要；ADR-0011 的缝在这里 —— 被测模块必须真的能 import。
 */
import { readFileSync, writeFileSync, existsSync, renameSync, mkdirSync } from 'fs'
import { dirname } from 'path'
import { parseBrowserState, emptyBrowserState, type StoredBrowserState } from './browserState'

/** tmp + rename 原子写，与 electron/factory/config.ts 的 writeFactoryConfigAtomic 同口径。 */
export function writeBrowserState(path: string, state: StoredBrowserState): void {
  const tmp = `${path}.tmp`
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(tmp, JSON.stringify(state), 'utf-8')
  renameSync(tmp, path)
}

/** 读状态。文件缺失或损坏 → 空状态（原文件保留不覆盖，便于事后取证）。 */
export function readBrowserState(path: string): StoredBrowserState {
  if (!existsSync(path)) return emptyBrowserState()
  try {
    return parseBrowserState(readFileSync(path, 'utf-8')) ?? emptyBrowserState()
  } catch {
    return emptyBrowserState()
  }
}
