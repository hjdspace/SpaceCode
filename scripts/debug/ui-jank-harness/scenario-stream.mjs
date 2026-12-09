// 流式模拟场景：挂假 assistant 消息 → 30ms 节奏泵 markdown 到 ~36KB →
// 流式期间测打字/斜杠菜单/滚动 → 清理。对比 HEAD vs BASELINE 的流式渲染路径。
import { setTimeout as sleep } from 'node:timers/promises'

const LABEL = process.argv[2] || 'run'
const SID = process.argv[3] || '4182a008-60bc-4821-a245-19f297d91010'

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

// 观察器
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

// 选会话 + 挂假消息
await evaluate(`(async () => { await ${store}.selectSession(${JSON.stringify(SID)}); return true })()`, true)
await sleep(1200)
const fakeId = await evaluate(`(() => {
  const m = ${store}.addMessage({ role: 'assistant', content: 'streaming sim start' }, ${JSON.stringify(SID)})
  return m.id
})()`)
console.log(`[${LABEL}] fake message ${fakeId.slice(0, 8)} on ${SID.slice(0, 8)}`)

// 流式内容：真实感 markdown 段落/代码块/列表
const sections = []
for (let s = 0; s < 14; s++) {
  sections.push(
    `## Section ${s}\n\n` +
    `这是第 ${s} 段的说明文字。The quick brown fox jumps over the lazy dog. `.repeat(3) + `\n\n` +
    `- point one with some detail about implementation\n- point two referencing file paths like src/stores/chatSession.ts\n- point three with a [link](https://example.com/doc)\n\n` +
    (s % 3 === 0
      ? '```typescript\ninterface StreamedBlock {\n  id: string\n  raw: string\n  tokens: Token[]\n}\n\nfunction renderBlock(block: StreamedBlock): string[] {\n  const htmls: string[] = []\n  for (const t of block.tokens) {\n    htmls.push(marked.parser([t]))\n  }\n  return htmls\n}\n```\n\n'
      : '') +
    `段落 ${s} 的结尾，包含一点行内代码 \`npm run test:changed\` 和强调 **加粗** 文字。\n\n`,
  )
}
const fullText = sections.join('')

// 泵入循环：30ms 一拍，每拍 ~90 字符；打字/斜杠菜单穿插在中段
await evaluate(`window.__jank.frames.length = 0; window.__stop = false; 1`)
console.log(`pumping ${fullText.length} chars @30ms ...`)

const pump = evaluate(`(async () => {
  const store = ${store}
  let content = ''
  const chunks = ${JSON.stringify(fullText.length)}
  // 分片：把全文按 ~90 字符切好
  const full = ${JSON.stringify(fullText)}
  const pieces = []
  for (let i = 0; i < full.length; i += 90) pieces.push(full.slice(i, i + 90))
  window.__streamStats = { pieces: pieces.length, ms: 0, slowPumps: [] }
  const t0 = performance.now()
  for (let i = 0; i < pieces.length; i++) {
    if (window.__stop) break
    content += pieces[i]
    const s0 = performance.now()
    store.updateMessage(${JSON.stringify(fakeId)}, { content }, ${JSON.stringify(SID)})
    const dt = performance.now() - s0
    if (dt > 40) window.__streamStats.slowPumps.push({ i, dt: Math.round(dt) })
    await new Promise(r => setTimeout(r, 30))
  }
  window.__streamStats.ms = Math.round(performance.now() - t0)
  return window.__streamStats
})()`, true)

await sleep(3500)  // 流式进行中：测打字
console.log('── typing during streaming')
await evaluate(`window.__typeLat = []; (() => {
  const ta = document.querySelector('.chat-input-container [contenteditable="true"], .chat-input-container textarea')
  ta.addEventListener('input', () => {
    const t0 = performance.now()
    requestAnimationFrame(() => window.__typeLat.push(Math.round(performance.now() - t0)))
  }, { once: true })
  return 1
})()`)
const ta = await evaluate(`(() => {
  const ta = document.querySelector('.chat-input-container [contenteditable="true"], .chat-input-container textarea')
  const r = ta.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
})()`)
await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: ta.x, y: ta.y, button: 'left', clickCount: 1 })
await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: ta.x, y: ta.y, button: 'left', clickCount: 1 })
const typeTs = Date.now()
for (const ch of 'typing while streaming abcdefgh') {
  await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch, unmodifiedText: ch, windowsVirtualKeyCode: ch.charCodeAt(0) })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, windowsVirtualKeyCode: ch.charCodeAt(0) })
  await sleep(100)
}
const typeLat = await evaluate(`window.__typeLat.slice()`)
console.log(`  key→paint during stream: ${JSON.stringify(typeLat)} (waited ${Date.now() - typeTs}ms wall)`)

console.log('── slash menu during streaming')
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
console.log(`  slash menu during stream: ${await evaluate('window.__slashLat')}ms`)
await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 })
await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 })

console.log('── wheel message list during streaming')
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

const stats = await pump  // 等泵完
console.log(`── stream pump done: ${JSON.stringify(stats.slowPumps.slice(0, 5))} | ${stats.pieces} pieces in ${stats.ms}ms`)

const frames = await evaluate(`window.__jank.frames.slice()`)
const loafs = frames.filter(f => f.dur >= 80)
console.log(`── LoAF≥80ms during stream+interactions: ${loafs.length}`)
for (const f of loafs.slice(0, 14)) {
  console.log(`  LoAF ${f.dur}ms` + (f.scripts.length ? '  ' + f.scripts.slice(0, 3).map(s => `${s.dur}ms ${s.invoker ? `[${s.invoker}]` : ''}${s.src}`).join(' | ') : ''))
}

// 清理：移除假消息并落盘
await evaluate(`(() => {
  const store = ${store}
  const s = store.sessions.find(x => x.id === ${JSON.stringify(SID)})
  const i = s.messages.findIndex(m => m.id === ${JSON.stringify(fakeId)})
  if (i >= 0) { s.messages.splice(i, 1); store.saveToStorageForSession(${JSON.stringify(SID)}) }
  return i
})()`)
console.log('cleanup: fake message removed')

ws.close()
process.exit(0)
