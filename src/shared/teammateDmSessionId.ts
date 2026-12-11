/**
 * 队友 DM 会话 id 的派生规则（主进程与渲染层共用）。
 *
 * 会话 id 由固定命名空间 + 可读标签的 SHA-1 摘要拼成 UUIDv5 形态：
 * 渲染层用 Web Crypto（异步），主进程用 node:crypto（同步）。两边必须逐位一致，
 * 否则主进程投递队友消息时找不到对方 DM 会话。这里只放与摘要算法无关的
 * 命名空间、标签与拼装步骤，摘要由各自实现计算后传入。
 */
export const TEAM_DM_SESSION_NAMESPACE = 'team-dm-session-namespace-v1'

export function teammateDmSessionLabel(teammateId: string): string {
  return `teamdm:${teammateId}`
}

export function teammateChannelSessionLabel(teammateId: string, channelId: string): string {
  return `team-channel:${channelId}:teammate:${teammateId}`
}

/** 命名空间与标签拼成摘要输入；两边必须用同一个函数。 */
export function teammateDmSessionDigestInput(label: string): string {
  return `${TEAM_DM_SESSION_NAMESPACE}:${label}`
}

/** 把 SHA-1 摘要（hex）按 UUIDv5 的版本位/变体位拼成 36 位会话 id。 */
export function formatTeammateDmSessionId(sha1Hex: string): string {
  const digest = sha1Hex.slice(0, 32)
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    // 版本位固定 5（UUIDv5），与 Super Agent 派生同一口径
    `5${digest.slice(13, 16)}`,
    // 变体位固定 RFC 4122
    `${((parseInt(digest.slice(16, 17), 16) & 0x3) | 0x8).toString(16)}${digest.slice(17, 20)}`,
    digest.slice(20, 32),
  ].join('-')
}