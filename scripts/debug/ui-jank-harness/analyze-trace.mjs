// DevTools trace 分析：找主线程长任务及其内部主导 slice。
// 用法: node analyze-trace.mjs <trace.json> [minTaskMs]
import { readFileSync } from 'node:fs'

const file = process.argv[2]
const minMs = Number(process.argv[3] || 150)
const { traceEvents } = JSON.parse(readFileSync(file, 'utf8'))

const pid = traceEvents.find(e => e.name === 'process_uptime')?.pid
const threads = new Map() // tid -> { name, events }
for (const e of traceEvents) {
  if (e.ph !== 'X' && e.ph !== 'B' && e.ph !== 'E') continue
  if (!threads.has(e.tid)) threads.set(e.tid, { name: '', events: [] })
  const t = threads.get(e.tid)
  if (e.name === 'thread_name' && e.ph === 'M') t.name = e.args?.name
  if (e.ph === 'X') t.events.push(e)
}
// 线程名 metadata 事件是 M 相位，被上面 continue 掉了；单独收集
for (const e of traceEvents) {
  if (e.ph === 'M' && e.name === 'thread_name') {
    const t = threads.get(e.tid) || { name: '', events: [] }
    threads.set(e.tid, t)
    t.name = e.args?.name || ''
  }
}

const mainTid = [...threads.entries()].find(([tid, t]) => /CrRendererMain/.test(t.name))?.[1]
if (!mainTid) throw new Error('no renderer main thread found; threads=' + [...threads.values()].map(t => t.name).join(','))
console.log(`main thread tid=${mainTid.name}, slices=${mainTid.events.length}`)

// 顶层任务: RunTask 或没有父任务的 FunctionCall 等 —— 简化: 按 ts 排序的 X 事件里,
// 找 duration >= minMs 且不在其它事件内部的事件 (近似: 用时间包含判断)
const X = mainTid.events.filter(e => e.ph === 'X').sort((a, b) => a.ts - b.ts)
const long = X.filter(e => e.dur >= minMs * 1000)
console.log(`\nlong slices (>=${minMs}ms):`)
for (const e of long) {
  const ms = e.dur / 1000
  console.log(`  ${e.name} ${ms.toFixed(0)}ms @${(e.ts / 1000).toFixed(0)}`)
  // 内部子 slice 聚合
  const kids = X.filter(k => k !== e && k.ts >= e.ts && k.ts + k.dur <= e.ts + e.dur && k.dur > 3000)
  const byName = new Map()
  for (const k of kids) byName.set(k.name, (byName.get(k.name) || 0) + k.dur)
  const top = [...byName.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6)
  for (const [name, dur] of top) console.log(`      ${name} ${(dur / 1000).toFixed(0)}ms`)
}

// GC 汇总
const gc = X.filter(e => /MajorGC|MinorGC/.test(e.name))
const gcMs = gc.reduce((a, e) => a + e.dur, 0) / 1000
console.log(`\nGC: ${gc.length} events, total ${gcMs.toFixed(0)}ms`)
const major = gc.filter(e => e.name === 'MajorGC').sort((a, b) => b.dur - a.dur).slice(0, 3)
for (const g of major) console.log(`  MajorGC ${(g.dur / 1000).toFixed(0)}ms`)

// 整段时间
const t0 = Math.min(...X.map(e => e.ts)), t1 = Math.max(...X.map(e => e.ts + e.dur))
console.log(`\ntrace span: ${((t1 - t0) / 1e6).toFixed(1)}s`)
