/**
 * 本地脚本凭据文件（#168）。
 *
 * 形态照 OpenBot `src/main/automation-server.ts` 的凭据落盘：
 * `<userData>/automation/{url,token,headers}`，目录 0700、文件 0600；
 * 每次服务器启动换新 token，关闭最后一个开关或应用退出时删除整个目录。
 *
 * token 只写文件与请求头，不写日志、不进 argv。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'

export const AUTOMATION_DIR = 'automation'

export interface AutomationCredentials {
  url: string
  token: string
  headers: Record<string, string>
}

export function automationCredentialDir(userDataDir: string): string {
  return join(userDataDir, AUTOMATION_DIR)
}

function writePrivateFile(path: string, content: string): void {
  writeFileSync(path, content, { encoding: 'utf8', mode: 0o600 })
  // Windows 上 mode 只在创建时生效，显式再 chmod 一次把已有文件的位也收掉。
  try {
    chmodSync(path, 0o600)
  } catch {
    // 某些文件系统不支持 chmod：权限尽力而为，不阻断自动化启动。
  }
}

export function writeAutomationCredentials(input: {
  userDataDir: string
  url: string
  token: string
}): AutomationCredentials {
  const dir = automationCredentialDir(input.userDataDir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    chmodSync(dir, 0o700)
  } catch {
    // 同上：权限尽力而为。
  }

  const headers = { Authorization: `Bearer ${input.token}` }
  writePrivateFile(join(dir, 'url'), input.url)
  writePrivateFile(join(dir, 'token'), input.token)
  writePrivateFile(join(dir, 'headers'), JSON.stringify(headers))
  return { url: input.url, token: input.token, headers }
}

/** 读取凭据；任一文件缺失或损坏都返回 null（调用方据此当作未开启）。 */
export function readAutomationCredentials(userDataDir: string): AutomationCredentials | null {
  const dir = automationCredentialDir(userDataDir)
  const urlPath = join(dir, 'url')
  const tokenPath = join(dir, 'token')
  if (!existsSync(urlPath) || !existsSync(tokenPath)) return null
  try {
    const url = readFileSync(urlPath, 'utf8').trim()
    const token = readFileSync(tokenPath, 'utf8').trim()
    if (url.length === 0 || token.length === 0) return null
    const headers = { Authorization: `Bearer ${token}` }
    return { url, token, headers }
  } catch {
    return null
  }
}

/** 删除凭据目录；不存在时静默返回（幂等）。 */
export function removeAutomationCredentials(userDataDir: string): void {
  rmSync(automationCredentialDir(userDataDir), { recursive: true, force: true })
}
