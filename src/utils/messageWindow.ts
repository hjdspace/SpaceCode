/**
 * 长会话消息列表的窗口化计算（纯函数）。
 *
 * MessageList 只在历史区做窗口化：最后一条用户消息之后的内容（当前回合 +
 * 流式输出）始终全量渲染，历史区按「估算高度 + 实测校正」的偏移量取窗口。
 * 这里只负责由高度表推导偏移量、命中下标和上下占位高度，不碰 DOM，便于单测。
 */

export interface WindowRange {
  /** 历史区首个渲染项下标 */
  start: number
  /** 历史区渲染结束下标（不含），恒 <= tailStart */
  end: number
  /** 顶部占位高度：历史区之前所有项的高度和 */
  topPadding: number
  /** 窗口与常驻尾部之间的占位高度 */
  bottomPadding: number
}

export interface WindowRangeInput {
  /** 前缀和，长度 = 项数 + 1，必须非降 */
  offsets: readonly number[]
  /** 常驻尾部起点（该下标及之后始终渲染） */
  tailStart: number
  scrollTop: number
  viewportHeight: number
  /** 视口上下各多渲染的像素高度，避免快速滚动露白 */
  overscan?: number
  /** 需要强制纳入窗口的下标（跳转到历史消息时使用） */
  pinnedIndex?: number | null
}

/** 由每项高度生成前缀和偏移量表，负高度按 0 处理。 */
export function buildOffsets(heights: readonly number[]): number[] {
  const offsets = new Array<number>(heights.length + 1)
  offsets[0] = 0
  for (let i = 0; i < heights.length; i += 1) {
    offsets[i + 1] = offsets[i] + Math.max(0, heights[i])
  }
  return offsets
}

/**
 * 返回 offset 命中的项下标：满足 offsets[i] <= offset < offsets[i+1]。
 * 越界时夹到 [0, itemCount - 1]；空列表返回 -1。
 */
export function findItemIndexAtOffset(
  offsets: readonly number[],
  offset: number,
  itemCount: number,
): number {
  if (itemCount <= 0) return -1
  const limit = Math.min(itemCount, offsets.length - 1)
  if (limit <= 0) return -1

  let lo = 0
  let hi = limit - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    if (offsets[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return lo
}

/** 计算当前滚动位置下历史区应渲染的窗口与两侧占位高度。 */
export function computeWindowRange({
  offsets,
  tailStart,
  scrollTop,
  viewportHeight,
  overscan = 0,
  pinnedIndex = null,
}: WindowRangeInput): WindowRange {
  const total = Math.max(0, offsets.length - 1)
  const tail = Math.min(Math.max(tailStart, 0), total)
  if (tail === 0) {
    return { start: 0, end: 0, topPadding: 0, bottomPadding: 0 }
  }

  const padding = Math.max(0, overscan)
  const viewportTop = Math.max(0, Math.max(0, scrollTop) - padding)
  const viewportBottom = Math.max(0, scrollTop) + Math.max(0, viewportHeight) + padding

  let start = Math.min(
    findItemIndexAtOffset(offsets, viewportTop, tail),
    tail - 1,
  )
  let end = Math.min(
    findItemIndexAtOffset(offsets, viewportBottom, tail) + 1,
    tail,
  )

  if (pinnedIndex != null && pinnedIndex >= 0 && pinnedIndex < tail) {
    start = Math.min(start, Math.max(0, pinnedIndex - 2))
    end = Math.max(end, Math.min(tail, pinnedIndex + 3))
  }
  if (end <= start) end = Math.min(start + 1, tail)

  return {
    start,
    end,
    topPadding: offsets[start] ?? 0,
    bottomPadding: Math.max(0, (offsets[tail] ?? 0) - (offsets[end] ?? 0)),
  }
}
