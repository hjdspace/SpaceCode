// 长时运行 soak 采样：同一时间轴对齐「渲染进程 CDP 指标」与「OS 进程树指标」，
// 用来判断长期卡顿来自 GPU/显存、句柄、内存、磁盘还是主线程长任务。
//
// 纯只读：只采样，不改产品代码 / 不注入页面脚本。
//
// 用法（开发实例需以 REMOTE_DEBUGGING_PORT=9333 npm run electron:dev 启动）：
//   node scripts/debug/ui-jank-harness/soak.mjs --label day1 --interval 30 --duration 60 --out soak-day1.jsonl
//   node scripts/debug/ui-jank-harness/soak.mjs --once          # 冒烟：单次采样
//   node scripts/debug/ui-jank-harness/soak.mjs --help
//
// 参数：
//   --port 9333          CDP 端口
//   --interval 30        采样间隔（秒）
//   --duration 0         采样时长（分钟），0 = 直到 Ctrl+C
//   --out <path>         采样 JSONL 输出路径（默认只打印摘要）
//   --match <regex>      匹配空间主进程的进程名正则（默认 SpaceCode|electron）
//   --pid <n>            只采指定根 PID 的进程树（避免混入其它 electron/SpaceCode 实例）
//   --log <path>         可选：应用日志文件，统计采样窗口内新增的 Window unresponsive 行
//   --once               只采一次后退出（用于冒烟 / 画当前基线）

import { writeFileSync, readFileSync, openSync, readSync, closeSync, existsSync, statSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { hostname } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'

const args = parseArgs(process.argv.slice(2))
if (args.help) {
  console.log(readFileSync(new URL(import.meta.url), 'utf8').split('\n').slice(0, 20).join('\n'))
  process.exit(0)
}

function parseArgs(argv) {
  const out = {
    port: 9333,
    interval: 30,
    duration: 0,
    out: '',
    match: 'SpaceCode|electron',
    pid: 0,
    log: '',
    once: false,
    label: 'soak',
    help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') out.help = true
    else if (a === '--once') out.once = true
    else if (a.startsWith('--')) {
      const key = a.slice(2)
      const value = argv[++i]
      if (key === 'port' || key === 'interval' || key === 'duration' || key === 'pid') out[key] = Number(value)
      else if (key in out) out[key] = value
    }
  }
  return out
}

// ---------- CDP ----------
async function connectRenderer(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`)
  const targets = await res.json()
  const page = targets.find(t =>
    t.type === 'page' && /127\.0\.0\.1:5173|localhost:5173|file:\/\//.test(t.url || ''),
  )
  if (!page) throw new Error(`no app page target (${targets.map(t => `${t.type}:${t.url}`).join(' | ')})`)
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
  let msgId = 0
  const pending = new Map()
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)
    }
  }
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++msgId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
  await send('Performance.enable')
  return {
    async sample() {
      const [perf, dom] = await Promise.all([
        send('Performance.getMetrics'),
        send('Memory.getDOMCounters').catch(() => null),
      ])
      const m = Object.fromEntries((perf.metrics || []).map(x => [x.name, x.value]))
      const mb = (v) => Math.round((v / 1024 / 1024) * 10) / 10
      return {
        heapUsedMB: mb(m.JSHeapUsedSize || 0),
        heapTotalMB: mb(m.JSHeapTotalSize || 0),
        scriptDurationSec: round(m.ScriptDuration),
        taskDurationSec: round(m.TaskDuration),
        layoutCount: m.LayoutCount ?? null,
        recalcStyleCount: m.RecalcStyleCount ?? null,
        layoutDurationSec: round(m.LayoutDuration),
        styleDurationSec: round(m.RecalcStyleDuration),
        domNodes: dom?.nodes ?? null,
        domListeners: dom?.jsEventListeners ?? null,
        documents: dom?.documents ?? null,
      }
    },
    close() { try { ws.close() } catch {} },
  }
}

// ---------- OS（PowerShell 5 兼容；CIM 类名与属性名不随系统语言变化）----------
const PS_SAMPLE = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$match = '__MATCH__'
$pidArg = __PID__
$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name
if ($pidArg -gt 0) {
  $roots = @($pidArg)
} else {
  $roots = @($all | Where-Object { $_.Name -match $match } | ForEach-Object { [int]$_.ProcessId })
}
$ids = New-Object 'System.Collections.Generic.HashSet[int]'
foreach ($r in $roots) { [void]$ids.Add($r) }
$changed = $true
while ($changed) {
  $changed = $false
  foreach ($p in $all) {
    if ($ids.Contains([int]$p.ParentProcessId) -and -not $ids.Contains([int]$p.ProcessId)) {
      [void]$ids.Add([int]$p.ProcessId); $changed = $true
    }
  }
}
$procs = @()
foreach ($id in $ids) {
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if (-not $p) { continue }
  $procs += [pscustomobject]@{
    pid = [int]$p.Id
    name = $p.ProcessName
    wsBytes = [int64]$p.WorkingSet64
    privateBytes = [int64]$p.PrivateMemorySize64
    handles = [int]$p.HandleCount
    threads = [int]$p.Threads.Count
    cpuSec = [double]$p.CPU
  }
}
$gpuEngine = 0.0
foreach ($g in (Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine)) {
  if ($g.Name -match 'pid_(\d+)') {
    $gpid = [int]$Matches[1]
    if ($ids.Contains($gpid)) { $gpuEngine += [double]$g.UtilizationPercentage }
  }
}
$gpuDedicated = 0.0
$gpuShared = 0.0
foreach ($g in (Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory)) {
  if ($g.Name -match 'pid_(\d+)') {
    $gpid = [int]$Matches[1]
    if ($ids.Contains($gpid)) {
      $gpuDedicated += [double]$g.DedicatedUsage
      $gpuShared += [double]$g.SharedUsage
    }
  }
}
$disk = Get-CimInstance Win32_PerfFormattedData_PerfDisk_PhysicalDisk | Where-Object { $_.Name -eq '_Total' } | Select-Object -First 1
$mem = Get-CimInstance Win32_PerfFormattedData_PerfOS_Memory | Select-Object -First 1
[pscustomobject]@{
  processCount = $procs.Count
  processes = @($procs)
  workingSetBytes = [int64](($procs | Measure-Object wsBytes -Sum).Sum)
  privateBytes = [int64](($procs | Measure-Object privateBytes -Sum).Sum)
  handleCount = [int64](($procs | Measure-Object handles -Sum).Sum)
  threadCount = [int64](($procs | Measure-Object threads -Sum).Sum)
  cpuSec = [double](($procs | Measure-Object cpuSec -Sum).Sum)
  gpuEnginePct = [math]::Round($gpuEngine, 2)
  gpuDedicatedBytes = [int64]$gpuDedicated
  gpuSharedBytes = [int64]$gpuShared
  diskQueue = if ($disk) { [double]$disk.CurrentDiskQueueLength } else { $null }
  diskWriteBytesPerSec = if ($disk) { [double]$disk.DiskWriteBytesPersec } else { $null }
  poolNonpagedBytes = if ($mem) { [int64]$mem.PoolNonpagedBytes } else { $null }
  committedBytes = if ($mem) { [int64]$mem.CommittedBytes } else { $null }
} | ConvertTo-Json -Compress -Depth 4
`

function sampleOs() {
  if (process.platform !== 'win32') return Promise.resolve(null)
  return new Promise((resolve) => {
    const script = PS_SAMPLE
      .replace('__MATCH__', args.match.replace(/'/g, "''"))
      .replace('__PID__', String(Math.max(0, Math.floor(Number(args.pid) || 0))))
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded],
      { timeout: 20_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve({ error: String(err.message || err) })
          return
        }
        try {
          const raw = JSON.parse(String(stdout).trim() || '{}')
          const procs = Array.isArray(raw.processes) ? raw.processes : []
          // 过滤掉 JSON 序列化在只有 1 个进程时可能产生的对象形状差异
          raw.processes = procs
          resolve(raw)
        } catch (e) {
          resolve({ error: `parse failed: ${e}` })
        }
      },
    )
  })
}

function round(n) {
  return typeof n === 'number' ? Math.round(n * 1000) / 1000 : n
}

const MB = 1024 * 1024
function mb(bytes) {
  return bytes == null ? null : Math.round((bytes / MB) * 10) / 10
}

// ---------- 日志 unresponsive 计数 ----------
let logOffset = 0
if (args.log && existsSync(args.log)) logOffset = statSync(args.log).size
function countNewUnresponsive() {
  if (!args.log || !existsSync(args.log)) return 0
  try {
    const size = statSync(args.log).size
    if (size < logOffset) logOffset = 0
    if (size === logOffset) return 0
    const fd = openSync(args.log, 'r')
    try {
      const buf = Buffer.alloc(size - logOffset)
      readSync(fd, buf, 0, buf.length, logOffset)
      logOffset = size
      return (buf.toString('utf8').match(/Window unresponsive/g) || []).length
    } finally {
      closeSync(fd)
    }
  } catch {
    return 0
  }
}

// ---------- 主循环 ----------
let renderer = null
try {
  renderer = await connectRenderer(args.port)
  console.log(`[soak] CDP connected :${args.port}`)
} catch (e) {
  console.log(`[soak] CDP unavailable (${e.message}); only OS metrics will be sampled`)
}

const samples = []
let unresponsiveTotal = 0
let stopRequested = false
process.on('SIGINT', () => { stopRequested = true })
const startedAt = Date.now()
const durationMs = args.once ? 0 : args.duration * 60_000
if (args.out) writeFileSync(args.out, '')

/** 按采样间隔等待；期间响应 Ctrl+C 优雅停止（仍会输出结束摘要）。 */
async function waitInterval(seconds) {
  const until = Date.now() + seconds * 1000
  while (!stopRequested && Date.now() < until) {
    await sleep(Math.min(500, Math.max(0, until - Date.now())))
  }
}

async function sampleOnce() {
  const ts = new Date().toISOString()
  let ui = null
  if (renderer) {
    try { ui = await renderer.sample() } catch { ui = null }
  }
  const os = await sampleOs()
  unresponsiveTotal += countNewUnresponsive()
  const row = {
    ts,
    label: args.label,
    renderer: ui,
    os: os && {
      processCount: os.processCount ?? null,
      workingSetMB: mb(os.workingSetBytes),
      privateMB: mb(os.privateBytes),
      handleCount: os.handleCount ?? null,
      threadCount: os.threadCount ?? null,
      cpuSec: round(os.cpuSec),
      gpuEnginePct: os.gpuEnginePct ?? null,
      gpuDedicatedMB: mb(os.gpuDedicatedBytes),
      gpuSharedMB: mb(os.gpuSharedBytes),
      diskQueue: os.diskQueue ?? null,
      diskWriteMBps: os.diskWriteBytesPerSec != null ? round(os.diskWriteBytesPerSec / MB) : null,
      poolNonpagedMB: mb(os.poolNonpagedBytes),
      committedMB: mb(os.committedBytes),
      error: os.error,
      pids: Array.isArray(os.processes) ? os.processes.map(p => `${p.name}:${p.pid}`).slice(0, 40) : undefined,
    },
    unresponsiveTotal,
  }
  samples.push(row)
  if (args.out) writeFileSync(args.out, JSON.stringify(row) + '\n', { flag: 'a' })
  const r = row.renderer
  const o = row.os
  console.log(
    `[${ts.slice(11, 19)}] ` +
    (r ? `heap=${r.heapUsedMB}MB nodes=${r.domNodes} task=${r.taskDurationSec}s | ` : '') +
    (o ? `procs=${o.processCount} ws=${o.workingSetMB}MB handles=${o.handleCount} gpu=${o.gpuEnginePct}% vram=${o.gpuDedicatedMB}MB diskQ=${o.diskQueue} unresp=${row.unresponsiveTotal}` : 'no OS metrics'),
  )
}

console.log(`[soak] label=${args.label} host=${hostname()} interval=${args.interval}s duration=${args.once ? 'once' : args.duration ? `${args.duration}min` : '∞'} out=${args.out || '(stdout only)'}`)
await sampleOnce()
if (!args.once) {
  const deadline = durationMs ? startedAt + durationMs : Infinity
  while (!stopRequested && Date.now() < deadline) {
    await waitInterval(args.interval)
    if (stopRequested || Date.now() > deadline) break
    await sampleOnce()
  }
}

// ---------- 结束时输出斜率摘要（线性回归，每小时）----------
function slopePerHour(points, pick) {
  const xs = []
  const ys = []
  for (const p of points) {
    const y = pick(p)
    if (typeof y === 'number' && Number.isFinite(y)) {
      xs.push((new Date(p.ts).getTime() - startedAt) / 3_600_000)
      ys.push(y)
    }
  }
  if (xs.length < 2) return null
  const n = xs.length
  const mx = xs.reduce((a, b) => a + b, 0) / n
  const my = ys.reduce((a, b) => a + b, 0) / n
  let num = 0
  let den = 0
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my)
    den += (xs[i] - mx) ** 2
  }
  return den === 0 ? null : round(num / den)
}

const summary = {
  samples: samples.length,
  hours: round((Date.now() - startedAt) / 3_600_000),
  unresponsiveNew: unresponsiveTotal,
  slopePerHour: {
    rendererHeapUsedMB: slopePerHour(samples, p => p.renderer?.heapUsedMB),
    rendererDomNodes: slopePerHour(samples, p => p.renderer?.domNodes),
    osWorkingSetMB: slopePerHour(samples, p => p.os?.workingSetMB),
    osPrivateMB: slopePerHour(samples, p => p.os?.privateMB),
    osHandleCount: slopePerHour(samples, p => p.os?.handleCount),
    osGpuDedicatedMB: slopePerHour(samples, p => p.os?.gpuDedicatedMB),
    osProcessCount: slopePerHour(samples, p => p.os?.processCount),
  },
  cpuCoresAvg: (() => {
    const first = samples.find(p => typeof p.os?.cpuSec === 'number')
    const last = [...samples].reverse().find(p => typeof p.os?.cpuSec === 'number')
    if (!first || !last || first === last) return null
    const dt = (new Date(last.ts).getTime() - new Date(first.ts).getTime()) / 1000
    return dt > 0 ? round((last.os.cpuSec - first.os.cpuSec) / dt) : null
  })(),
}
console.log('[soak] summary=' + JSON.stringify(summary))
if (args.out) {
  writeFileSync(args.out, JSON.stringify({ type: 'summary', ...summary }) + '\n', { flag: 'a' })
}
renderer?.close()
