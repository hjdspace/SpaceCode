// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { browserNamespace } from '@/shared/channels/browser'

describe('browser channel 定义', () => {
  it('openPanel / activateTab / closeTab / navigate / history / screenshot 全部定义', () => {
    expect(Object.keys(browserNamespace.channels).sort()).toEqual([
      'activateTab', 'closeTab', 'history', 'navigate', 'openPanel', 'screenshot', 'setPanelVisible',
    ])
    expect(Object.keys(browserNamespace.events)).toEqual(['onProjection'])
  })

  it('浏览器命令全部走 invoke，保证能命中 ipcMain.handle 注册的 handler', () => {
    const channels = browserNamespace.channels as Record<string, { kind?: string }>
    for (const name of ['openPanel', 'activateTab', 'setPanelVisible', 'closeTab', 'navigate', 'history', 'screenshot']) {
      expect(channels[name].kind).not.toBe('send')
    }
  })
})
