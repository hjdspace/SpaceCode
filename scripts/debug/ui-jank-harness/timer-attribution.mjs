// 定时器归因：给页面 setTimeout 打补丁，记录 >50ms 的慢回调（含调度点栈），
// 然后执行「切会话 → 沉降 4s → 打字 8s → 滚动 6s」，收集哪些定时器在阻塞。
import { setTimeout as sleep } from 'node:timers/promises'

const res = await fetch('http://127.0.0.1:9333/json/list')
const targets = await res.json()
const page = targets.find(t => t.type === 'page' && /5173/.test(t.url))
if (!page) throw new Error('no page target')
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
async function evaluate(expression, awaitPromise = false) {
  const r = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true })
  if (r.exceptionDetails) throw new Error('page exception: ' + (r.exceptionDetails.exception?.description ?? ''))
  return r.result.value
}

// 1. patch setTimeout / queueMicrotask / requestAnimationFrame 记录慢回调
await evaluate(`(() => {
  if (window.__patched) return 'already'
  window.__patched = true
  window.__slow = []
  const orig = window.setTimeout.bind(window)
  window.setTimeout = (fn, ms, ...args) => {
    if (typeof fn !== 'function') return orig(fn, ms, ...args)
    const site = (new Error().stack || '').split('\\n').slice(1, 5).join(' | ').replace(/http[^ ]+\\//g, '')
    const wrapped = (...a) => {
      const t0 = performance.now()
      try { return fn(...a) } finally {
        const d = performance.now() - t0
        if (d > 50) window.__slow.push({ kind: 'timeout', ms, dur: Math.round(d), site })
      }
    }
    return orig(wrapped, ms, ...args)
  }
  return 'ok'
})()`)

console.log('patched setTimeout')

// 2. 切到大 session，沉降 4.5s
await evaluate(`(async () => {
  const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.\$pinia
  await pinia._s.get('chatSession').selectSession('4182a008-60bc-4821-a245-19f297d91010')
  return true
})()`, true)
console.log('selected big session, settling 4.5s...')
await sleep(4500)
const afterSwitch = await evaluate(`window.__slow.splice(0).filter(x => x.dur > 80)`)
console.log('  slow timers during switch+settle:', JSON.stringify(afterSwitch))

// 3. 打字 8s（真实按键，包含停顿）
await evaluate(`window.__slow = []`)
const ta = await evaluate(`(() => {
  const ta = document.querySelector('.chat-input-container [contenteditable="true"], .chat-input-container textarea')
  if (!ta) return null
  const r = ta.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
})()`)
await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: ta.x, y: ta.y, button: 'left', clickCount: 1 })
await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: ta.x, y: ta.y, button: 'left', clickCount: 1 })
const text = 'typing test for jank attribution abcdefghijklmnopqrstuvwxyz 0123456789'
for (const ch of text) {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch, unmodifiedText: ch, windowsVirtualKeyCode: ch.charCodeAt(0) })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, windowsVirtualKeyCode: ch.charCodeAt(0) })
  await sleep(110)
}
const duringType = await evaluate(`window.__slow.splice(0).filter(x => x.dur > 80)`)
console.log('  slow timers during typing:', JSON.stringify(duringType, null, 1))

// 4. 滚动 6s
await evaluate(`window.__slow = []`)
const box = await evaluate(`(() => {
  let el = document.querySelector('.chat-messages, .messages-container, .message-list')
  if (!el) return null
  while (el && el.scrollHeight <= el.clientHeight + 4) el = el.parentElement
  if (!el) return null
  const r = el.getBoundingClientRect()
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
})()`)
for (let i = 0; i < 40; i++) {
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box.x, y: box.y, deltaX: 0, deltaY: i % 2 ? 150 : -150 })
  await sleep(100)
}
const duringScroll = await evaluate(`window.__slow.splice(0).filter(x => x.dur > 80)`)
console.log('  slow timers during scroll:', JSON.stringify(duringScroll, null, 1))

ws.close()
process.exit(0)
