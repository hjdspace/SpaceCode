// 后台流式场景：会话 A 泵流（模拟后台 agent 正在回复），前台切到会话 B，
// 在 B 里打字 / 开斜杠菜单 / 滚消息 —— 测跨会话流式对前台交互的影响。
import { setTimeout as sleep } from 'node:timers/promises'

const LABEL = process.argv[2] || 'run'
const A = '4182a008-60bc-4821-a245-19f297d91010' // 流式源（大）
const B = '0cb51683-9583-4be6-b834-fb977dcf7772' // 前台会话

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
const store = `document.querySelector('#app').__vue_app__.config.globalProperties.$pinia._s.get('chatSession')`

await evaluate(`(() => {
  if (!window.__jank) {
    window.__jank = { frames: [] }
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
  return 'ok'
})()`)

// A 挂假消息并泵流（30ms 节奏 30s）
await evaluate(`(async () => { await ${store}.selectSession(${JSON.stringify(A)}); return true })()`, true)
await sleep(800)
const fakeId = await evaluate(`(() => {
  const m = ${store}.addMessage({ role: 'assistant', content: 'bg stream' }, ${JSON.stringify(A)})
  return m.id
})()`)

const body = Array.from({ length: 40 }, (_, s) =>
  `## 段落 ${s}\n\n` + '背景流式的文本内容，模拟另一个会话里的 agent 正在持续输出。 '.repeat(4) + `\n\n- 要点一\n- 要点二\n\n`,
).join('')

const pump = evaluate(`(async () => {
  const store = ${store}
  let content = ''
  const full = ${JSON.stringify(body)}
  window.__bg = { pieces: 0, ms: 0 }
  const t0 = performance.now()
  for (let i = 0; i < full.length; i += 90) {
    if (window.__stop) break
    content += full.slice(i, i + 90)
    store.updateMessage(${JSON.stringify(fakeId)}, { content }, ${JSON.stringify(A)})
    window.__bg.pieces++
    await new Promise(r => setTimeout(r, 30))
  }
  window.__bg.ms = Math.round(performance.now() - t0)
  return window.__bg
})()`, true)
console.log(`[${LABEL}] background stream started on ${A.slice(0, 8)} (${body.length} chars)`)

// 切到 B，等流式跑起来
await sleep(1500)
await evaluate(`(async () => { await ${store}.selectSession(${JSON.stringify(B)}); return true })()`, true)
console.log('switched to foreground session', B.slice(0, 8))

await evaluate(`window.__jank.frames.length = 0; 1`)

// 前台打字
console.log('── typing in foreground while bg streams')
await evaluate(`(() => {
  window.__typeLat = []
  const ta = document.querySelector('.chat-input-container [contenteditable="true"], .chat-input-container textarea')
  ta.addEventListener('input', () => {
    const t0 = performance.now()
    requestAnimationFrame(() => window.__typeLat.push(Math.round(performance.now() - t0)))
  })
  return 1
})()`)
const ta = await evaluate(`(() => {
  const ta = document.querySelector('.chat-input-container [contenteditable="true"], .chat-input-container textarea')
  const r = ta.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
})()`)
await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: ta.x, y: ta.y, button: 'left', clickCount: 1 })
await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: ta.x, y: ta.y, button: 'left', clickCount: 1 })
for (const ch of 'foreground typing while background session streams') {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch, unmodifiedText: ch, windowsVirtualKeyCode: ch.charCodeAt(0) })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, windowsVirtualKeyCode: ch.charCodeAt(0) })
  await sleep(100)
}
console.log(`  key→paint: ${JSON.stringify(await evaluate('window.__typeLat.slice()'))}`)

// 斜杠菜单
console.log('── slash menu while bg streams')
await evaluate(`(() => { const ta = document.querySelector('.chat-input-container [contenteditable="true"], .chat-input-container textarea'); ta.focus(); document.execCommand('selectAll'); document.execCommand('delete'); return 1 })()`)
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

// 滚前台消息列表
console.log('── wheel foreground message list while bg streams')
await evaluate(`window.__jank.frames.length = 0; 1`)
const mbox = await evaluate(`(() => {
  let el = document.querySelector('.chat-messages, .messages-container, .message-list')
  while (el && el.scrollHeight <= el.clientHeight + 4) el = el.parentElement
  if (!el) return null
  const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
})()`)
for (let i = 0; i < 15; i++) {
  await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: mbox.x, y: mbox.y, deltaX: 0, deltaY: i % 2 ? 200 : -200 })
  await sleep(120)
}

const bg = await pump
console.log(`── bg stream done: ${bg.pieces} pieces / ${bg.ms}ms`)
const frames = await evaluate(`window.__jank.frames.slice()`)
const loafs = frames.filter(f => f.dur >= 80)
console.log(`── LoAF≥80ms (slash+wheel window): ${loafs.length}`)
for (const f of loafs.slice(0, 12)) {
  console.log(`  LoAF ${f.dur}ms` + (f.scripts.length ? '  ' + f.scripts.slice(0, 3).map(s => `${s.dur}ms ${s.invoker ? `[${s.invoker}]` : ''}${s.src}`).join(' | ') : ''))
}

// 停泵 + 清理
await evaluate(`(() => {
  window.__stop = true
  const store = ${store}
  const s = store.sessions.find(x => x.id === ${JSON.stringify(A)})
  const i = s.messages.findIndex(m => m.id === ${JSON.stringify(fakeId)})
  if (i >= 0) { s.messages.splice(i, 1); store.saveToStorageForSession(${JSON.stringify(A)}) }
  return i
})()`)
console.log('cleanup done')
ws.close()
process.exit(0)
