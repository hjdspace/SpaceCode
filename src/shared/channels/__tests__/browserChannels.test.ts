// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { browserNamespace } from '@/shared/channels/browser'

describe('browser channel 定义', () => {
  it('openPanel / activateTab / closeTab / navigate / history / screenshot 全部定义', () => {
    expect(Object.keys(browserNamespace.channels).sort()).toEqual([
      'activateTab', 'closeTab', 'history', 'navigate', 'openPanel', 'screenshot',
    ])
    expect(Object.keys(browserNamespace.events)).toEqual(['onProjection'])
  })
})
