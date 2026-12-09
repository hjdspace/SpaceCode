// 一次性 CDP eval 小工具: node cdp-eval.mjs '<js expression>'
const expr = process.argv[2]
if (!expr) throw new Error('usage: node cdp-eval.mjs "<expression>"')

const res = await fetch('http://127.0.0.1:9333/json/list')
const targets = await res.json()
const page = targets.find(t => t.type === 'page' && /5173/.test(t.url))
if (!page) throw new Error('no page target')

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id) {
    if (m.result?.exceptionDetails) console.error('page exception:', m.result.exceptionDetails.exception?.description)
    const v = m.result?.result?.value
    console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 1))
    process.exit(0)
  }
}
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true } }))
