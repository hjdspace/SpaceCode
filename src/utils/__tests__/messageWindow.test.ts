import { describe, expect, it } from 'vitest'
import {
  buildOffsets,
  computeWindowRange,
  findItemIndexAtOffset,
} from '../messageWindow'

describe('buildOffsets', () => {
  it('生成前缀和，首项恒为 0', () => {
    expect(buildOffsets([])).toEqual([0])
    expect(buildOffsets([100, 50, 25])).toEqual([0, 100, 150, 175])
  })

  it('负高度按 0 处理，避免偏移量倒挂', () => {
    expect(buildOffsets([100, -20, 30])).toEqual([0, 100, 100, 130])
  })
})

describe('findItemIndexAtOffset', () => {
  const offsets = [0, 100, 200, 300]

  it('命中边界时归入后一项，命中区间内部时归入当前项', () => {
    expect(findItemIndexAtOffset(offsets, 0, 3)).toBe(0)
    expect(findItemIndexAtOffset(offsets, 99, 3)).toBe(0)
    expect(findItemIndexAtOffset(offsets, 100, 3)).toBe(1)
    expect(findItemIndexAtOffset(offsets, 250, 3)).toBe(2)
  })

  it('越界时夹到首尾，空列表返回 -1', () => {
    expect(findItemIndexAtOffset(offsets, -50, 3)).toBe(0)
    expect(findItemIndexAtOffset(offsets, 9999, 3)).toBe(2)
    expect(findItemIndexAtOffset([0], 10, 0)).toBe(-1)
  })
})

describe('computeWindowRange', () => {
  // 8 项 × 100px，最后两项为常驻尾部
  const offsets = buildOffsets([100, 100, 100, 100, 100, 100, 100, 100])
  const tailStart = 6

  it('视口在顶部时从第一项开始，未进入尾部', () => {
    expect(
      computeWindowRange({ offsets, tailStart, scrollTop: 0, viewportHeight: 250 }),
    ).toEqual({ start: 0, end: 3, topPadding: 0, bottomPadding: 300 })
  })

  it('视口中部时按偏移量对齐，窗口不越过尾部', () => {
    expect(
      computeWindowRange({ offsets, tailStart, scrollTop: 350, viewportHeight: 250 }),
    ).toEqual({ start: 3, end: 6, topPadding: 300, bottomPadding: 0 })
  })

  it('越接近底部窗口越贴近尾部起点', () => {
    expect(
      computeWindowRange({ offsets, tailStart, scrollTop: 550, viewportHeight: 250 }),
    ).toEqual({ start: 5, end: 6, topPadding: 500, bottomPadding: 0 })
  })

  it('overscan 会扩大窗口', () => {
    expect(
      computeWindowRange({
        offsets,
        tailStart,
        scrollTop: 350,
        viewportHeight: 250,
        overscan: 1000,
      }),
    ).toEqual({ start: 0, end: 6, topPadding: 0, bottomPadding: 0 })
  })

  it('pinnedIndex 强制把目标拉进窗口（跳转历史消息）', () => {
    expect(
      computeWindowRange({
        offsets,
        tailStart,
        scrollTop: 550,
        viewportHeight: 250,
        pinnedIndex: 1,
      }),
    ).toEqual({ start: 0, end: 6, topPadding: 0, bottomPadding: 0 })
  })

  it('尾部覆盖全部项或没有项时退化为零占位', () => {
    expect(
      computeWindowRange({ offsets, tailStart: 0, scrollTop: 0, viewportHeight: 100 }),
    ).toEqual({ start: 0, end: 0, topPadding: 0, bottomPadding: 0 })
    expect(
      computeWindowRange({ offsets: [0], tailStart: 0, scrollTop: 0, viewportHeight: 100 }),
    ).toEqual({ start: 0, end: 0, topPadding: 0, bottomPadding: 0 })
  })

  it('占位高度与窗口高度之和还原整段内容高度', () => {
    const heights = [120, 480, 90, 640, 220, 310, 150, 760, 88, 430]
    const allOffsets = buildOffsets(heights)
    const tail = 7
    const range = computeWindowRange({
      offsets: allOffsets,
      tailStart: tail,
      scrollTop: 900,
      viewportHeight: 400,
      overscan: 120,
    })
    const windowHeight = allOffsets[range.end] - allOffsets[range.start]
    const tailHeight = allOffsets[heights.length] - allOffsets[tail]
    expect(
      range.topPadding + windowHeight + range.bottomPadding + tailHeight,
    ).toBe(allOffsets[heights.length])
    expect(range.end).toBeLessThanOrEqual(tail)
    expect(range.start).toBeLessThanOrEqual(range.end)
  })
})
