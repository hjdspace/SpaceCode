// @vitest-environment node
/**
 * 本地脚本凭据文件（#168）：目录 0700、文件 0600、每次启动换新 token。
 *
 * 文件形状照 OpenBot 的 `<userData>/automation/{url,token,headers}`：
 * url 是 loopback 基址，token 只出现在请求头里，headers 是给 curl 用的一行 JSON。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  automationCredentialDir,
  readAutomationCredentials,
  removeAutomationCredentials,
  writeAutomationCredentials,
} from '../credentials'

const tempDirs: string[] = []

function makeUserData(): string {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-automation-credentials-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const onWindows = process.platform === 'win32'

describe('automation credentials', () => {
  it('写入 url / token / headers 三个文件，并回读同一份凭据', () => {
    const userDataDir = makeUserData()
    const credentials = writeAutomationCredentials({
      userDataDir,
      url: 'http://127.0.0.1:43111',
      token: 'tok-abc',
    })

    const dir = automationCredentialDir(userDataDir)
    expect(dir).toBe(join(userDataDir, 'automation'))
    expect(readFileSync(join(dir, 'url'), 'utf8')).toBe('http://127.0.0.1:43111')
    expect(readFileSync(join(dir, 'token'), 'utf8')).toBe('tok-abc')
    const headers = JSON.parse(readFileSync(join(dir, 'headers'), 'utf8')) as Record<string, string>
    expect(headers.Authorization).toBe('Bearer tok-abc')

    const read = readAutomationCredentials(userDataDir)
    expect(read).toEqual(credentials)
    expect(read?.headers.Authorization).toBe('Bearer tok-abc')
  })

  it('目录 0700、文件 0600（POSIX；Windows 不校验 mode）', () => {
    const userDataDir = makeUserData()
    writeAutomationCredentials({ userDataDir, url: 'http://127.0.0.1:1', token: 't' })
    if (onWindows) return
    const dir = automationCredentialDir(userDataDir)
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    for (const name of ['url', 'token', 'headers']) {
      expect(statSync(join(dir, name)).mode & 0o777).toBe(0o600)
    }
  })

  it('凭据不存在时读取返回 null（不抛异常）', () => {
    const userDataDir = makeUserData()
    expect(readAutomationCredentials(userDataDir)).toBeNull()
  })

  it('删除凭据会清掉整个目录（关闭最后一个开关 / 应用退出）', () => {
    const userDataDir = makeUserData()
    writeAutomationCredentials({ userDataDir, url: 'http://127.0.0.1:2', token: 't' })
    const dir = automationCredentialDir(userDataDir)
    expect(existsSync(dir)).toBe(true)

    removeAutomationCredentials(userDataDir)
    expect(existsSync(dir)).toBe(false)
    expect(readAutomationCredentials(userDataDir)).toBeNull()

    // 幂等：目录已经不存在时也不抛
    expect(() => removeAutomationCredentials(userDataDir)).not.toThrow()
  })
})
