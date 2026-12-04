// @vitest-environment node
/**
 * Router 只读工具白名单（PA-14 / #143）。
 *
 * Spec §F：Router 工具面改为只读白名单 —— 读文件、git 状态、读工单与投影；
 * 白名单外请求继续拒绝并审计。白名单必须有枚举常量与测试。
 *
 * 验收：
 *  - 白名单是显式枚举常量，不含写工具或命令执行工具；
 *  - isRouterReadOnlyTool 对白名单内工具返回 true，对写工具/执行工具返回 false；
 *  - 不存在通过只读工具间接写文件的路径（白名单不含 Write/Edit/Bash 等）；
 *  - noWait 审计（routerGuard）继续覆盖白名单内工具。
 */
import { describe, expect, it } from 'vitest'
import {
  ROUTER_READ_ONLY_TOOLS,
  isRouterReadOnlyTool,
} from '../routerToolWhitelist'

describe('ROUTER_READ_ONLY_TOOLS', () => {
  it('is a frozen constant array of tool names', () => {
    expect(Array.isArray(ROUTER_READ_ONLY_TOOLS)).toBe(true)
    expect(Object.isFrozen(ROUTER_READ_ONLY_TOOLS)).toBe(true)
    expect(ROUTER_READ_ONLY_TOOLS.length).toBeGreaterThan(0)
  })

  it('includes file-reading tools', () => {
    expect(ROUTER_READ_ONLY_TOOLS).toContain('Read')
    expect(ROUTER_READ_ONLY_TOOLS).toContain('Grep')
    expect(ROUTER_READ_ONLY_TOOLS).toContain('Glob')
    expect(ROUTER_READ_ONLY_TOOLS).toContain('LS')
  })

  it('does not include any write or execution tools', () => {
    const forbidden = ['Write', 'Edit', 'MultiEdit', 'Bash', 'PowerShell', 'Shell']
    for (const tool of forbidden) {
      expect(ROUTER_READ_ONLY_TOOLS).not.toContain(tool)
    }
  })

  it('does not include job-output or task-management tools', () => {
    const forbidden = ['TaskOutput', 'TaskCreate', 'TaskKill', 'job_output']
    for (const tool of forbidden) {
      expect(ROUTER_READ_ONLY_TOOLS).not.toContain(tool)
    }
  })
})

describe('isRouterReadOnlyTool', () => {
  it('returns true for whitelisted tools (case-insensitive)', () => {
    expect(isRouterReadOnlyTool('Read')).toBe(true)
    expect(isRouterReadOnlyTool('read')).toBe(true)
    expect(isRouterReadOnlyTool('READ')).toBe(true)
    expect(isRouterReadOnlyTool('Grep')).toBe(true)
    expect(isRouterReadOnlyTool('Glob')).toBe(true)
    expect(isRouterReadOnlyTool('LS')).toBe(true)
  })

  it('returns false for write tools', () => {
    expect(isRouterReadOnlyTool('Write')).toBe(false)
    expect(isRouterReadOnlyTool('Edit')).toBe(false)
    expect(isRouterReadOnlyTool('MultiEdit')).toBe(false)
  })

  it('returns false for execution tools', () => {
    expect(isRouterReadOnlyTool('Bash')).toBe(false)
    expect(isRouterReadOnlyTool('PowerShell')).toBe(false)
    expect(isRouterReadOnlyTool('shell')).toBe(false)
  })

  it('returns false for unknown or MCP tools', () => {
    expect(isRouterReadOnlyTool('mcp__browser__browse')).toBe(false)
    expect(isRouterReadOnlyTool('unknown')).toBe(false)
    expect(isRouterReadOnlyTool('')).toBe(false)
  })
})
