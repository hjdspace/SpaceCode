/**
 * i18n 完整性测试（PA-26 #155）：确保所有 TeamErrorCode 都有对应的 zh-CN 与 en-US 文案。
 *
 * 测试 seam：electron/team/errors.ts 的 TEAM_ERROR_CODES（权威来源）
 * 对比 src/i18n/locales/zh-CN/team.ts 与 en-US/team.ts 的 errors 对象。
 */
import { describe, it, expect } from 'vitest'
import { TEAM_ERROR_CODES } from '@electron/team/errors'
import zhCnErrors from '@/i18n/locales/zh-CN/team'
import enUsErrors from '@/i18n/locales/en-US/team'

const zhErrors = zhCnErrors.errors as Record<string, string>
const enErrors = enUsErrors.errors as Record<string, string>

describe('team error i18n completeness', () => {
  it('every TeamErrorCode has a zh-CN message', () => {
    const missing: string[] = []
    for (const code of TEAM_ERROR_CODES) {
      if (!(code in zhErrors) || typeof zhErrors[code] !== 'string' || zhErrors[code] === '') {
        missing.push(code)
      }
    }
    expect(missing).toEqual([])
  })

  it('every TeamErrorCode has an en-US message', () => {
    const missing: string[] = []
    for (const code of TEAM_ERROR_CODES) {
      if (!(code in enErrors) || typeof enErrors[code] !== 'string' || enErrors[code] === '') {
        missing.push(code)
      }
    }
    expect(missing).toEqual([])
  })

  it('zh-CN and en-US have the same error keys', () => {
    const zhKeys = new Set(Object.keys(zhErrors))
    const enKeys = new Set(Object.keys(enErrors))
    const onlyInZh = [...zhKeys].filter((k) => !enKeys.has(k))
    const onlyInEn = [...enKeys].filter((k) => !zhKeys.has(k))
    expect(onlyInZh).toEqual([])
    expect(onlyInEn).toEqual([])
  })
})
