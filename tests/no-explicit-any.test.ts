// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

// Issue #127 的防回潮守卫：生产代码（src/、electron/）禁止出现显式 any。
// 扫描模式与 issue 的验收命令保持一致：
//   rg -n ':\s*any\b|\bany\[\]' src electron -g '!**/__tests__/**' -g '!**/*.test.ts'
// 确实无法避免时按 issue 约定用 `unknown` + 收窄，或 `// type-assertion: <原因>` 留痕。
// 两个已知边界：本文件不 import 业务模块，`vitest --changed` 的依赖图选不到它，只有全量
// `npm run test`（以及 CI 的 test:coverage）会跑到；行级正则也盖不住 Record<string, any> /
// as any 这些形态，要连它们一起清就得换成 AST 检查或 ESLint no-explicit-any。
const SCAN_ROOTS = ['src', 'electron']
const SCAN_EXTENSIONS = ['.ts', '.vue']
const PATTERN = /:\s*any\b|\bany\[\]/

function listFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue
      out.push(...listFiles(full))
    } else if (
      SCAN_EXTENSIONS.some(ext => entry.name.endsWith(ext)) &&
      !entry.name.endsWith('.test.ts')
    ) {
      out.push(full)
    }
  }
  return out
}

describe('no-explicit-any guard', () => {
  it('生产代码（src/、electron/）不出现显式 any', () => {
    const violations: string[] = []
    for (const root of SCAN_ROOTS) {
      for (const file of listFiles(root)) {
        const lines = readFileSync(file, 'utf8').split('\n')
        lines.forEach((line, i) => {
          if (PATTERN.test(line)) {
            violations.push(`${relative(process.cwd(), file)}:${i + 1}: ${line.trim()}`)
          }
        })
      }
    }
    expect(violations, violations.slice(0, 30).join('\n')).toEqual([])
  })
})
