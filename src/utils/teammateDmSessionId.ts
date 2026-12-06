/**
 * 队友 DM 会话 id 派生（PA-08 #137）。
 *
 * DM 是特殊类型的 chat session：id 跨重启必须稳定 —— 引擎按会话 id 落
 * JSONL，SessionProcess 据此在磁盘上发现旧转录并自动切 `--resume`，用户
 * 重启后才能接着上次 DM 继续聊。claude-code CLI 的 `--session-id` /
 * `--resume` 只接受 UUID，可读的 teammateId 不能直接当会话 id —— 这里按
 * UUIDv5 的思路（固定命名空间 + SHA-1 → 版本/变体位）把 teammateId 映射
 * 成稳定 UUID，与主进程的 Super Agent 派生（electron/superAgent/sessionId.ts）
 * 同一做法。两域的区分来自命名空间 + 标签前缀（`teamdm:` vs `sa-…:`）。
 *
 * 渲染端没有 Node crypto，只能用 Web Crypto 的 SHA-1（异步），所以接口
 * 是 Promise；调用方（teamDm store 的首条消息流程）本来就是异步路径。
 */
const NAMESPACE = 'team-dm-session-namespace-v1'

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}

export async function teammateDmSessionId(teammateId: string): Promise<string> {
  return deriveSessionId(`teamdm:${teammateId}`)
}

export async function teammateChannelSessionId(teammateId: string, channelId: string): Promise<string> {
  return deriveSessionId(`team-channel:${channelId}:teammate:${teammateId}`)
}

async function deriveSessionId(key: string): Promise<string> {
  const digest = toHex(
    await crypto.subtle.digest(
      'SHA-1',
      new TextEncoder().encode(`${NAMESPACE}:${key}`),
    ),
  ).slice(0, 32)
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
