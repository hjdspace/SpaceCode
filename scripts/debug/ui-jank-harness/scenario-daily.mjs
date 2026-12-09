// 日常状态场景：水合 4 个大会话（模拟用户长时间使用后 store 的真实体量），
// 然后测切会话/打字/斜杠菜单/滚消息列表/滚会话列表的 LoAF 与慢定时器。
import { setTimeout as sleep } from 'node:timers/promises'

const BIG = [
  '91a85680-c470-4919-b4f3-9850b7c48066', // 13MB
  'af7e5cb8-3851-435a-918b-bb2bfda64677', // 18MB
  '6644b423-cc80-4d5a-a533-4e12109f9eea', // 17MB
  '4182a008-60bc-4821-a245-19f297d91010', // 9.6MB
]
const LABEL = process.argv[2] || 'run'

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

async function select(id) {
  await evaluate(`(async () => {
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.\$pinia
    await pinia._s.get('chatSession').selectSession(${JSON.stringify(id)})
    return true
  })()`, true)
}

// 观察器 + 慢定时器补丁
await evaluate(`(() => {
  if (!window.__jank) {
    window.__jank = { frames: [], longtasks: [] }
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        const scripts = (e.scripts || []).map(s => ({
          src: (s.sourceURL || '').replace(/^.*\\//, '') + ':' + s.sourceFunctionName,
          dur: Math.round(s.duration), invoker: s.invoker || '',
        })).filter(s => s.dur > 2)
        window.__jank.frames.push({ dur: Math.round(e.duration), scripts })
      }
    }).observe({ type: 'long-animation-frame' })
  }
  if (!window.__patched) {
    window.__patched = true
    window.__slow = []
    const orig = window.setTimeout.bind(window)
    window.setTimeout = (fn, ms, ...args) => {
      if (typeof fn !== 'function') return orig(fn, ms, ...args)
      const site = (new Error().stack || '').split('\\n').slice(2, 4).join(' | ').replace(/http[^ ]+\\//g, '')
      const wrapped = (...a) => {
        const t0 = performance.now()
        try { return fn(...a) } finally {
          const d = performance.now() - t0
          if (d > 80) window.__slow.push({ ms, dur: Math.round(d), site })
        }
      }
      return orig(wrapped, ms, ...args)
    }
  }
  return 'ok'
})()`)

const phase = (name) => { console.log(`\n──── ${name}`) }
const reset = () => evaluate(`window.__jank.frames.length = 0; window.__jank.longtasks.length = 0; window.__slow.length = 0; 1`)
async function dump() {
  const r = await evaluate(`({ frames: window.__jank.frames.slice(), slow: window.__slow.filter(x=>x.dur>80).slice() })`)
  const loafs = r.frames.filter(f => f.dur >= 80)
  console.log(`  LoAF≥80ms: ${loafs.length}`)
  for (const f of loafs.slice(0, 8)) {
    console.log(`  LoAF ${f.dur}ms` + (f.scripts.length ? '  ' + f.scripts.slice(0, 3).map(s => `${s.dur}ms ${s.invoker ? `[${s.invoker}]` : ''}${s.src}`).join(' | ') : ''))
  }
  for (const s of r.slow.slice(0, 6)) console.log(`  SLOW-TIMER ${s.dur}ms (delay ${s.ms}ms) ${s.site}`)
}

console.log(`[${LABEL}] hydrating ${BIG.length} big sessions...`)
for (const id of BIG) {
  phase(`hydrate ${id.slice(0, 8)}`)
  await reset()
  await select(id)
  await sleep(1500)
  await dump()
}

// ── A. 切换两个已水合大会话 ──
phase('switch hydrated big A↔B (3x)')
await reset()
for (const id of [BIG[3], BIG[1], BIG[3], BIG[1]]) { await select(id); await sleep(700) }
await sleep(1200)
await dump()

// ── B. 打字 ──
phase('typing 8s')
await reset()
const ta = await evaluate(`(() => {
  const ta = document.querySelector('.chat-input-container [contenteditable="true"], .chat-input-container textarea')
  if (!ta) return null
  const r = ta.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
})()`)
await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: ta.x, y: ta.y, button: 'left', clickCount: 1 })
await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: ta.x, y: ta.y, button: 'left', clickCount: 1 })
const text = 'typing while store is heavy xyz abcdefghijklmnopqrstuvwxyz 0123456789'
for (const ch of text) {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch, unmodifiedText: ch, windowsVirtualKeyCode: ch.charCodeAt(0) })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, windowsVirtualKeyCode: ch.charCodeAt(0) })
  await sleep(90)
}
await sleep(500)
await dump()

// ── C. 斜杠菜单 ──
phase('slash menu')
await reset()
await evaluate(`(() => { const ta = document.querySelector('.chat-input-container [contenteditable="true"], .chat-input-container textarea'); ta.focus(); document.execCommand('selectAll'); document.execCommand('delete'); return 1 })()`)
await sleep(300)
await evaluate(`(() => {
  window.__slashT0 = performance.now()
  const poll = () => {
    const m = document.querySelector('.slash-command-menu')
    if (m && m.getBoundingClientRect().width > 0) { window.__slashLat = Math.round(performance.now() - window.__slashT0); return }
    if (performance.now() - window.__slashT0 > 5000) { window.__slashLat = -1; return }
    requestAnimationFrame(poll)
  }
  requestAnimationFrame(poll); return 1
})()`)
await send('Input.dispatchKeyEvent', { type: 'keyDown', text: '/', key: '/', unmodifiedText: '/', windowsVirtualKeyCode: 191 })
await send('Input.dispatchKeyEvent', { type: 'keyUp', key: '/', windowsVirtualKeyCode: 191 })
await sleep(600)
console.log(`  slash menu: ${await evaluate('window.__slashLat')}ms`)
await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 })
await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 })
await dump()

// ── D. 滚消息列表 ──
phase('wheel message list 4s')
await reset()
const mbox = await evaluate(`(() => {
  let el = document.querySelector('.chat-messages, .messages-container, .message-list')
  if (!el) return null
  while (el && el.scrollHeight <= el.clientHeight + 4) el = el.parentElement
  if (!el) return null
  const r = el.getBoundingClientRect()
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
})()`)
for (let i = 0; i < 30; i++) {
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: mbox.x, y: mbox.y, deltaX: 0, deltaY: i % 2 ? 150 : -150 })
  await sleep(110)
}
await dump()

// ── E. 滚会话列表 ──
phase('wheel session list 4s')
await reset()
const sbox = await evaluate(`(() => {
  // 从 .session-list 开始；若自身不可滚则向上找，仍找不到再向下找后代
  let el = document.querySelector('.session-list') || document.querySelector('.session-list-container')
  if (!el) return null
  let cand = el
  while (cand && cand.scrollHeight <= cand.clientHeight + 4) cand = cand.parentElement
  if (!cand) {
    const walk = (n) => { for (const c of n.querySelectorAll('*')) if (c.scrollHeight > c.clientHeight + 4 && c.clientHeight > 80 && getComputedStyle(c).overflowY !== 'visible') return c; return null }
    cand = walk(el)
  }
  if (!cand) return null
  const r = cand.getBoundingClientRect()
  return { x: r.x + r.width / 2, y: Math.min(r.y + r.height / 2, r.y + r.height - 30) }
})()`)
if (!sbox) console.log('  session list: no scrollable found')
else {
  for (let i = 0; i < 30; i++) {
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: sbox.x, y: sbox.y, deltaX: 0, deltaY: i % 2 ? 150 : -150 })
    await sleep(110)
  }
  await dump()
}

// store 体量收尾
const stats = await evaluate(`(function(){
  const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.\$pinia
  const s = pinia._s.get('chatSession')
  const hydrated = (s.sessions||[]).filter(x => (x.messages||[]).length > 0)
  return { hydrated: hydrated.length, msgs: hydrated.reduce((a,x)=>a+x.messages.length,0),
           chars: hydrated.reduce((a,x)=>a+x.messages.reduce((b,m)=>b+(m.content||'').length,0),0) }
})()`)
console.log(`\n[${LABEL}] store: ${JSON.stringify(stats)}`)
ws.close()
process.exit(0)
