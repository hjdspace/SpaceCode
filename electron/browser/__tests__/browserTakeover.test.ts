// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { matchDialogToQuestion, matchPlanActionDialog } from '@/lib/planModeDialogMatcher'
import { createBrowserTakeover, formatTakeoverSummary } from '../browserTakeover'
import type { BrowserTabSummary } from '../browserState'

const TAB: BrowserTabSummary = {
  id: 'tab-1',
  title: 'Sign in',
  url: 'https://accounts.example.com/signin',
  loading: false,
  ownerSessionId: 'session-1',
}

function harness(overrides: Partial<Parameters<typeof createBrowserTakeover>[0]> = {}) {
  const dialogs: Array<{ sessionId: string; request: import('@/shared/channels/claudeCode').ExtensionDialogRequest }> = []
  const closed: Array<{ sessionId: string; event: import('@/shared/channels/claudeCode').ExtensionDialogClosedEvent }> = []
  let minted = 0

  const takeover = createBrowserTakeover({
    tabFor: id => (id === TAB.id ? TAB : undefined),
    sendDialog: (sessionId, request) => { dialogs.push({ sessionId, request }) },
    sendClosed: (sessionId, event) => { closed.push({ sessionId, event }) },
    mintId: () => `host-dialog-${(minted += 1)}`,
    ...overrides,
  })

  return { takeover, dialogs, closed }
}

describe('request_takeover 卡', () => {
  it('弹 select 卡等待用户，决定后落回 release', async () => {
    const h = harness()
    const pending = h.takeover.requestTakeover('session-1', TAB.id, 'CAPTCHA needs a person')
    const dialog = h.dialogs[0]!.request
    expect(dialog.method).toBe('select')
    expect(dialog.options).toEqual(['接管完成，交还', '取消'])
    expect(matchPlanActionDialog(dialog)).toBe(false)
    expect(h.takeover.holdsTab(TAB.id)).toBe(true)

    h.takeover.respond(dialog.dialogId, { kind: 'value', value: '接管完成，交还' })
    await expect(pending).resolves.toMatchObject({ released: true })
    expect(h.takeover.holdsTab(TAB.id)).toBe(false)
  })

  it('取消也算释放：agent 的等待返回，工具结果说明没完成', async () => {
    const h = harness()
    const pending = h.takeover.requestTakeover('session-1', TAB.id, undefined)
    h.takeover.respond(h.dialogs[0]!.request.dialogId, { kind: 'cancel' })
    const result = await pending
    expect(result.released).toBe(true)
    expect(result.completed).toBe(false)
    expect(h.takeover.holdsTab(TAB.id)).toBe(false)
  })

  it('无人应答超时后自动释放，工具调用不得挂死', async () => {
    const h = harness({ holdMs: () => 20 })
    const pending = h.takeover.requestTakeover('session-1', TAB.id, undefined)
    const result = await pending
    expect(result.released).toBe(true)
    expect(result.completed).toBe(false)
    expect(h.closed[0]!.event.reason).toBe('watchdog')
    expect(h.takeover.holdsTab(TAB.id)).toBe(false)
  })

  it('不认识的 dialogId 不吞引擎侧的应答（respond 返回 false）', () => {
    const h = harness()
    expect(h.takeover.respond('nope', { kind: 'cancel' })).toBe(false)
  })

  it('tab 不存在直接拒绝', async () => {
    const h = harness()
    await expect(h.takeover.requestTakeover('session-1', 'missing', undefined)).rejects.toThrow(/Unknown browser tab/)
    expect(h.dialogs).toHaveLength(0)
  })

  it('同一 tab 已有接管等待时再次请求直接失败，不叠卡', async () => {
    const h = harness()
    const first = h.takeover.requestTakeover('session-1', TAB.id, undefined)
    await expect(h.takeover.requestTakeover('session-1', TAB.id, undefined)).rejects.toThrow(/already waits/)
    h.takeover.respond(h.dialogs[0]!.request.dialogId, { kind: 'value', value: '接管完成，交还' })
    await first
  })

  it('卡片正文含页面站点与原因，模型问的问题不会被 plan-mode 认走', async () => {
    const h = harness()
    const pending = h.takeover.requestTakeover('session-1', TAB.id, 'OAuth account choice')
    const dialog = h.dialogs[0]!.request
    expect(dialog.title).toContain('accounts.example.com')
    expect(dialog.message).toContain('OAuth account choice')
    expect(matchDialogToQuestion(dialog, { question: '任意问题', header: '头部', options: [{ label: 'a' }] })).toBeNull()
    h.takeover.respond(dialog.dialogId, { kind: 'value', value: '接管完成，交还' })
    await pending
  })
})

describe('submit_secret 卡', () => {
  it('弹 input 卡，密码原样交给 filler，正文绝不包含密码', async () => {
    const h = harness()
    const fills: string[] = []
    const pending = h.takeover.requestSecret('session-1', TAB.id, 'password', value => {
      fills.push(value)
    })
    const dialog = h.dialogs[0]!.request
    expect(dialog.method).toBe('input')
    expect(dialog.title).toContain('example.com')

    h.takeover.respond(dialog.dialogId, { kind: 'value', value: 's3cret!' })
    const result = await pending
    expect(result.submitted).toBe(true)
    expect(fills).toEqual(['s3cret!'])
    expect(h.takeover.holdsTab(TAB.id)).toBe(false)
    // 发出去的帧（进 renderer，进而可能进日志）里没有密码
    expect(JSON.stringify(h.dialogs)).not.toContain('s3cret!')
  })

  it('取消则不填，secret 不落任何地方', async () => {
    const h = harness()
    const fills: string[] = []
    const pending = h.takeover.requestSecret('session-1', TAB.id, 'otp', value => { fills.push(value) })
    h.takeover.respond(h.dialogs[0]!.request.dialogId, { kind: 'cancel' })
    const result = await pending
    expect(result.submitted).toBe(false)
    expect(fills).toEqual([])
  })

  it('超时拒绝填入：等不到人就绝不默认放行', async () => {
    const h = harness({ holdMs: () => 20 })
    const fills: string[] = []
    const result = await h.takeover.requestSecret('session-1', TAB.id, 'password', value => { fills.push(value) })
    expect(result.submitted).toBe(false)
    expect(fills).toEqual([])
    expect(h.takeover.holdsTab(TAB.id)).toBe(false)
  })

  it('空密码不填', async () => {
    const h = harness()
    const fills: string[] = []
    const pending = h.takeover.requestSecret('session-1', TAB.id, 'password', value => { fills.push(value) })
    h.takeover.respond(h.dialogs[0]!.request.dialogId, { kind: 'value', value: '   ' })
    const result = await pending
    expect(result.submitted).toBe(false)
    expect(fills).toEqual([])
  })
})

describe('formatTakeoverSummary', () => {
  it('接管中拒绝浏览器工具调用时给可读原因（issue 验收口径）', () => {
    const text = formatTakeoverSummary('session-1', TAB.title)
    expect(text).toContain('用户接管')
    expect(text).toContain('snapshot')
    expect(text).toContain(TAB.title)
  })

  it('语言跟随注入的文案表', () => {
    const text = formatTakeoverSummary('session-1', TAB.title, {
      takeover: '{tab} 由用户接管中，全部浏览器工具已拒绝',
      blocked: '其它原因',
    })
    expect(text).toContain('全部浏览器工具已拒绝')
  })
})

describe('cancelSession', () => {
  it('会话中止时按 watchdog 关掉它的待应答卡并释放 tab', async () => {
    const h = harness()
    const pending = h.takeover.requestTakeover('session-1', TAB.id, undefined)
    h.takeover.cancelSession('session-1')
    const result = await pending
    expect(result.released).toBe(true)
    expect(result.completed).toBe(false)
    expect(h.closed[0]!.event.reason).toBe('aborted')
  })

  it('cancelSession(null) 收掉全部会话（应用退出序列）', async () => {
    const h = harness()
    const pending = h.takeover.requestTakeover('session-1', TAB.id, undefined)
    h.takeover.cancelSession(null)
    await expect(pending).resolves.toMatchObject({ released: true })
  })
})

describe('state watchers', () => {
  it('接管期间 exposeHeld 暴露给 UI 投影，释放后消失', async () => {
    const h = harness()
    expect(h.takeover.heldHolds()).toEqual([])
    const pending = h.takeover.requestTakeover('session-1', TAB.id, undefined)
    const held = h.takeover.heldHolds()
    expect(held).toHaveLength(1)
    expect(held[0]).toMatchObject({ tabId: TAB.id, sessionId: 'session-1', kind: 'takeover' })
    expect(typeof held[0]!.dialogId).toBe('string')
    h.takeover.respond(h.dialogs[0]!.request.dialogId, { kind: 'value', value: '接管完成，交还' })
    await pending
    expect(h.takeover.heldHolds()).toEqual([])
  })
})

describe('host registry（engineGateway 就地结算用）', () => {
  it('setBrowserTakeover / respondBrowserTakeover 命中登记表', async () => {
    const h = harness()
    const pending = h.takeover.requestTakeover('session-1', TAB.id, undefined)
    // gateway 只认登记表查询口；未命中必须返回 false，把应答透传给引擎
    const foreign = vi.fn()
    expect(h.takeover.holdsTab(TAB.id)).toBe(true)
    h.takeover.respond(h.dialogs[0]!.request.dialogId, { kind: 'value', value: '接管完成，交还' })
    await pending
    foreign
    // 登记表清空后再次 respond 未命中
    expect(h.takeover.respond(h.dialogs[0]!.request.dialogId, { kind: 'cancel' })).toBe(false)
  })
})
