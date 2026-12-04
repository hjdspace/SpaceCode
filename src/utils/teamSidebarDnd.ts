/**
 * 团队侧边栏拖拽（PA-06 #135）共用载荷协议：
 * `text/plain` 里放 `team-member:<teammateId>`，与未来分组的拖拽区分开。
 */
export const TEAM_MEMBER_DND_PREFIX = 'team-member:'

export function teamMemberDndPayload(teammateId: string): string {
  return `${TEAM_MEMBER_DND_PREFIX}${teammateId}`
}

/** 从拖拽事件读取队友 ID；不是队友拖拽（或读不到 dataTransfer）返回 null。 */
export function readDraggedTeammateId(event: DragEvent): string | null {
  const raw = event.dataTransfer?.getData('text/plain')
  if (typeof raw !== 'string' || !raw.startsWith(TEAM_MEMBER_DND_PREFIX)) return null
  const id = raw.slice(TEAM_MEMBER_DND_PREFIX.length)
  return id.trim() !== '' ? id : null
}
