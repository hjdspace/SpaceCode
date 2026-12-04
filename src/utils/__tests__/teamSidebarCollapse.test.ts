/**
 * 分组折叠状态持久化（PA-06 #135）：宽松读取（坏数据回退空集）、去重保序、
 * 写入失败静默。
 */
import { describe, expect, it } from 'vitest'
import { readCollapsedGroupIds, writeCollapsedGroupIds } from '../teamSidebarCollapse'

function memoryStorage(initial: Record<string, string> = {}): Pick<Storage, 'getItem' | 'setItem'> {
  const data = new Map(Object.entries(initial))
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      data.set(key, value)
    },
  }
}

describe('teamSidebarCollapse', () => {
  it('round-trips collapsed group ids, preserving order and deduping', () => {
    const storage = memoryStorage()
    writeCollapsedGroupIds(['grp-2', 'grp-1', 'grp-2'], storage)
    expect(readCollapsedGroupIds(storage)).toEqual(['grp-2', 'grp-1'])
  })

  it('falls back to an empty set on missing, malformed, or non-array data', () => {
    expect(readCollapsedGroupIds(memoryStorage())).toEqual([])
    expect(
      readCollapsedGroupIds(memoryStorage({ 'spacecode:team-sidebar-collapsed:v1': 'not json{' })),
    ).toEqual([])
    expect(
      readCollapsedGroupIds(
        memoryStorage({ 'spacecode:team-sidebar-collapsed:v1': '{"a":1}' }),
      ),
    ).toEqual([])
    // 非字符串与空白项被剔除，保留合法项
    expect(
      readCollapsedGroupIds(
        memoryStorage({ 'spacecode:team-sidebar-collapsed:v1': JSON.stringify(['grp-1', 42, '  ']) }),
      ),
    ).toEqual(['grp-1'])
  })

  it('silently ignores storage write failures', () => {
    const broken = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota exceeded')
      },
    }
    expect(() => writeCollapsedGroupIds(['grp-1'], broken)).not.toThrow()
  })
})
