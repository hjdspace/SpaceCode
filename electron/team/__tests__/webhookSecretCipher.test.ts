// @vitest-environment node
/**
 * Webhook secret 加密存储测试（#169）。
 *
 * 通过 mock Electron `safeStorage` 跨过真实模块的接缝：
 * - 可用时加密后落库、能解回明文；
 * - 不可用时 **拒绝** seal（不退回 base64 明文）；
 * - 无法识别 / 解密失败的密文返回空串（事件服务据此回 503）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const H = vi.hoisted(() => ({
  available: true,
}))

vi.mock('electron', () => ({
  safeStorage: {
    isEncryptionAvailable: () => H.available,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (blob: Buffer) => {
      const text = blob.toString('utf8')
      if (!text.startsWith('enc:')) throw new Error('not encrypted by the fake')
      return text.slice('enc:'.length)
    },
  },
}))

import { createSafeStorageWebhookCipher } from '../webhookSecretCipher'

beforeEach(() => {
  H.available = true
})

describe('safeStorage webhook cipher', () => {
  it('seals to an opaque blob and unseals back to the secret', () => {
    const cipher = createSafeStorageWebhookCipher()
    const sealed = cipher.seal('whsec_secret')

    expect(sealed.startsWith('safe:')).toBe(true)
    expect(sealed).not.toContain('whsec_secret')
    expect(cipher.unseal(sealed)).toBe('whsec_secret')
  })

  it('refuses to seal when encryption is unavailable', () => {
    H.available = false
    const cipher = createSafeStorageWebhookCipher()

    expect(() => cipher.seal('whsec_secret')).toThrow()
  })

  it('returns an empty string for unknown or undecryptable blobs', () => {
    const cipher = createSafeStorageWebhookCipher()

    expect(cipher.unseal('plain:d2hfc2VjcmV0')).toBe('')
    expect(cipher.unseal(`safe:${Buffer.from('garbage').toString('base64')}`)).toBe('')
  })
})
