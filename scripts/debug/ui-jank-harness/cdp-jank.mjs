// UI 卡顿归因 harness：附着 CDP（REMOTE_DEBUGGING_PORT=9333），注入长任务观察器，
// 用真实 Input 事件驱动「切会话 / 打字 / 斜杠菜单 / 滚消息 / 滚会话列表」，
// 按 Long Animation Frame 归因（脚本来源 + invoker）打印报告。
//
// 用法: node scripts/debug/ui-jank-harness/cdp-jank.mjs [--label NAME]
// 前提: REMOTE_DEBUGGING_PORT=9333 npm run electron:dev 已在跑

import { setTimeout as sleep } from 'node:timers/promises'

const CDP_PORT = 9333
const label = (() => {
  const i = process.argv.indexOf('--label')
  return i > 0 ? process.argv[i + 1] : 'run'
})()

// ---------- CDP ----------
async function findPageTarget() {
  const res = await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)
  const targets = await res.json()
  const page = targets.find(t => t.type === 'page' && /127\.0\.0\.1:5173|localhost:5173/.test(t.url))
  if (!page) throw new Error(`no app page target; targets=${targets.map(t => t.type + ':' + t.url).join(' | ')}`)
  return page
}

const page = await findPageTarget()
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
  const r = await send('Runtime.evaluate', {
    expression, awaitPromise, returnByValue: true,
  })
  if (r.exceptionDetails) throw new Error('page exception: ' + JSON.stringify(r.exceptionDetails.exception?.description ?? r.exceptionDetails))
  return r.result.value
}

// ---------- 页面内观察器 ----------
const INSTRUMENT = `(() => {
  if (window.__jank) return 'already'
  const log = { frames: [], longtasks: [] }
  window.__jank = log
  // Long Animation Frame: duration + 脚本归因
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) {
        const scripts = (e.scripts || []).map(s => ({
          src: (s.sourceURL || '').replace(/^.*\\//, '') + ':' + s.sourceFunctionName,
          dur: Math.round(s.duration),
          invoker: s.invoker || '',
        })).filter(s => s.dur > 2)
        log.frames.push({
          start: Math.round(e.startTime), dur: Math.round(e.duration),
          style: Math.round(e.styleAndLayoutStart > 0 ? e.duration - (e.styleAndLayoutStart - e.startTime) : 0),
          renderStart: Math.round(e.renderStart > 0 ? e.renderStart - e.startTime : 0),
          scripts,
        })
      }
    }).observe({ type: 'long-animation-frame', buffered: false })
  } catch {}
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) log.longtasks.push({ start: Math.round(e.startTime), dur: Math.round(e.duration) })
  }).observe({ type: 'longtask', buffered: false })
  // rAF 帧间隔（>80ms 记录，感知卡顿）
  let last = performance.now()
  const tick = (t) => { if (t - last > 80) log.frames.push({ gap: Math.round(t - last), at: Math.round(t) }); last = t; requestAnimationFrame(tick) }
  requestAnimationFrame(tick)
  return 'ok'
})()`

// ---------- 动作驱动 ----------
const PHASE_SEP = '----------------------------------------'

async function startPhase(name) {
  await evaluate(`window.__jank.phase = ${JSON.stringify({ name, at: Date.now() })}; (window.__jank.frames.length = 0, window.__jank.longtasks.length = 0, window.__jank.t0 = performance.now(), 1)`)
  console.log(`\n${PHASE_SEP}\n▶ ${name}`)
}

async function endPhase() {
  const r = await evaluate(`(() => {
    const j = window.__jank
    const t1 = performance.now()
    return { elapsed: Math.round(t1 - j.t0), frames: j.frames.slice(), longtasks: j.longtasks.slice() }
  })()`)
  return r
}

function report(r, { showAll = false } = {}) {
  const worst = r.frames.filter(f => f.dur !== undefined || f.gap !== undefined)
  const loafs = worst.filter(f => f.dur !== undefined)
  const gaps = worst.filter(f => f.gap !== undefined)
  const tasks = r.longtasks
  console.log(`  elapsed ${r.elapsed}ms | LoAF ${loafs.length} | gaps>80ms ${gaps.length} | longtask ${tasks.length}`)
  for (const f of loafs.slice(0, 12)) {
    console.log(`  LoAF ${f.dur}ms @${f.start} (style/render tail ${Math.max(0, f.style)}ms)`)
    for (const s of f.scripts.slice(0, 5)) console.log(`    - ${s.dur}ms ${s.invoker ? `[${s.invoker}] ` : ''}${s.src}`)
  }
  for (const g of gaps.slice(0, 8)) console.log(`  gap ${g.gap}ms @${g.at}`)
  for (const t of tasks.slice(0, 8)) console.log(`  longtask ${t.dur}ms @${t.start}`)
}

// 1. 环境底噪
await evaluate(INSTRUMENT)
console.log(`[${label}] attached: ${page.url}`)

await startPhase('ambient idle (10s)')
await sleep(10000)
report(await endPhase())

// 2. 切换会话（固定目标，跨 commit 可比：大会话 4182a008 + 中会话 0cb51683）
{
  const ids = await evaluate(`(() => {
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    const s = pinia._s.get('chatSession')
    return { current: s.currentSessionId, count: (s.sessions||[]).length }
  })()`)
  console.log(`  current=${(ids.current||'').slice(0,8)} total=${ids.count}`)
  const TARGETS = [
    { id: '0cb51683-9583-4be6-b834-fb977dcf7772', name: 'medium' },
    { id: '4182a008-60bc-4821-a245-19f297d91010', name: 'big(9.6MB jsonl)' },
    { id: '0cb51683-9583-4be6-b834-fb977dcf7772', name: 'medium(again)' },
  ]
  for (const t of TARGETS) {
    await startPhase(`selectSession ${t.name} (${t.id.slice(0, 8)})`)
    await evaluate(`(async () => {
      const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
      await pinia._s.get('chatSession').selectSession(${JSON.stringify(t.id)})
      return true
    })()`, true)
    await sleep(2500)
    report(await endPhase())
  }
  // 打字/滚动阶段前先挂回大会话
  await evaluate(`(async () => {
    const pinia = document.querySelector('#app').__vue_app__.config.globalProperties.$pinia
    await pinia._s.get('chatSession').selectSession('4182a008-60bc-4821-a245-19f297d91010')
    return true
  })()`, true)
  await sleep(2000)
}

// 3. 输入框打字（真实按键）
const inputInfo = await evaluate(`(() => {
  const ta = document.querySelector('.chat-input-container textarea, .chat-input-container [contenteditable="true"]')
  if (!ta) return null
  const r = ta.getBoundingClientRect()
  return { tag: ta.tagName, x: r.x + r.width / 2, y: r.y + r.height / 2 }
})()`)
if (!inputInfo) {
  console.log('\n!! input box not found — is chat panel visible?')
} else {
  console.log(`\n${PHASE_SEP}\n▶ typing (real key events into ${inputInfo.tag})`)
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: inputInfo.x, y: inputInfo.y, button: 'left', clickCount: 1 })
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: inputInfo.x, y: inputInfo.y, button: 'left', clickCount: 1 })
  await evaluate(`window.__jank.frames.length = 0; window.__jank.longtasks.length = 0; window.__jank.t0 = performance.now();
    (() => {
      const ta = document.querySelector('.chat-input-container textarea, .chat-input-container [contenteditable="true"]')
      window.__keyLat = []; window.__jank.keyLat = window.__keyLat
      ta.addEventListener('input', () => {
        const t0 = performance.now()
        requestAnimationFrame(() => { if (window.__keyLat) window.__keyLat.push({ lat: Math.round(performance.now() - t0) }) })
      }, { once: false })
    })(); 1`)
  const text = 'the quick brown fox jumps over'
  for (const ch of text) {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', text: ch, key: ch, unmodifiedText: ch, windowsVirtualKeyCode: ch.charCodeAt(0) })
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: ch, windowsVirtualKeyCode: ch.charCodeAt(0) })
    await sleep(60)
  }
  // key→paint 延迟：页面内在 rAF 里采样
  const r = await evaluate(`(() => { const j = window.__jank; return { elapsed: Math.round(performance.now() - j.t0), frames: j.frames.slice(), longtasks: j.longtasks.slice(), keyLat: window.__keyLat.slice() } })()`)
  report(r)
  const lats = r.keyLat.map(k => k.lat).sort((a, b) => a - b)
  if (lats.length) console.log(`  key→paint ms: p50 ${lats[Math.floor(lats.length * .5)]} p90 ${lats[Math.floor(lats.length * .9)]} max ${lats[lats.length - 1]}`)
}

// 4. 斜杠菜单弹出延迟
if (inputInfo) {
  await startPhase('slash menu open (type "/" then "ba")')
  for (const ev of [
    { type: 'keyDown', key: 'Escape' }, { type: 'keyUp', key: 'Escape' },
  ]) await send('Input.dispatchKeyEvent', { ...ev, windowsVirtualKeyCode: 27 })
  // 清空输入（contenteditable：select all + delete）
  await evaluate(`(() => { const ta = document.querySelector('.chat-input-container textarea, .chat-input-container [contenteditable="true"]'); if (!ta) return; ta.focus(); document.execCommand('selectAll'); document.execCommand('delete'); return 1 })()`)
  await sleep(300)
  await evaluate(`(() => {
    window.__slashT0 = performance.now()
    const poll = () => {
      const m = document.querySelector('.slash-command-menu')
      // fixed 定位元素 offsetParent 恒为 null，用可见盒判定
      if (m && m.getBoundingClientRect().width > 0) { window.__slashLat = performance.now() - window.__slashT0; return }
      if (performance.now() - window.__slashT0 > 5000) { window.__slashLat = -1; return }
      requestAnimationFrame(poll)
    }
    requestAnimationFrame(poll); return 1
  })()`)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', text: '/', key: '/', unmodifiedText: '/', windowsVirtualKeyCode: 191 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: '/', windowsVirtualKeyCode: 191 })
  await sleep(400)
  const lat = await evaluate(`window.__slashLat`)
  console.log(`  slash menu appeared in: ${lat === -1 ? 'NEVER (>5s)' : Math.round(lat) + 'ms'}`)
  report(await endPhase())
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', windowsVirtualKeyCode: 27 })
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', windowsVirtualKeyCode: 27 })
}

// 5. 滚动消息列表
async function wheelPhase(name, selector) {
  const box = await evaluate(`(() => {
    let el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    // 找到可滚动的祖先
    while (el && el.scrollHeight <= el.clientHeight + 4) el = el.parentElement
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: Math.min(r.y + r.height - 40, r.y + r.height / 2), canScroll: el.scrollHeight > el.clientHeight }
  })()`)
  if (!box) { console.log(`\n${name}: selector not scrollable, skip`); return }
  await startPhase(`${name} (wheel x${box.canScroll ? 'scrollable' : 'NOT scrollable'})`)
  for (let i = 0; i < 25; i++) {
    await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: box.x, y: box.y, deltaX: 0, deltaY: 120 })
    await sleep(70)
  }
  report(await endPhase())
}
await wheelPhase('scroll message list', '.chat-messages, .messages-container, .chat-panel .message-list, #messages-container, .message-list')
await wheelPhase('scroll session list', '.session-list, .session-list-container, .history-session-list')

console.log(`\n${PHASE_SEP}\n[${label}] done`)
ws.close()
process.exit(0)
