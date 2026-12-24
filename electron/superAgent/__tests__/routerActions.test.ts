// @vitest-environment node
/**
 * Router 路由协议的严格解析（T21）。
 *
 * 与 Worker 的 Report 协议同一取向：只认带 info string 的围栏块，不解析自由
 * 文本里的 JSON；没有块是正常路径（纯闲聊），多个块是矛盾指令必须拒绝，
 * 字段越界/未知字段一律按协议失败，不猜意图。
 *
 * 协议形状是 `routes[]`（accept/attach/retry/status/notify/stop/ignore）而不是建单清单：
 * 工单目标由宿主带上人的原话，Router 只能给标题与 ≤30 字的路由说明。
 *
 * 字段级错误按条隔离：坏的那条进 `rejected`，同块其它指令照常执行（与原型 per-item
 * refused 同一取向）；根级错误（多块、坏 JSON、版本/根字段）仍然整块拒绝。
 */
import { describe, expect, it } from 'vitest'
import {
  MAX_ROUTE_NOTE_CHARS,
  MAX_ROUTE_NOTIFY_CHARS,
  MAX_ROUTER_PLAN_ROUTES,
  MAX_ROUTER_ROUTES,
  findSuperAgentRouteBlocks,
  parseSuperAgentRouteText,
} from '../routerActions'
import { isSuperAgentDomainError } from '../errors'

function fence(payload: unknown): string {
  return ['```super-agent:route', JSON.stringify(payload), '```'].join('\n')
}

describe('parseSuperAgentRouteText dependency plan', () => {
  it('parses ref/dependsOn and allows more than four accepts when every route has a ref', () => {
    const routes = Array.from({ length: MAX_ROUTER_ROUTES + 2 }, (_, index) => ({
      kind: 'accept',
      ref: `r${index}`,
      title: `issue ${index}`,
      ...(index > 0 ? { dependsOn: [`r${index - 1}`] } : {}),
    }))
    const parsed = parseSuperAgentRouteText(fence({ version: 2, routes }))

    expect(parsed.rejected).toEqual([])
    expect(parsed.routes).toHaveLength(MAX_ROUTER_ROUTES + 2)
    expect(parsed.routes[1]).toMatchObject({ kind: 'accept', ref: 'r1', dependsOn: ['r0'] })
  })

  it('still rejects more than four routes when they are not a ref-based plan', () => {
    const routes = Array.from({ length: MAX_ROUTER_ROUTES + 1 }, (_, index) => ({
      kind: 'accept',
      title: `issue ${index}`,
    }))
    expect(() => parseSuperAgentRouteText(fence({ version: 2, routes }))).toThrowError(
      expect.objectContaining({ code: 'routeInvalid', params: { field: 'routes.length' } }),
    )
  })

  it('rejects duplicate refs and dependency cycles as whole-block errors', () => {
    expect(() =>
      parseSuperAgentRouteText(
        fence({
          version: 2,
          routes: [
            { kind: 'accept', ref: 'a', title: 'A' },
            { kind: 'accept', ref: 'a', title: 'B' },
          ],
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'routeInvalid', params: { field: 'routes[1].ref' } }))

    expect(() =>
      parseSuperAgentRouteText(
        fence({
          version: 2,
          routes: [
            { kind: 'accept', ref: 'a', title: 'A', dependsOn: ['b'] },
            { kind: 'accept', ref: 'b', title: 'B', dependsOn: ['a'] },
          ],
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'routeInvalid', params: { field: 'routes.dependsOn' } }))
  })

  it('keeps an analysis ticket exclusive in its turn', () => {
    expect(
      parseSuperAgentRouteText(
        fence({
          version: 2,
          routes: [{ kind: 'accept', title: '分析依赖', planning: true }],
        }),
      ).routes[0],
    ).toMatchObject({ kind: 'accept', planning: true })

    expect(() =>
      parseSuperAgentRouteText(
        fence({
          version: 2,
          routes: [
            { kind: 'accept', title: '分析依赖', planning: true },
            { kind: 'accept', title: '顺手建一张' },
          ],
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'routeInvalid', params: { field: 'routes.planning' } }))
  })

  it('caps a dependency plan at MAX_ROUTER_PLAN_ROUTES', () => {
    const routes = Array.from({ length: MAX_ROUTER_PLAN_ROUTES + 1 }, (_, index) => ({
      kind: 'accept',
      ref: `r${index}`,
      title: `issue ${index}`,
    }))
    expect(() => parseSuperAgentRouteText(fence({ version: 2, routes }))).toThrowError(
      expect.objectContaining({ code: 'routeInvalid', params: { field: 'routes.length' } }),
    )
  })
})

describe('parseSuperAgentRouteText', () => {
  it('returns no routes for an ordinary reply', () => {
    expect(parseSuperAgentRouteText('你好，需要我做什么？')).toEqual({
      routes: [],
      rejected: [],
      raw: null,
    })
  })

  it('reads every kind and trims the fields', () => {
    const first = parseSuperAgentRouteText(
      `已安排。\n\n${fence({
        version: 2,
        routes: [
          { kind: ' accept ', title: ' 收口校验 ', note: ' 人点名了 validateField ' },
          { kind: 'attach', ticketId: ' ticket-1 ', note: '同一条追问' },
          { kind: 'retry', ticketId: 'ticket-2' },
          { kind: 'status', ticketId: 'ticket-3' },
        ],
      })}`,
    )
    expect(first.routes).toEqual([
      { kind: 'accept', title: '收口校验', note: '人点名了 validateField' },
      { kind: 'attach', ticketId: 'ticket-1', note: '同一条追问' },
      { kind: 'retry', ticketId: 'ticket-2' },
      { kind: 'status', ticketId: 'ticket-3' },
    ])
    expect(first.rejected).toEqual([])
    expect(first.raw).toContain('收口校验')

    const second = parseSuperAgentRouteText(
      fence({
        version: 2,
        routes: [
          { kind: 'notify', ticketId: 'ticket-4', text: ' 另一张单查到根因 ' },
          { kind: 'stop', ticketId: 'ticket-5' },
          { kind: 'ignore', reason: '普通讨论' },
        ],
      }),
    )
    expect(second.routes).toEqual([
      { kind: 'notify', ticketId: 'ticket-4', text: '另一张单查到根因' },
      { kind: 'stop', ticketId: 'ticket-5', note: null },
      { kind: 'ignore', reason: '普通讨论' },
    ])
    expect(second.rejected).toEqual([])
  })

  it('carries the external source triggerId on attach and rejects a blank one', () => {
    expect(
      parseSuperAgentRouteText(
        fence({ version: 2, routes: [{ kind: 'attach', ticketId: 'ticket-1', triggerId: ' trigger-9 ' }] }),
      ).routes,
    ).toEqual([{ kind: 'attach', ticketId: 'ticket-1', note: null, triggerId: 'trigger-9' }])

    const parsed = parseSuperAgentRouteText(
      fence({ version: 2, routes: [{ kind: 'attach', ticketId: 'ticket-1', triggerId: '  ' }] }),
    )
    expect(parsed.routes).toEqual([])
    expect(parsed.rejected).toEqual([
      { index: 0, kind: 'attach', code: 'routeInvalid', field: 'routes[0].triggerId' },
    ])
  })

  it('carries the ended ticket whose worker session an accept should resume', () => {
    expect(
      parseSuperAgentRouteText(
        fence({
          version: 2,
          routes: [{ kind: 'accept', title: '补充低覆盖模块', resumeTicketId: ' ticket-old ' }],
        }),
      ).routes,
    ).toEqual([
      { kind: 'accept', title: '补充低覆盖模块', note: null, resumeTicketId: 'ticket-old' },
    ])
  })

  it('omits the note when the router gives none', () => {
    expect(parseSuperAgentRouteText(fence({ version: 2, routes: [{ kind: 'accept', title: 'a' }] })))
      .toMatchObject({ routes: [{ kind: 'accept', title: 'a', note: null }] })
  })

  it('rejects more than one block instead of choosing one', () => {
    const text = `${fence({ version: 2, routes: [{ kind: 'accept', title: 'a' }] })}\n\n${fence({
      version: 2,
      routes: [{ kind: 'accept', title: 'c' }],
    })}`
    const err = (() => {
      try {
        parseSuperAgentRouteText(text)
        return null
      } catch (caught) {
        return caught
      }
    })()
    expect(isSuperAgentDomainError(err)).toBe(true)
    expect((err as { code: string }).code).toBe('routeNotUnique')
  })

  it('rejects root-level problems as a whole block', () => {
    const codes = ['routeUnparsable', 'routeInvalid', 'routeInvalid', 'routeInvalid']
    const payloads: string[] = [
      '```super-agent:route\n{not json}\n```',
      // version 1 的建单清单：目标写在 text 里，正是这次收掉的转述通道
      '```super-agent:route\n{"version":1,"tickets":[{"title":"a","text":"b"}]}\n```',
      '```super-agent:route\n{"version":2,"routes":[]}\n```',
      '```super-agent:route\n{"version":2,"routes":[{"kind":"accept","title":"a"}],"extra":1}\n```',
    ]
    payloads.forEach((raw, index) => {
      expect(() => parseSuperAgentRouteText(raw)).toThrowError()
      try {
        parseSuperAgentRouteText(raw)
      } catch (caught) {
        expect((caught as { code: string }).code).toBe(codes[index])
      }
    })
  })

  it('isolates field-level rejections per item instead of dropping the whole block', () => {
    const parsed = parseSuperAgentRouteText(
      fence({
        version: 2,
        routes: [
          { kind: 'accept', title: '好的那条' },
          { kind: 'accept' },
          { kind: 'accept', title: 'a', text: 'b' },
        ],
      }),
    )
    expect(parsed.routes).toEqual([{ kind: 'accept', title: '好的那条', note: null }])
    expect(parsed.rejected).toEqual([
      { index: 1, kind: 'accept', code: 'routeInvalid', field: 'routes[1].title' },
      { index: 2, kind: 'accept', code: 'routeInvalid', field: 'routes[2].text' },
    ])
  })

  it('rejects a kind that is unknown or mismatched with its fields', () => {
    const payloads = [
      { version: 2, routes: [{ kind: 'reopen', ticketId: 'ticket-1' }] },
      // attach/stop 没有工单号就无处可去；accept 的标题不能空
      { version: 2, routes: [{ kind: 'attach', note: '顺手挂上' }] },
      { version: 2, routes: [{ kind: 'stop' }] },
      { version: 2, routes: [{ kind: 'accept', title: '  ' }] },
    ]
    payloads.forEach((payload) => {
      const parsed = parseSuperAgentRouteText(fence(payload))
      expect(parsed.routes).toEqual([])
      expect(parsed.rejected).toHaveLength(1)
      expect(parsed.rejected[0]?.code).toBe('routeInvalid')
    })
  })

  it('refuses a note long enough to carry an implementation plan', () => {
    const note = 'x'.repeat(MAX_ROUTE_NOTE_CHARS + 1)
    const parsed = parseSuperAgentRouteText(
      fence({ version: 2, routes: [{ kind: 'accept', title: 'a', note }] }),
    )
    expect(parsed.routes).toEqual([])
    expect(parsed.rejected).toEqual([
      { index: 0, kind: 'accept', code: 'routeInvalid', field: 'routes[0].note.length' },
    ])
  })

  it('caps notify text so it cannot become a task brief', () => {
    const text = 'x'.repeat(MAX_ROUTE_NOTIFY_CHARS + 1)
    const parsed = parseSuperAgentRouteText(
      fence({ version: 2, routes: [{ kind: 'notify', ticketId: 'ticket-1', text }] }),
    )
    expect(parsed.routes).toEqual([])
    expect(parsed.rejected).toEqual([
      { index: 0, kind: 'notify', code: 'routeInvalid', field: 'routes[0].text.length' },
    ])
  })

  it('requires ticketId on status and notify', () => {
    const parsed = parseSuperAgentRouteText(
      fence({
        version: 2,
        routes: [
          { kind: 'status' },
          { kind: 'notify', text: '只有事实没有工单' },
        ],
      }),
    )
    expect(parsed.routes).toEqual([])
    expect(parsed.rejected.map((rejection) => rejection.field)).toEqual([
      'routes[0].ticketId',
      'routes[1].ticketId',
    ])
  })

  it('rejects more routes than the cap allows', () => {
    const routes = Array.from({ length: MAX_ROUTER_ROUTES + 1 }, (_, i) => ({
      kind: 'accept',
      title: `t${i}`,
    }))
    expect(() => parseSuperAgentRouteText(fence({ version: 2, routes }))).toThrowError()
  })

  it('finds every block for auditing without validating them', () => {
    expect(findSuperAgentRouteBlocks('no block here')).toEqual([])
    expect(findSuperAgentRouteBlocks(fence({ version: 2, routes: [] }))).toHaveLength(1)
  })
})
