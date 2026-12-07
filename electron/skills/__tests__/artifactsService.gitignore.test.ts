// @vitest-environment node
/**
 * filterGitIgnored — 交付物扫描的 gitignore 过滤契约。
 *
 * mtime 窗口归因没法区分"文件是谁写的"：应用自身的构建期资源（比如
 * predev/prebuild 重新生成的 public/bloub 头像素材，一次 170 个 webp）
 * mtime 落进回合窗口就被整批挂成"本轮产物"。被 gitignore 的路径是
 * 应用/工具自身资源，不是会话交付物 —— 过滤掉。
 *
 *  - 根扫描收集到的 gitignored 文件被过滤，未忽略的保留
 *  - outputs/ 约定目录不受影响：目录本身就是交付物承诺，
 *    用户把 outputs/ 写进 .gitignore 不能让产物卡片消失
 *  - 非 git 工作区或 git 调用失败时原样放行（宁可多报不可漏报）
 */
import { execFileSync } from 'child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import { listArtifacts, filterGitIgnored } from '@electron/skills/artifactsService'

let workspace = ''

function write(relative: string, content = 'x'): string {
  const full = join(workspace, ...relative.split('/'))
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, content)
  return full
}

function gitInit(): void {
  execFileSync('git', ['init', '--quiet'], { cwd: workspace })
  writeFileSync(join(workspace, '.gitignore'), '')
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), 'artifacts-gitignore-'))
})

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
})

// 本机实测（AV/EDR 逐进程扫描）git.exe 冷启动 4~9s，单个用例放宽到 30s
const GIT_SLOW_TIMEOUT = 30_000

describe('filterGitIgnored', () => {
  it('根扫描收集到的 gitignored 文件被过滤，未忽略的保留', async () => {
    gitInit()
    writeFileSync(join(workspace, '.gitignore'), 'public/bloub/\n')
    const bloub = write('public/bloub/boule.webp')
    const report = write('report.html')

    const listed = listArtifacts(workspace, { scanWorkspaceRoot: true })
    expect(listed.some(a => a.path === bloub)).toBe(true)

    const result = await filterGitIgnored(workspace, listed)

    expect(result.some(a => a.path === bloub)).toBe(false)
    expect(result.some(a => a.path === report)).toBe(true)
  }, GIT_SLOW_TIMEOUT)

  it('outputs/ 下的文件不受 gitignore 影响 —— 目录约定本身就是交付物承诺', async () => {
    gitInit()
    writeFileSync(join(workspace, '.gitignore'), 'outputs/\nsecret.xlsx\n')
    const inOutputs = write('outputs/考勤表.xlsx')
    const ignoredAtRoot = write('secret.xlsx')

    const listed = listArtifacts(workspace, { scanWorkspaceRoot: true })

    const result = await filterGitIgnored(workspace, listed)

    expect(result.some(a => a.path === inOutputs)).toBe(true)
    expect(result.some(a => a.path === ignoredAtRoot)).toBe(false)
  }, GIT_SLOW_TIMEOUT)

  it('.claude/commands/*/outputs/ 后备扫描产物同样豁免', async () => {
    gitInit()
    writeFileSync(join(workspace, '.gitignore'), '.claude/\n')
    const inCmdOutputs = write('.claude/commands/morph-ppt/outputs/deck.pptx')

    const listed = listArtifacts(workspace, { scanWorkspaceRoot: true })

    const result = await filterGitIgnored(workspace, listed)

    expect(result.some(a => a.path === inCmdOutputs)).toBe(true)
  }, GIT_SLOW_TIMEOUT)

  it('非 git 工作区原样放行', async () => {
    const report = write('report.html')

    const result = await filterGitIgnored(workspace, [{
      name: 'report.html', path: report, ext: 'html', size: 1, mtime: 1,
    }])

    expect(result).toHaveLength(1)
  }, GIT_SLOW_TIMEOUT)

  it('没有任何路径被忽略时（check-ignore 退出码 1）原样放行', async () => {
    gitInit()
    const report = write('report.html')
    const listed = listArtifacts(workspace, { scanWorkspaceRoot: true })
    expect(listed.some(a => a.path === report)).toBe(true)

    const result = await filterGitIgnored(workspace, listed)

    expect(result).toHaveLength(1)
  }, GIT_SLOW_TIMEOUT)
})
