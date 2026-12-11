/**
 * 主进程侧的队友 DM 会话 id 派生。
 *
 * 渲染层用 Web Crypto，主进程用 node:crypto，两边共享
 * `@/shared/teammateDmSessionId` 的命名空间 / 标签 / UUID 拼装规则，
 * 只在摘要实现上不同。投递队友消息时主进程要靠它定位收件人的 DM 会话。
 *
 * 只派生规范 DM（无频道作用域）：队友工具面的投递一律落到规范 DM，
 * 频道会话由渲染层自己按 `teammateChannelSessionLabel` 派生。
 */
import { createHash } from 'crypto'
import {
  formatTeammateDmSessionId,
  teammateDmSessionDigestInput,
  teammateDmSessionLabel,
} from '@/shared/teammateDmSessionId'

export function teammateDmEngineSessionId(teammateId: string): string {
  const digest = createHash('sha1')
    .update(Buffer.from(teammateDmSessionDigestInput(teammateDmSessionLabel(teammateId)), 'utf8'))
    .digest('hex')
  return formatTeammateDmSessionId(digest)
}