// @vitest-environment node
/**
 * 分析票的依赖计划协议（P3）。
 *
 * 与 Report/Route 同一取向：只认带 info string 的围栏；多个块、坏 JSON、未知
 * 字段、重复 ref、悬空依赖、环都整块拒绝。没有块是普通 Worker 的正常路径。
 */
import { describe, expect, it } from 'vitest'
import { parseSuperAgentPlanText } from '../planParser'
import { MAX_PLAN_ITEMS } from '../domain/plans'

function fence(payload: unknown): string {
  return ['```super-agent:plan', JSON.stringify(payload), '```'].join('\n')
}

describe('parseSuperAgentPlanText', () => {
  it('returns null for an ordinary worker message', () => {
    expect(parseSuperAgentPlanText('做完了，报告在下面。')).toBeNull()
  })

  it('parses refs and dependsOn', () => {
    const parsed = parseSuperAgentPlanText(
      fence({
        version: 1,
        items: [
          { ref: 'i12', title: '处理 #12', scope: 'https://github.com/o/r/issues/12' },
          {
            ref: 'i15',
            title: '处理 #15',
            scope: 'https://github.com/o/r/issues/15',
            dependsOn: ['i12'],
          },
        ],
      }),
    )

    expect(parsed?.items).toEqual([
      { ref: 'i12', title: '处理 #12', scope: 'https://github.com/o/r/issues/12', dependsOn: [] },
      {
        ref: 'i15',
        title: '处理 #15',
        scope: 'https://github.com/o/r/issues/15',
        dependsOn: ['i12'],
      },
    ])
  })

  it('rejects duplicated fences and invalid JSON', () => {
    expect(() =>
      parseSuperAgentPlanText(
        [
          fence({ version: 1, items: [{ ref: 'a', title: 'A', scope: 'x' }] }),
          fence({ version: 1, items: [] }),
        ].join('\n'),
      ),
    ).toThrowError(expect.objectContaining({ code: 'planNotUnique' }))

    expect(() => parseSuperAgentPlanText('```super-agent:plan\n{not json}\n```')).toThrowError(
      expect.objectContaining({ code: 'planUnparsable' }),
    )
  })

  it('rejects unknown fields, duplicate refs and dangling dependencies', () => {
    expect(() =>
      parseSuperAgentPlanText(
        fence({ version: 1, items: [{ ref: 'a', title: 'A', scope: 'x', plan: 'nope' }] }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'planInvalid' }))

    expect(() =>
      parseSuperAgentPlanText(
        fence({
          version: 1,
          items: [
            { ref: 'a', title: 'A', scope: 'x' },
            { ref: 'a', title: 'B', scope: 'y' },
          ],
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'planInvalid' }))

    expect(() =>
      parseSuperAgentPlanText(
        fence({ version: 1, items: [{ ref: 'a', title: 'A', scope: 'x', dependsOn: ['b'] }] }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'planInvalid' }))
  })

  it('rejects dependency cycles', () => {
    expect(() =>
      parseSuperAgentPlanText(
        fence({
          version: 1,
          items: [
            { ref: 'a', title: 'A', scope: 'x', dependsOn: ['b'] },
            { ref: 'b', title: 'B', scope: 'y', dependsOn: ['a'] },
          ],
        }),
      ),
    ).toThrowError(expect.objectContaining({ code: 'planInvalid' }))
  })

  it('caps the plan at MAX_PLAN_ITEMS', () => {
    const items = Array.from({ length: MAX_PLAN_ITEMS + 1 }, (_, index) => ({
      ref: `r${index}`,
      title: `issue ${index}`,
      scope: `#${index}`,
    }))
    expect(() => parseSuperAgentPlanText(fence({ version: 1, items }))).toThrowError(
      expect.objectContaining({ code: 'planInvalid', params: { field: 'items.length' } }),
    )
  })
})
