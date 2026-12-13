/**
 * Webhook secret 的加密存储（#169）。
 *
 * 生产用 Electron `safeStorage`（Windows DPAPI / macOS Keychain）加密，
 * 密文落 SQLite；明文只在创建 / 轮换的响应里出现一次，不写日志、不进投影。
 *
 * `safeStorage` 不可用时（部分 Linux / CI）**拒绝**创建或轮换 secret，
 * 不退回可逆的 base64 —— webhook secret 是唯一凭据，明文落库等于没有加密。
 * 测试注入假 cipher，不依赖 Electron 运行时。
 */
import { safeStorage } from 'electron'

export interface WebhookSecretCipher {
  /** 明文 → 可落库的密文串；加密不可用时抛错（调用方映射 unavailable）。 */
  seal(plain: string): string
  /** 密文串 → 明文；无法解密时返回空串（调用方映射 503）。 */
  unseal(blob: string): string
}

const SAFE_PREFIX = 'safe:'

export function createSafeStorageWebhookCipher(): WebhookSecretCipher {
  return {
    seal(plain) {
      if (!safeStorage.isEncryptionAvailable()) {
        throw new Error('safeStorage encryption is not available')
      }
      return `${SAFE_PREFIX}${safeStorage.encryptString(plain).toString('base64')}`
    },
    unseal(blob) {
      try {
        if (blob.startsWith(SAFE_PREFIX)) {
          return safeStorage.decryptString(Buffer.from(blob.slice(SAFE_PREFIX.length), 'base64'))
        }
      } catch {
        return ''
      }
      return ''
    },
  }
}
