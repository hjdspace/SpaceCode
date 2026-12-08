/**
 * Build better-sqlite3 for Linux against the CentOS/RHEL 8 glibc baseline.
 *
 * npm 发布的 better-sqlite3@13 prebuilds/linux-x64.node 是在现代发行版上
 * 编译的，动态依赖 GLIBC_2.34 / GLIBCXX_3.4.29。在 CentOS 8（glibc 2.28）
 * 等旧发行版上，主进程启动团队库时 require 该 .node 会直接失败，应用弹
 * 「团队数据库初始化失败」后退出。这里在 Rocky Linux 8 容器内从源码编译，
 * 并静态链接 libstdc++/libgcc，产物仍写回 prebuilds/linux-x64.node —— 
 * better-sqlite3 的 lib/binding.js 会优先加载它。
 *
 * 与 build-linux-pty.mjs 同一套基线：Docker 保证构建环境与 ABI 可复现。
 * 脚本内置产物校验（glibc / libstdc++ / 内存库冒烟），校验失败即构建失败，
 * 避免再次把不兼容的二进制带进安装包。
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SQLITE3_DIR = join(ROOT, 'node_modules', 'better-sqlite3')
const BUILD_DIR = join(SQLITE3_DIR, 'build')
const BUILD_FILE = join(BUILD_DIR, 'Release', 'better_sqlite3.node')
const PREBUILD_FILE = join(SQLITE3_DIR, 'prebuilds', 'linux-x64.node')
const CACHE_DIR = join(ROOT, '.cache', 'linux-sqlite3')
const CACHE_FILE = join(CACHE_DIR, 'better_sqlite3.node')
const VERSION_FILE = join(CACHE_DIR, '.version')
const BUILD_PROFILE = 'rockylinux8-glibc228-static-cxx-v1'
const DOCKER_NODE_VERSION = '22.18.0'
const DEFAULT_NODEJS_MIRROR = process.env.CI
  ? 'https://nodejs.org/dist'
  : 'https://npmmirror.com/mirrors/node'
const NODEJS_MIRROR = (process.env.NODEJS_MIRROR || DEFAULT_NODEJS_MIRROR).replace(/\/$/, '')
// node-gyp 下载 Node headers 的 base url 与 Node 压缩包镜像不同路径
const NODE_HEADERS_DIST_URL = NODEJS_MIRROR.endsWith('/dist')
  ? `${NODEJS_MIRROR.slice(0, -'/dist'.length)}/download/release`
  : NODEJS_MIRROR

function packageVersion(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8')).version
}

function dockerAvailable() {
  const result = spawnSync('docker', ['--version'], { stdio: 'ignore' })
  return result.status === 0
}

function registry() {
  if (process.env.NPM_REGISTRY) return process.env.NPM_REGISTRY
  try {
    const npmrc = readFileSync(join(ROOT, '.npmrc'), 'utf8')
    const match = npmrc.match(/^registry\s*=\s*(.+)$/m)
    if (match) return match[1].trim()
  } catch {
    // Use the public registry when no project .npmrc is available.
  }
  return 'https://registry.npmjs.org/'
}

function versionMatches(key) {
  try {
    return readFileSync(VERSION_FILE, 'utf8').trim() === key
  } catch {
    return false
  }
}

function buildInRockyLinux(sqliteVersion) {
  mkdirSync(CACHE_DIR, { recursive: true })
  const mountedCache = CACHE_DIR.replace(/\\/g, '/')
  const packageDir = '/tmp/sqlite-build/node_modules/better-sqlite3'
  const script = [
    'set -euo pipefail',
    'dnf install -y gcc-toolset-11-gcc gcc-toolset-11-gcc-c++ make python39 tar gzip xz curl binutils > /dev/null',
    `curl -fsSL ${NODEJS_MIRROR}/v${DOCKER_NODE_VERSION}/node-v${DOCKER_NODE_VERSION}-linux-x64.tar.gz | tar -xz -C /usr/local --strip-components=1`,
    'export MANPATH="${MANPATH:-}"',
    'source /opt/rh/gcc-toolset-11/enable',
    'export PYTHON=/usr/bin/python3.9',
    'export npm_config_python=/usr/bin/python3.9',
    `export npm_config_disturl=${NODE_HEADERS_DIST_URL}`,
    'export LDFLAGS="-static-libstdc++ -static-libgcc"',
    'rm -rf /tmp/sqlite-build && mkdir -p /tmp/sqlite-build && cd /tmp/sqlite-build',
    'npm init -y > /dev/null',
    `npm install better-sqlite3@${sqliteVersion} --ignore-scripts --registry ${registry()} 2>&1 | tail -5`,
    `cd ${packageDir}`,
    // npm 包自带 prebuild，binding.gyp 的 prebuild_exists 会让编译变成空操作；
    // 删掉 prebuilds 强制从源码编译（node-gyp 不转发未知的 --force_build 参数）。
    'rm -rf prebuilds',
    'npx --yes node-gyp@10 rebuild --release 2>&1 | tail -20',
    'SQLITE_NODE="build/Release/better_sqlite3.node"',
    // 静态链接 libstdc++ 后 GLIBCXX/CXXABI 没有匹配是正常结果，grep 的退出码不能
    // 在 set -euo pipefail 下中断链路，故用 || true 兜底，由下面的 test -z 断言。
    'required_glibc=$(readelf --version-info "$SQLITE_NODE" | grep -o "GLIBC_[0-9.]*" | sort -Vu | tail -1 || true)',
    'required_glibcxx=$(readelf --version-info "$SQLITE_NODE" | grep -o "GLIBCXX_[0-9.]*" | sort -Vu | tail -1 || true)',
    'required_cxxabi=$(readelf --version-info "$SQLITE_NODE" | grep -o "CXXABI_[0-9.]*" | sort -Vu | tail -1 || true)',
    'echo "[build-linux-sqlite3] Maximum required glibc: $required_glibc"',
    'echo "[build-linux-sqlite3] Maximum required glibcxx: ${required_glibcxx:-none}"',
    'echo "[build-linux-sqlite3] Maximum required cxxabi: ${required_cxxabi:-none}"',
    'test -n "$required_glibc"',
    'test "$(printf "%s\\n" "$required_glibc" "GLIBC_2.28" | sort -V | tail -1)" = "GLIBC_2.28"',
    // 静态链接 libstdc++ 后不应再出现任何 C++ 运行时版本要求
    'test -z "$required_glibcxx"',
    'test -z "$required_cxxabi"',
    '! readelf -d "$SQLITE_NODE" | grep -q "libstdc++.so"',
    '! ldd "$SQLITE_NODE" | grep -q "not found"',
    // 冒烟：显式加载刚编译的二进制，避免误用包里自带的旧 prebuild
    `node -e 'const Database=require("${packageDir}");const db=new Database(":memory:",{nativeBinding:"${packageDir}/build/Release/better_sqlite3.node"});db.exec("create table t(a integer)");db.prepare("insert into t values (?)").run(1);const v=db.prepare("select a from t").get().a;db.close();process.exit(v===1?0:1)'`,
    'mkdir -p /output && cp "$SQLITE_NODE" /output/better_sqlite3.node',
  ].join(' && ')
  const args = ['run', '--rm', '--platform', 'linux/amd64', '-v', `${mountedCache}:/output`, 'rockylinux:8', 'bash', '-c', script]
  const result = spawnSync('docker', args, { stdio: 'inherit' })
  if (result.status !== 0) {
    throw new Error('Docker better-sqlite3 build failed; ensure Docker is running and can reach the npm registry.')
  }
}

if (!existsSync(SQLITE3_DIR)) {
  console.error('[build-linux-sqlite3] node_modules/better-sqlite3 not found; run npm install first.')
  process.exit(1)
}

const sqliteVersion = packageVersion(join(SQLITE3_DIR, 'package.json'))
const versionKey = `node-${DOCKER_NODE_VERSION}_sqlite-${sqliteVersion}_${BUILD_PROFILE}`
const force = process.argv.includes('--force')

// 注意：npm 包自带 prebuilds/linux-x64.node，不能用「文件存在」判断是否已构建，
// 只能认版本戳 —— 否则会把官方的 glibc 2.34 二进制当成产物复用。
if (!force && versionMatches(versionKey) && existsSync(CACHE_FILE)) {
  mkdirSync(dirname(PREBUILD_FILE), { recursive: true })
  copyFileSync(CACHE_FILE, PREBUILD_FILE)
  rmSync(BUILD_DIR, { recursive: true, force: true })
  console.log(`[build-linux-sqlite3] Reusing verified prebuild (${(statSync(PREBUILD_FILE).size / 1024).toFixed(0)} KB).`)
  process.exit(0)
}

if (!dockerAvailable()) {
  console.error('[build-linux-sqlite3] Docker is required to build the CentOS 8-compatible Linux binary.')
  process.exit(1)
}

console.log(`[build-linux-sqlite3] Building better-sqlite3 ${sqliteVersion} in Rocky Linux 8...`)
buildInRockyLinux(sqliteVersion)
if (!existsSync(CACHE_FILE)) throw new Error(`Docker output missing: ${CACHE_FILE}`)
mkdirSync(dirname(PREBUILD_FILE), { recursive: true })
copyFileSync(CACHE_FILE, PREBUILD_FILE)
rmSync(BUILD_DIR, { recursive: true, force: true })
writeFileSync(VERSION_FILE, versionKey, 'utf8')
console.log(`[build-linux-sqlite3] Wrote ${PREBUILD_FILE}`)
