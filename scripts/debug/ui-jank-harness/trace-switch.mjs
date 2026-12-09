// 单场景 trace 捕获：附着 CDP，Tracing.start(devtools.timeline)，
// 执行一次 selectSession（可指定目标会话），落盘 trace JSON。
//
// 用法: node trace-switch.mjs [sessionId] [outPath]
import { setTimeout as sleep } from 'node:timers/promises'
import { writeFileSync } from 'node:fs'

const targetId = process.argv[2] || ''
const outPath = process.argv[3] || `D:/tmp/trace-switch-${Date.now()}.json`

const res = await fetch('http://127.0.0.1:9333/json/list')
const targets = await res.json()
const page = targets.find(t => t.type === 'page' && /5173/.test(t.url))
if (!page) throw new Error('no page target')

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })

let msgId = 0
const pending = new Map()
const traceChunks = []
ws.onmessage = (ev) => {
  const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '')
  if (msg.method === 'Tracing.dataCollected') {
    traceChunks.push(...msg.params.value)
  } else if (msg.method === 'Tracing.tracingComplete') {
    const entry = pending.get('trace-done')
    pending.delete('trace-done')
    entry?.resolve?.()
  } else if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id)
    pending.delete(msg.id)
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result)
  }
}
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
}
async function evaluate(expression, awaitPromise = false) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true })
  if (r.exceptionDetails) throw new Error('page exception: ' + (r.exceptionDetails.exception?.description ?? ''))
  return r.result.value
}

// 选目标：不传 sessionId 则取消息最多的已水合会话，否则取更新时间最近的
const sessionId = targetId || await evaluate(`(function(){
  const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.\$pinia;
  const s = pinia._s.get('chatSession');
  const withMsgs = (s.sessions||[]).filter(x => (x.messages||[]).length > 5).sort((a,b)=>b.messages.length-a.messages.length);
  const pick = withMsgs[0] || (s.sessions||[]).filter(x=>x.id!==s.currentSessionId).sort((a,b)=>String(b.updatedAt||'').localeCompare(String(a.updatedAt||'')))[0];
  return pick ? pick.id : '';
})()`)

console.log('switching to session:', sessionId)

await send('Tracing.start', {
  categories: 'devtools.timeline,v8.execute,disabled-by-default-devtools.timeline,disabled-by-default-v8.cpu_profiler',
  options: 'sampling-frequency=1000',
})

// 触发切换（含水合 + 渲染 + 后续 2.5s 的余波）
await evaluate(`(async () => {
  const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.\$pinia;
  await pinia._s.get('chatSession').selectSession(${JSON.stringify(sessionId)})
  return true
})()`, true)
await sleep(3000)

await send('Tracing.end')
await new Promise(resolve => pending.set('trace-done', { resolve }))
await sleep(500)

writeFileSync(outPath, JSON.stringify({ traceEvents: traceChunks }))
console.log(`trace saved: ${outPath} (${traceChunks.length} events)`)
ws.close()
process.exit(0)
