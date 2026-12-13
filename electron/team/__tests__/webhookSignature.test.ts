// @vitest-environment node
/**
 * Webhook 签名校验测试（#169）。
 *
 * 覆盖两种格式：
 * - Standard Webhooks：`webhook-signature: v1,<base64>`，签名串 `<id>.<ts>.<body>`
 * - OpenBot 旧格式：`webhook-signature: sha256=<hex>`，签名串 `<ts>.<id>.<body>`
 *
 * 只测公开接口（verifyWebhookSignature / sign*），不碰内部实现。
 */
import { describe, expect, it } from 'vitest'
import {
  isWebhookDeliveryId,
  signWebhookLegacy,
  signWebhookStandard,
  verifyWebhookSignature,
} from '../webhookSignature'

const SECRET = 'whsec_' + Buffer.from('0123456789abcdef0123456789abcdef').toString('base64url')
const DELIVERY_ID = 'delivery-01HZX-abc_123'
const BODY = '{"action":"opened","pull_request":{"number":42}}'
const NOW = Date.parse('2026-12-13T10:00:00.000Z')
const TS = String(Math.floor(NOW / 1000))

function standardHeader(): string {
  return `v1,${signWebhookStandard(SECRET, DELIVERY_ID, TS, BODY)}`
}

function verify(overrides: Partial<Parameters<typeof verifyWebhookSignature>[0]> = {}): boolean {
  return verifyWebhookSignature({
    secret: SECRET,
    deliveryId: DELIVERY_ID,
    timestamp: TS,
    body: BODY,
    signatureHeader: standardHeader(),
    nowMs: NOW,
    ...overrides,
  })
}

describe('verifyWebhookSignature', () => {
  it('accepts a Standard Webhooks v1 signature', () => {
    expect(verify()).toBe(true)
  })

  it('accepts a legacy sha256= signature', () => {
    const header = `sha256=${signWebhookLegacy(SECRET, TS, DELIVERY_ID, BODY)}`
    expect(verify({ signatureHeader: header })).toBe(true)
  })

  it('accepts when a valid signature is one of several space separated tokens', () => {
    const header = `v1,${Buffer.from('bogus').toString('base64')} ${standardHeader()}`
    expect(verify({ signatureHeader: header })).toBe(true)
  })

  it('rejects a signature computed for a different body', () => {
    const header = `v1,${signWebhookStandard(SECRET, DELIVERY_ID, TS, '{"action":"closed"}')}`
    expect(verify({ signatureHeader: header })).toBe(false)
  })

  it('rejects a signature computed with a different secret', () => {
    const other = 'whsec_' + Buffer.from('ffffffffffffffffffffffffffffffff').toString('base64url')
    const header = `v1,${signWebhookStandard(other, DELIVERY_ID, TS, BODY)}`
    expect(verify({ signatureHeader: header })).toBe(false)
  })

  it('rejects timestamps outside the five minute window', () => {
    const stale = String(Math.floor(NOW / 1000) - 301)
    const header = `v1,${signWebhookStandard(SECRET, DELIVERY_ID, stale, BODY)}`
    expect(verify({ timestamp: stale, signatureHeader: header })).toBe(false)

    const future = String(Math.floor(NOW / 1000) + 301)
    const futureHeader = `v1,${signWebhookStandard(SECRET, DELIVERY_ID, future, BODY)}`
    expect(verify({ timestamp: future, signatureHeader: futureHeader })).toBe(false)
  })

  it('accepts a millisecond timestamp', () => {
    const header = `v1,${signWebhookStandard(SECRET, DELIVERY_ID, String(NOW), BODY)}`
    expect(verify({ timestamp: String(NOW), signatureHeader: header })).toBe(true)
  })

  it('rejects malformed headers and missing versions', () => {
    expect(verify({ signatureHeader: '' })).toBe(false)
    expect(verify({ signatureHeader: 'deadbeef' })).toBe(false)
    expect(verify({ signatureHeader: 'sha256=not-hex' })).toBe(false)
  })

  it('rejects a malformed delivery id', () => {
    expect(verify({ deliveryId: 'bad id with space' })).toBe(false)
    expect(verify({ deliveryId: '' })).toBe(false)
  })
})

describe('isWebhookDeliveryId', () => {
  it('accepts URL-safe delivery ids and rejects everything else', () => {
    expect(isWebhookDeliveryId('delivery-01HZX_abc.123:9')).toBe(true)
    expect(isWebhookDeliveryId('x'.repeat(128))).toBe(true)
    expect(isWebhookDeliveryId('x'.repeat(129))).toBe(false)
    expect(isWebhookDeliveryId('has space')).toBe(false)
    expect(isWebhookDeliveryId('中文')).toBe(false)
    expect(isWebhookDeliveryId('')).toBe(false)
  })
})
