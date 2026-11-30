import { EventEmitter } from 'events'
import { spawn, execFile } from 'child_process'
import type { IncomingMessage } from 'http'
import { app } from 'electron'
import * as path from 'path'
import * as fs from 'fs'
import * as os from 'os'
import * as https from 'https'
import { createWriteStream, existsSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'fs'
import { info, warn, debug } from '../infra/logger'
import { GITHUB_MIRROR_PREFIXES } from '@/shared/githubMirrorPrefixes'

const RTK_GITHUB_REPO = 'rtk-ai/rtk'
const RTK_API_URL = `https://api.github.com/repos/${RTK_GITHUB_REPO}/releases/latest`
const DOWNLOAD_TIMEOUT_MS = 120_000

/** 直接下载的连接超时时间（ms），超时后自动切换镜像 */
const DIRECT_CONNECT_TIMEOUT_MS = 15_000

/**
 * 是否在 SSL 证书验证失败时降级为忽略证书。
 *
 * 企业代理 / 杀毒软件通常会做 SSL 中间人检查（替换证书链），
 * 而 Node.js 的 https 模块使用内置 CA 而非系统证书库，
 * 导致 `unable to verify the first certificate` 错误。
 * 首次请求失败后自动降级，确保 RTK 二进制可正常下载。
 */
let sslFallbackEnabled = false

export interface RtkGainStats {
  totalCommands?: number
  totalSavedTokens?: number
  totalSavedUsd?: number
  saveRate?: number
  daily?: Array<{ date: string; commands: number; savedTokens: number }>
  weekly?: Array<{ weekStart: string; weekEnd: string; commands: number; savedTokens: number }>
  monthly?: Array<{ month: string; commands: number; savedTokens: number }>
  byCommand?: Record<string, { commands: number; savedTokens: number }>
}

/**
 * `rtk gain --format json` 的 wire 载荷。字段跨版本会缺失或改名（snake_case 与
 * camelCase 并存），解析侧全部按可选处理；格式说明见 parseGainStats。
 */
interface RtkStatsRow {
  date?: string
  week_start?: string
  week_end?: string
  month?: string
  commands?: number
  saved_tokens?: number
  savedTokens?: number
}

interface RtkStatsPayload {
  total_commands?: number
  total_tokens?: number
  total_saved_tokens?: number
  tokens_saved?: number
  total_saved_usd?: number
  usd_saved?: number
  save_rate?: number
  daily?: RtkStatsRow[]
  weekly?: RtkStatsRow[]
  monthly?: RtkStatsRow[]
  by_command?: RtkGainStats['byCommand']
  summary?: {
    total_commands?: number
    total_input?: number
    total_saved?: number
    total_saved_tokens?: number
    total_saved_usd?: number
    avg_savings_pct?: number
    daily?: RtkStatsRow[]
    weekly?: RtkStatsRow[]
    monthly?: RtkStatsRow[]
  }
}

export interface RtkStatus {
  binaryInstalled: boolean
  version: string | null
  hookInstalled: boolean
  platform: NodeJS.Platform
  binaryPath: string
  isWindows: boolean
}

export interface RtkUpdateInfo {
  current: string | null
  latest: string
  hasUpdate: boolean
}

export interface DownloadProgress {
  downloaded: number
  total: number
  percent: number
}

/**
 * RTK (Rust Token Killer) 管理器
 *
 * 负责 RTK 二进制文件的下载、安装、版本检测、Hook 注入/卸载以及 token 节省统计获取。
 *
 * 工作方式：
 * - 二进制存储在 app.getPath('userData')/rtk/rtk[.exe]
 * - 通过 GitHub Releases 下载对应平台的预编译二进制（支持国内镜像加速）
 * - 使用 `rtk init -g --auto-patch` 安装 PreToolUse Hook 到全局 ~/.claude/settings.json
 * - 使用 `rtk init -g --uninstall` 卸载 Hook
 * - 支持 Windows / macOS / Linux，RTK 会根据平台自动生成对应的 Hook 配置
 *   （Windows 使用 PowerShell，macOS/Linux 使用 Bash）
 */
class RtkManager extends EventEmitter {
  private binaryDir: string
  private binaryName: string

  constructor() {
    super()
    this.binaryDir = path.join(app.getPath('userData'), 'rtk')
    this.binaryName = process.platform === 'win32' ? 'rtk.exe' : 'rtk'
  }

  /** RTK 二进制所在目录 */
  getBinaryDir(): string {
    return this.binaryDir
  }

  /** RTK 二进制完整路径 */
  getBinaryPath(): string {
    return path.join(this.binaryDir, this.binaryName)
  }

  /** 二进制是否已存在 */
  isBinaryInstalled(): boolean {
    return existsSync(this.getBinaryPath())
  }

  /**
   * 确保二进制已安装，若缺失则自动下载
   * @returns 二进制路径
   */
  async ensureBinary(): Promise<string> {
    if (this.isBinaryInstalled()) {
      return this.getBinaryPath()
    }
    await this.downloadBinary()
    return this.getBinaryPath()
  }

  /**
   * 从 GitHub Releases 下载对应平台的 RTK 二进制
   */
  async downloadBinary(): Promise<void> {
    info('RtkManager', 'Starting RTK binary download')

    const releaseInfo = await this.fetchLatestRelease()
    const assetName = this.getAssetName()
    const asset = releaseInfo.assets?.find((a: { name: string; browser_download_url: string }) => a.name === assetName)
    if (!asset) {
      throw new Error(`No matching release asset found for platform: ${assetName}`)
    }

    const downloadUrl = asset.browser_download_url
    const version = releaseInfo.tag_name as string
    info('RtkManager', `Downloading RTK ${version}`, { url: downloadUrl, asset: assetName })

    // 准备目录
    mkdirSync(this.binaryDir, { recursive: true })

    // 下载压缩包到临时文件
    const archiveExt = assetName.endsWith('.zip') ? '.zip' : '.tar.gz'
    const archivePath = path.join(this.binaryDir, `rtk-download-${Date.now()}${archiveExt}`)

    try {
      await this.downloadWithFallback(downloadUrl, archivePath, (progress) => {
        this.emit('downloadProgress', progress)
      })

      // 解压
      await this.extractArchive(archivePath, this.binaryDir)

      // 验证二进制存在
      const binaryPath = this.getBinaryPath()
      if (!existsSync(binaryPath)) {
        // 有时解压出来在子目录中，尝试查找
        const found = this.findBinaryInDir(this.binaryDir)
        if (found) {
          // 移动到正确位置
          fs.renameSync(found, binaryPath)
        } else {
          throw new Error('RTK binary not found after extraction')
        }
      }

      // 设置可执行权限（非 Windows）
      if (process.platform !== 'win32') {
        fs.chmodSync(binaryPath, 0o755)
      }

      // 记录版本信息
      writeFileSync(
        path.join(this.binaryDir, 'version.json'),
        JSON.stringify({ version, installedAt: new Date().toISOString() }, null, 2),
        'utf8',
      )

      info('RtkManager', `RTK binary downloaded successfully`, { version, path: binaryPath })
    } finally {
      // 清理临时压缩包
      try { rmSync(archivePath, { force: true }) } catch {}
    }
  }

  /**
   * 获取当前安装的 RTK 版本
   */
  async getVersion(): Promise<string | null> {
    if (!this.isBinaryInstalled()) {
      return null
    }

    // 优先从 version.json 读取（避免每次启动子进程）
    const versionFile = path.join(this.binaryDir, 'version.json')
    if (existsSync(versionFile)) {
      try {
        const data = JSON.parse(readFileSync(versionFile, 'utf8'))
        return data.version as string
      } catch {}
    }

    // 回退到 rtk --version
    return this.execRtk(['--version'])
      .then((output) => {
        // 输出格式: "rtk 0.28.2"
        const match = output.match(/rtk\s+v?([\d.]+)/i)
        return match ? match[1] : output.trim()
      })
      .catch(() => null)
  }

  /**
   * 安装 RTK Hook 到全局 Claude Code 配置
   * 使用 `rtk init -g --auto-patch` 非交互式安装
   */
  async install(): Promise<void> {
    await this.ensureBinary()
    info('RtkManager', 'Installing RTK hook (rtk init -g --auto-patch)')
    const output = await this.execRtk(['init', '-g', '--auto-patch'], { timeout: 30_000 })
    info('RtkManager', 'RTK hook installed', { output: output.slice(0, 500) })

    // 验证安装结果
    const installed = await this.isHookInstalled()
    if (!installed) {
      warn('RtkManager', 'RTK hook not detected after install — verifying via settings.json')
    }
  }

  /**
   * 卸载 RTK Hook
   * 使用 `rtk init -g --uninstall`
   */
  async uninstall(): Promise<void> {
    if (!this.isBinaryInstalled()) {
      return
    }
    info('RtkManager', 'Uninstalling RTK hook (rtk init -g --uninstall)')
    try {
      const output = await this.execRtk(['init', '-g', '--uninstall'], { timeout: 30_000 })
      info('RtkManager', 'RTK hook uninstalled', { output: output.slice(0, 500) })
    } catch (err) {
      warn('RtkManager', 'Failed to uninstall RTK hook', { error: String(err) })
    }
  }

  /**
   * 检查 Hook 是否已安装。
   *
   * 优先尝试 `rtk init --show`；若该命令不可用或结果不确定，
   * 回退到直接检查 `~/.claude/settings.json` 中是否包含 RTK 相关的 hook 条目。
   */
  async isHookInstalled(): Promise<boolean> {
    if (!this.isBinaryInstalled()) {
      return false
    }

    // 方法 1：尝试 rtk init --show
    // RTK --show 输出多行状态，其中 Hook 行和 settings.json 行是关键判断依据。
    // 格式: [ok] Hook: ... / [--] Hook: not installed
    // 注意：不能简单匹配 "not found" 因为 OpenCode/Cursor 等可选组件也会输出 "not found"。
    try {
      const output = await this.execRtk(['init', '--show'], { timeout: 10_000 })
      const hookLine = output.split('\n').find(l => /hook/i.test(l) && /rtk/i.test(l))
      if (hookLine) {
        // Hook 行存在且标记为 [ok] 或 [warn]（非 [--] / not installed）
        const isInstalled = /\[ok\]|\[warn\]/i.test(hookLine) && !/not installed/i.test(hookLine)
        if (isInstalled) {
          return true
        }
        debug('RtkManager', 'rtk init --show indicates hook not installed', { hookLine: hookLine.slice(0, 200) })
      } else {
        // 没有找到 Hook 行，检查 settings.json 行
        const settingsLine = output.split('\n').find(l => /settings\.json/i.test(l))
        if (settingsLine && /\[ok\]/i.test(settingsLine)) {
          return true
        }
      }
    } catch (err) {
      debug('RtkManager', 'rtk init --show failed, falling back to settings.json check', { error: String(err) })
    }

    // 方法 2：直接检查 ~/.claude/settings.json 中的 hooks
    return this.checkHookInSettings()
  }

  /**
   * 检查 ~/.claude/settings.json 中是否包含 RTK 相关的 Hook 配置。
   *
   * RTK 通过 `rtk init -g --auto-patch` 将 PreToolUse Hook 写入全局 settings.json，
   * 因此直接检查该文件是最可靠的判断方式。
   */
  private checkHookInSettings(): boolean {
    try {
      const settingsPath = path.join(os.homedir(), '.claude', 'settings.json')
      if (!fs.existsSync(settingsPath)) {
        return false
      }
      const raw = fs.readFileSync(settingsPath, 'utf8')
      const settings = JSON.parse(raw)
      if (!settings.hooks || typeof settings.hooks !== 'object') {
        return false
      }

      // 递归搜索 hooks 对象，查找包含 "rtk" 的命令字符串
      const hasRtkHook = (obj: unknown): boolean => {
        if (typeof obj === 'string') {
          return obj.toLowerCase().includes('rtk')
        }
        if (Array.isArray(obj)) {
          return obj.some(hasRtkHook)
        }
        if (obj && typeof obj === 'object') {
          return Object.values(obj).some(hasRtkHook)
        }
        return false
      }

      const found = hasRtkHook(settings.hooks)
      debug('RtkManager', `settings.json hook check: ${found ? 'RTK hook found' : 'RTK hook not found'}`)
      return found
    } catch (err) {
      debug('RtkManager', 'Failed to check settings.json for RTK hook', { error: String(err) })
      return false
    }
  }

  /**
   * 获取完整状态
   */
  async getStatus(): Promise<RtkStatus> {
    const [version, hookInstalled] = await Promise.all([
      this.getVersion(),
      this.isHookInstalled(),
    ])

    return {
      binaryInstalled: this.isBinaryInstalled(),
      version,
      hookInstalled,
      platform: process.platform,
      binaryPath: this.getBinaryPath(),
      isWindows: process.platform === 'win32',
    }
  }

  /**
   * 获取 token 节省统计
   * 使用 `rtk gain --all --format json`
   */
  async getGainStats(): Promise<RtkGainStats | null> {
    if (!this.isBinaryInstalled()) {
      return null
    }
    try {
      const output = await this.execRtk(['gain', '--all', '--format', 'json'], { timeout: 15_000 })
      const data = JSON.parse(output)
      return this.parseGainStats(data)
    } catch (err) {
      debug('RtkManager', 'Failed to get gain stats', { error: String(err) })
      return null
    }
  }

  /**
   * 检查是否有新版本
   */
  async checkUpdate(): Promise<RtkUpdateInfo | null> {
    const current = await this.getVersion()
    let latest: string
    try {
      const release = await this.fetchLatestRelease()
      latest = release.tag_name as string
    } catch {
      return null
    }

    return {
      current,
      latest,
      hasUpdate: current !== latest,
    }
  }

  /**
   * 删除已安装的二进制文件
   */
  removeBinary(): void {
    try {
      rmSync(this.binaryDir, { recursive: true, force: true })
      info('RtkManager', 'RTK binary removed')
    } catch (err) {
      warn('RtkManager', 'Failed to remove RTK binary', { error: String(err) })
    }
  }

  // ── 私有方法 ──

  /**
   * 根据当前平台获取对应的 Release Asset 名称
   */
  private getAssetName(): string {
    const platform = process.platform
    const arch = process.arch

    if (platform === 'win32' && arch === 'x64') {
      return 'rtk-x86_64-pc-windows-msvc.zip'
    }
    if (platform === 'darwin' && arch === 'arm64') {
      return 'rtk-aarch64-apple-darwin.tar.gz'
    }
    if (platform === 'darwin' && arch === 'x64') {
      return 'rtk-x86_64-apple-darwin.tar.gz'
    }
    if (platform === 'linux' && arch === 'x64') {
      return 'rtk-x86_64-unknown-linux-musl.tar.gz'
    }
    if (platform === 'linux' && arch === 'arm64') {
      return 'rtk-aarch64-unknown-linux-gnu.tar.gz'
    }

    throw new Error(`Unsupported platform: ${platform}-${arch}`)
  }

  /**
   * 从 GitHub API 获取最新 Release 信息
   * 先直连 GitHub API，失败后自动尝试国内镜像。
   */
  private async fetchLatestRelease(): Promise<any> {
    // 直连 GitHub API
    try {
      return await this.httpsGetJson(RTK_API_URL)
    } catch (directErr) {
      warn('RtkManager', 'Direct GitHub API failed, trying mirrors', { error: String(directErr) })
    }
    // 依次尝试镜像
    for (const mirror of GITHUB_MIRROR_PREFIXES) {
      try {
        const mirroredUrl = mirror + RTK_API_URL
        info('RtkManager', `Trying GitHub API mirror: ${mirror}`)
        return await this.httpsGetJson(mirroredUrl)
      } catch (mirrorErr) {
        warn('RtkManager', `Mirror ${mirror} failed`, { error: String(mirrorErr) })
      }
    }
    throw new Error('All GitHub API sources failed (direct + mirrors)')
  }

  /**
   * 发起 HTTPS GET 请求并解析 JSON 响应。
   *
   * 先尝试正常 TLS 验证；若失败且尚未降级，则启用 `rejectUnauthorized: false` 重试。
   * 支持自动跟随 301/302 重定向。
   */
  private httpsGetJson(url: string, redirects = 0): Promise<any> {
    return new Promise((resolve, reject) => {
      const doRequest = (requestUrl: string, allowInsecure: boolean) => {
        const options: https.RequestOptions = {
          headers: {
            'User-Agent': 'SpaceCode-Desktop',
            'Accept': 'application/vnd.github+json',
          },
          rejectUnauthorized: !allowInsecure,
        }
        const req = https.get(requestUrl, options, (res) => {
          if ((res.statusCode === 301 || res.statusCode === 302) && redirects < 5) {
            const location = res.headers.location
            res.resume() // 释放响应
            if (location) {
              resolve(this.httpsGetJson(location, redirects + 1))
              return
            }
          }
          if (res.statusCode !== 200) {
            res.resume()
            reject(new Error(`GitHub API returned status ${res.statusCode}`))
            return
          }
          let data = ''
          res.on('data', (chunk) => { data += chunk })
          res.on('end', () => {
            try { resolve(JSON.parse(data)) } catch { reject(new Error('Failed to parse release JSON')) }
          })
        })
        req.on('error', (err) => {
          // SSL 证书验证失败 → 降级重试
          if (!allowInsecure && this.isSslError(err) && !sslFallbackEnabled) {
            sslFallbackEnabled = true
            warn('RtkManager', 'SSL certificate verification failed, retrying with insecure mode', { error: err.message })
            doRequest(requestUrl, true)
            return
          }
          reject(err)
        })
        req.setTimeout(15_000, () => {
          req.destroy()
          reject(new Error('GitHub API request timed out'))
        })
      }
      doRequest(url, sslFallbackEnabled)
    })
  }

  /**
   * 下载文件到指定路径，支持进度回调。
   *
   * 先尝试正常 TLS 验证；若失败且尚未降级，则启用 `rejectUnauthorized: false` 重试。
   * 支持连接超时：若在 `connectTimeoutMs` 内未收到响应头，自动中止请求。
   */
  private downloadFile(url: string, destPath: string, onProgress?: (progress: DownloadProgress) => void, redirects = 0, connectTimeoutMs?: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const doDownload = (downloadUrl: string, allowInsecure: boolean) => {
        const file = createWriteStream(destPath)
        const options: https.RequestOptions = {
          headers: { 'User-Agent': 'SpaceCode-Desktop' },
          rejectUnauthorized: !allowInsecure,
        }

        let responseStarted = false
        let settled = false
        let connectTimer: NodeJS.Timeout | null = null

        const cleanup = () => {
          if (connectTimer) { clearTimeout(connectTimer); connectTimer = null }
        }

        const safeClose = () => {
          try { file.close() } catch {}
        }

        const safeReject = (err: Error) => {
          if (settled) return
          settled = true
          cleanup()
          safeClose()
          try { rmSync(destPath, { force: true }) } catch {}
          reject(err)
        }

        const handleResponse = (res: IncomingMessage) => {
          responseStarted = true
          cleanup()
          if ((res.statusCode === 301 || res.statusCode === 302) && redirects < 5) {
            settled = true
            safeClose()
            try { rmSync(destPath, { force: true }) } catch {}
            const location = res.headers.location
            if (location) {
              resolve(this.downloadFile(location, destPath, onProgress, redirects + 1))
              return
            }
          }
          if (res.statusCode !== 200) {
            safeReject(new Error(`Download failed with status ${res.statusCode}`))
            return
          }

          const total = parseInt(String(res.headers['content-length'] || '0'), 10)
          let downloaded = 0

          res.on('data', (chunk: Buffer) => {
            downloaded += chunk.length
            if (onProgress && total > 0) {
              onProgress({
                downloaded,
                total,
                percent: Math.round((downloaded / total) * 100),
              })
            }
          })

          res.pipe(file)
          file.on('finish', () => {
            if (settled) return
            settled = true
            safeClose()
            resolve()
          })
          file.on('error', (err) => {
            safeReject(err)
          })
        }

        const req = https.get(downloadUrl, options, handleResponse)

        // 连接超时：若指定了 connectTimeoutMs 且在响应开始前超时，则中止请求
        if (connectTimeoutMs && connectTimeoutMs > 0) {
          connectTimer = setTimeout(() => {
            if (!responseStarted) {
              req.destroy()
              safeReject(new Error('Connection timed out'))
            }
          }, connectTimeoutMs)
        }

        req.on('error', (err) => {
          // SSL 证书验证失败 → 降级重试
          if (!allowInsecure && this.isSslError(err) && !sslFallbackEnabled && !settled) {
            sslFallbackEnabled = true
            warn('RtkManager', 'SSL certificate verification failed during download, retrying with insecure mode', { error: err.message })
            cleanup()
            safeClose()
            try { rmSync(destPath, { force: true }) } catch {}
            doDownload(downloadUrl, true)
            return
          }
          safeReject(err)
        })
        req.setTimeout(DOWNLOAD_TIMEOUT_MS, () => {
          req.destroy()
          safeReject(new Error('Download timed out'))
        })
      }
      doDownload(url, sslFallbackEnabled)
    })
  }

  /**
   * 带镜像回退的文件下载：先直连 GitHub，失败/超时后依次尝试国内镜像。
   */
  private async downloadWithFallback(url: string, destPath: string, onProgress?: (progress: DownloadProgress) => void): Promise<void> {
    // 直连 GitHub（短连接超时，快速失败后切换镜像）
    try {
      await this.downloadFile(url, destPath, onProgress, 0, DIRECT_CONNECT_TIMEOUT_MS)
      return
    } catch (directErr) {
      warn('RtkManager', 'Direct download failed, trying mirrors', { error: String(directErr) })
      try { rmSync(destPath, { force: true }) } catch {}
    }

    // 依次尝试镜像
    for (const mirror of GITHUB_MIRROR_PREFIXES) {
      try {
        const mirroredUrl = mirror + url
        info('RtkManager', `Trying download mirror: ${mirror}`)
        // 镜像使用更长的连接超时
        await this.downloadFile(mirroredUrl, destPath, onProgress, 0, 30_000)
        return
      } catch (mirrorErr) {
        warn('RtkManager', `Mirror ${mirror} failed`, { error: String(mirrorErr) })
        try { rmSync(destPath, { force: true }) } catch {}
      }
    }

    throw new Error('All download sources failed (direct + mirrors)')
  }

  /**
   * 判断错误是否为 SSL 证书验证相关
   */
  private isSslError(err: Error): boolean {
    const msg = err.message.toLowerCase()
    return msg.includes('unable to verify') ||
      msg.includes('certificate') ||
      msg.includes('self-signed') ||
      msg.includes('cert') ||
      err.message.includes('CERT_')
  }

  /**
   * 解压压缩包
   */
  private async extractArchive(archivePath: string, destDir: string): Promise<void> {
    const isZip = archivePath.endsWith('.zip')
    const isTarGz = archivePath.endsWith('.tar.gz') || archivePath.endsWith('.tgz')

    if (!isZip && !isTarGz) {
      throw new Error(`Unknown archive format: ${archivePath}`)
    }

    if (isZip) {
      // Windows 使用 PowerShell 解压 zip
      // 其他平台也尝试使用系统 unzip 或 tar
      await this.extractZip(archivePath, destDir)
    } else {
      // tar.gz 使用系统 tar
      await this.extractTarGz(archivePath, destDir)
    }
  }

  private extractZip(archivePath: string, destDir: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (process.platform === 'win32') {
        // 使用 PowerShell Expand-Archive
        const psCommand = `Expand-Archive -Path "${archivePath}" -DestinationPath "${destDir}" -Force`
        const child = spawn('powershell.exe', ['-NoProfile', '-Command', psCommand], { windowsHide: true })
        let stderr = ''
        child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
        child.on('exit', (code) => {
          if (code === 0) resolve()
          else reject(new Error(`PowerShell Expand-Archive failed: ${stderr}`))
        })
        child.on('error', reject)
      } else {
        // 使用 unzip 或 tar
        const child = spawn('tar', ['xf', archivePath, '-C', destDir], { windowsHide: true })
        let stderr = ''
        child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
        child.on('exit', (code) => {
          if (code === 0) resolve()
          else reject(new Error(`tar extract failed: ${stderr}`))
        })
        child.on('error', reject)
      }
    })
  }

  private extractTarGz(archivePath: string, destDir: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn('tar', ['xzf', archivePath, '-C', destDir], { windowsHide: true })
      let stderr = ''
      child.stderr?.on('data', (d: Buffer) => { stderr += d.toString() })
      child.on('exit', (code) => {
        if (code === 0) resolve()
        else reject(new Error(`tar xzf failed: ${stderr}`))
      })
      child.on('error', reject)
    })
  }

  /**
   * 在目录中查找 rtk 二进制文件
   */
  private findBinaryInDir(dir: string): string | null {
    const targetName = this.binaryName
    const targetNameLower = targetName.toLowerCase()

    const search = (d: string): string | null => {
      let entries: fs.Dirent[]
      try {
        entries = fs.readdirSync(d, { withFileTypes: true })
      } catch {
        return null
      }
      for (const entry of entries) {
        const fullPath = path.join(d, entry.name)
        if (entry.isFile() && entry.name.toLowerCase() === targetNameLower) {
          return fullPath
        }
        if (entry.isDirectory()) {
          const found = search(fullPath)
          if (found) return found
        }
      }
      return null
    }

    return search(dir)
  }

  /**
   * 执行 RTK 命令
   */
  private execRtk(args: string[], options?: { timeout?: number }): Promise<string> {
    return new Promise((resolve, reject) => {
      const binaryPath = this.getBinaryPath()
      if (!existsSync(binaryPath)) {
        reject(new Error('RTK binary not found'))
        return
      }

      const timeout = options?.timeout ?? 15_000
      execFile(binaryPath, args, {
        timeout,
        maxBuffer: 1024 * 1024 * 5, // 5MB
        windowsHide: true,
        env: { ...process.env },
      }, (err, stdout, stderr) => {
        if (err) {
          reject(new Error(`RTK command failed: ${err.message} | stderr: ${stderr?.slice(0, 500)}`))
          return
        }
        resolve(stdout.trim())
      })
    })
  }

  /**
   * 解析 rtk gain --all --format json 的输出
   *
   * RTK v0.43+ JSON 格式:
   * {
   *   "summary": { "total_commands", "total_saved", "avg_savings_pct", ... },
   *   "daily":   [{ "date", "commands", "saved_tokens", ... }],
   *   "weekly":  [{ "week_start", "week_end", "commands", "saved_tokens", ... }],
   *   "monthly": [{ "month", "commands", "saved_tokens", ... }]
   * }
   *
   * 旧版扁平格式（兼容）:
   * { "total_commands", "total_saved_tokens", ... }
   */
  private parseGainStats(data: RtkStatsPayload): RtkGainStats {
    const stats: RtkGainStats = {}

    // ── 新格式：summary 嵌套对象 (v0.43+) ──
    const summary = data.summary ?? {}

    // totalCommands
    if (summary.total_commands !== undefined) {
      stats.totalCommands = summary.total_commands
    } else if (data.total_commands !== undefined) {
      stats.totalCommands = data.total_commands // 旧格式兼容
    }

    // totalSavedTokens
    if (summary.total_saved !== undefined) {
      stats.totalSavedTokens = summary.total_saved
    } else if (summary.total_saved_tokens !== undefined) {
      stats.totalSavedTokens = summary.total_saved_tokens
    } else if (data.total_saved_tokens !== undefined) {
      stats.totalSavedTokens = data.total_saved_tokens // 旧格式兼容
    } else if (data.tokens_saved !== undefined) {
      stats.totalSavedTokens = data.tokens_saved
    }

    // totalSavedUsd (RTK 不直接输出 USD 节省，从 token 数估算)
    if (summary.total_saved_usd !== undefined) {
      stats.totalSavedUsd = summary.total_saved_usd
    } else if (data.total_saved_usd !== undefined) {
      stats.totalSavedUsd = data.total_saved_usd
    } else if (data.usd_saved !== undefined) {
      stats.totalSavedUsd = data.usd_saved
    } else if (stats.totalSavedTokens) {
      // 估算: Claude Sonnet ~$3/M input tokens → $0.003/1K tokens
      stats.totalSavedUsd = (stats.totalSavedTokens / 1000) * 0.003
    }

    // saveRate: RTK 输出 avg_savings_pct (0-100 范围的百分比)
    // 前端 formatPercent 期望 0-1 范围的比例值，因此除以 100
    if (summary.avg_savings_pct !== undefined) {
      stats.saveRate = summary.avg_savings_pct / 100
    } else if (data.save_rate !== undefined) {
      stats.saveRate = data.save_rate
    } else if (summary.total_commands && summary.total_saved !== undefined && summary.total_input !== undefined) {
      const totalTokens = summary.total_saved + summary.total_input
      stats.saveRate = totalTokens > 0 ? summary.total_saved / totalTokens : 0
    } else if (data.total_commands && data.total_saved_tokens && data.total_tokens) {
      stats.saveRate = data.total_saved_tokens / (data.total_saved_tokens + data.total_tokens)
    }

    // daily: RTK v0.43+ 使用 saved_tokens (snake_case)，前端期望 savedTokens (camelCase)
    const dailyRaw = data.daily ?? summary.daily
    if (Array.isArray(dailyRaw)) {
      stats.daily = dailyRaw.map((d) => ({
        date: d.date ?? '',
        commands: d.commands ?? 0,
        savedTokens: d.saved_tokens ?? d.savedTokens ?? 0,
      }))
    }

    // weekly
    const weeklyRaw = data.weekly ?? summary.weekly
    if (Array.isArray(weeklyRaw)) {
      stats.weekly = weeklyRaw.map((w) => ({
        weekStart: w.week_start ?? '',
        weekEnd: w.week_end ?? '',
        commands: w.commands ?? 0,
        savedTokens: w.saved_tokens ?? w.savedTokens ?? 0,
      }))
    }

    // monthly
    const monthlyRaw = data.monthly ?? summary.monthly
    if (Array.isArray(monthlyRaw)) {
      stats.monthly = monthlyRaw.map((m) => ({
        month: m.month ?? '',
        commands: m.commands ?? 0,
        savedTokens: m.saved_tokens ?? m.savedTokens ?? 0,
      }))
    }

    // by_command (旧格式兼容)
    if (data.by_command) {
      stats.byCommand = data.by_command
    }

    return stats
  }
}

export const rtkManager = new RtkManager()
