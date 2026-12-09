// 导出页面内 chatSession store 的 sessions 为 JSON 文件（分块拉取）
import { writeFileSync, mkdirSync } from 'node:fs'

const out = process.argv[2] || 'D:/tmp/store-export.json'
mkdirSync(out.slice(0, out.lastIndexOf('/')), { recursive: true })

const res = await fetch('http://127.0.0.1:9333/json/list')
const targets = await res.json()
const page = targets.find(t => t.type === 'page' && /5173/.test(t.url))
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
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++msgId
    pending.set(id, { resolve, reject })
    ws.send(JSON.stringify({ id, method, params }))
  })
}
async function evaluate(expression) {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true })
  if (r.exceptionDetails) throw new Error('page exception: ' + (r.exceptionDetails.exception?.description ?? ''))
  return r.result.value
}

const total = await evaluate(`JSON.stringify(document.querySelector('#app').__vue_app__.config.globalProperties.\$pinia._s.get('chatSession').sessions).length`)
console.log('total chars:', total)
let json = ''
for (let i = 0; i < total; i += 200000) {
  const chunk = await evaluate(`JSON.stringify(document.querySelector('#app').__vue_app__.config.globalProperties.\$pinia._s.get('chatSession').sessions).slice(${i}, ${i + 200000})`)
  json += chunk
  process.stdout.write(`\r${Math.round((i / total) * 100)}%`)
}
console.log('')
writeFileSync(out, json)
console.log('saved', out, json.length, 'chars')
ws.close()
process.exit(0)
