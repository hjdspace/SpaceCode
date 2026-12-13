/**
 * Webhook 签名校验（#169）。
 *
 * 形态照 OpenBot `src/main/webhook-security.ts` 的单机子集：
 *  - Standard Webhooks：`webhook-signature: v1,<base64>`，
 *    签名串 `<deliveryId>.<timestamp>.<body>`，密钥是 secret 里 `whsec_`
 *    前缀之后的 base64url 字节；
 *  - OpenBot 旧格式：`sha256=<hex>`，签名串 `<timestamp>.<deliveryId>.<body>`；
 *  - 同一 header 可以携带多个空格分隔的签名（轮换期新旧 secret 并存时发送方
 *    会同时带两条），命中任意一条即通过；
 *  - 时间戳 5 分钟窗口；常数时间比较；deliveryId 只允许 URL 安全字符。
 *
 * 这里只有纯函数，不碰数据库、不碰 HTTP。
 */
import { createHmac, timingSafeEqual } from 'crypto'

/** 时间戳容差：超过 5 分钟一律拒绝（防重放）。 */
export const WEBHOOK_SIGNATURE_TOLERANCE_MS = 5 * 60 * 1000

/** deliveryId 只允许 URL 安全字符，长度 1..128。 */
export const WEBHOOK_DELIVERY_ID_PATTERN = /^[A-Za-z0-9._~:-]{1,128}$/

export function isWebhookDeliveryId(value: unknown): value is string {
  return typeof value === 'string' && WEBHOOK_DELIVERY_ID_PATTERN.test(value)
}

/** secret 形如 `whsec_<base64url>`；裸 secret 原样按 utf8 使用。 */
function standardKey(secret: string): Buffer {
  if (secret.startsWith('whsec_')) {
    return Buffer.from(secret.slice('whsec_'.length), 'base64url')
  }
  return Buffer.from(secret, 'utf8')
}

function hmacBase64(key: Buffer, message: string): string {
  return createHmac('sha256', key).update(message, 'utf8').digest('base64')
}

function hmacHex(key: Buffer, message: string): string {
  return createHmac('sha256', key).update(message, 'utf8').digest('hex')
}

/** Standard Webhooks 签名（base64）。 */
export function signWebhookStandard(
  secret: string,
  deliveryId: string,
  timestamp: string,
  body: string,
): string {
  return hmacBase64(standardKey(secret), `${deliveryId}.${timestamp}.${body}`)
}

/** OpenBot 旧格式签名（十六进制）。 */
export function signWebhookLegacy(
  secret: string,
  timestamp: string,
  deliveryId: string,
  body: string,
): string {
  return hmacHex(Buffer.from(secret, 'utf8'), `${timestamp}.${deliveryId}.${body}`)
}

function safeEquals(expected: string, provided: string): boolean {
  const a = Buffer.from(expected)
  const b = Buffer.from(provided)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/** 解析时间戳：默认秒，超过 1e11 视为毫秒。返回毫秒时间；非法返回 null。 */
export function parseWebhookTimestamp(value: string): number | null {
  if (!/^\d{1,13}$/.test(value)) return null
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || numeric <= 0) return null
  return numeric > 1e11 ? numeric : numeric * 1000
}

interface SignatureToken {
  version: string
  value: string
}

function parseSignatureTokens(header: string): SignatureToken[] {
  return header
    .split(/\s+/)
    .filter((token) => token.length > 0)
    .map((token) => {
      const comma = token.indexOf(',')
      if (comma > 0) {
        return { version: token.slice(0, comma), value: token.slice(comma + 1) }
      }
      const equals = token.indexOf('=')
      if (equals > 0) {
        return { version: token.slice(0, equals), value: token.slice(equals + 1) }
      }
      return { version: '', value: token }
    })
    .filter((token) => token.value.length > 0)
}

export interface VerifyWebhookSignatureInput {
  secret: string
  deliveryId: string
  timestamp: string
  body: string
  /** `webhook-signature` 头的原始值。 */
  signatureHeader: string
  /** 当前时间（毫秒），测试注入假时钟。 */
  nowMs: number
}

/**
 * 校验请求签名与时间戳。任何一项不满足都返回 false（调用方映射 401）。
 */
export function verifyWebhookSignature(input: VerifyWebhookSignatureInput): boolean {
  if (!isWebhookDeliveryId(input.deliveryId)) return false
  if (input.secret.length === 0) return false

  const timestampMs = parseWebhookTimestamp(input.timestamp)
  if (timestampMs === null) return false
  if (Math.abs(input.nowMs - timestampMs) > WEBHOOK_SIGNATURE_TOLERANCE_MS) return false

  const tokens = parseSignatureTokens(input.signatureHeader)
  if (tokens.length === 0) return false

  const standardExpected = signWebhookStandard(
    input.secret,
    input.deliveryId,
    input.timestamp,
    input.body,
  )
  const legacyKey = Buffer.from(input.secret, 'utf8')
  const legacyExpected = hmacHex(
    legacyKey,
    `${input.timestamp}.${input.deliveryId}.${input.body}`,
  )
  // 发送方可能按「secret 去掉前缀后解码成字节」计算旧格式，两种都接受。
  const legacyDecodedExpected = hmacHex(
    standardKey(input.secret),
    `${input.timestamp}.${input.deliveryId}.${input.body}`,
  )

  for (const token of tokens) {
    if (token.version === 'v1') {
      if (safeEquals(standardExpected, token.value)) return true
    } else if (token.version === 'sha256') {
      if (
        safeEquals(legacyExpected, token.value)
        || safeEquals(legacyDecodedExpected, token.value)
      ) {
        return true
      }
    }
  }
  return false
}
