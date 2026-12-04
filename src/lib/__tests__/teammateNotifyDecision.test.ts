import { describe, expect, it } from 'vitest'
import {
  decideTeammateNotification,
  type TeammateNotifyInput,
} from '../teammateNotifyDecision'

describe('decideTeammateNotification', () => {
  // ── 辅助构造函数 ──────────────────────────────────────────────
  const baseInput = (
    overrides: Partial<TeammateNotifyInput> = {},
  ): TeammateNotifyInput => ({
    teammateId: 'tm-1',
    sessionId: 'sess-1',
    prevState: 'idle',
    currentState: 'idle',
    isDmActive: false,
    notifiedKinds: new Set<string>(),
    ...overrides,
  })

  // ── 1. 等待事件 → 通知 ───────────────────────────────────────
  it('notifies when teammate enters waiting state from non-waiting', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'working',
        currentState: 'waiting',
      }),
    )

    expect(result.action).toBe('notify')
    if (result.action !== 'notify') return
    expect(result.kind).toBe('waiting')
    expect(result.sessionId).toBe('sess-1')
  })

  it('does not notify when teammate was already waiting (no state transition)', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'waiting',
        currentState: 'waiting',
      }),
    )

    expect(result.action).toBe('skip')
  })

  // ── 2. 失败事件 → 通知 ───────────────────────────────────────
  it('notifies when teammate enters failed state from non-failed', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'working',
        currentState: 'failed',
      }),
    )

    expect(result.action).toBe('notify')
    if (result.action !== 'notify') return
    expect(result.kind).toBe('failed')
    expect(result.sessionId).toBe('sess-1')
  })

  it('does not notify when teammate was already failed', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'failed',
        currentState: 'failed',
      }),
    )

    expect(result.action).toBe('skip')
  })

  // ── 3. 普通回复 → 不通知 ─────────────────────────────────────
  it('does not notify on normal reply (idle transition from working)', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'working',
        currentState: 'idle',
      }),
    )

    expect(result.action).toBe('skip')
  })

  it('does not notify when teammate enters responded state', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'working',
        currentState: 'responded',
      }),
    )

    expect(result.action).toBe('skip')
  })

  it('does not notify when teammate enters asleep state', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'working',
        currentState: 'asleep',
      }),
    )

    expect(result.action).toBe('skip')
  })

  // ── 4. DM 在前台时抑制通知 ───────────────────────────────────
  it('suppresses notification when DM is active (in foreground)', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'working',
        currentState: 'waiting',
        isDmActive: true,
      }),
    )

    expect(result.action).toBe('suppress')
  })

  it('suppresses failed notification when DM is active', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'working',
        currentState: 'failed',
        isDmActive: true,
      }),
    )

    expect(result.action).toBe('suppress')
  })

  // ── 5. 去重：同类别在窗口内不重复 ───────────────────────────
  it('deduplicates waiting notification within the dedup window', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'idle',
        currentState: 'waiting',
        notifiedKinds: new Set(['tm-1:waiting']),
      }),
    )

    expect(result.action).toBe('skip')
  })

  it('deduplicates failed notification within the dedup window', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'idle',
        currentState: 'failed',
        notifiedKinds: new Set(['tm-1:failed']),
      }),
    )

    expect(result.action).toBe('skip')
  })

  // ── 6. waiting→failed 也触发通知（失败是更紧急的） ─────────
  it('notifies when teammate transitions from waiting to failed', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'waiting',
        currentState: 'failed',
      }),
    )

    expect(result.action).toBe('notify')
    if (result.action !== 'notify') return
    expect(result.kind).toBe('failed')
  })

  // ── 7. failed→waiting 也触发通知（用户需要介入） ───────────
  it('notifies when teammate transitions from failed to waiting', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'failed',
        currentState: 'waiting',
      }),
    )

    expect(result.action).toBe('notify')
    if (result.action !== 'notify') return
    expect(result.kind).toBe('waiting')
  })

  // ── 8. 归档队友不通知 ───────────────────────────────────────
  it('does not notify for archived teammate (archivedAt set)', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'working',
        currentState: 'waiting',
        archivedAt: '2024-01-01T00:00:00Z',
      }),
    )

    expect(result.action).toBe('skip')
  })

  // ── 9. 通知 action 为 notify 时包含 dedupKey ───────────────
  it('returns dedupKey when action is notify', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'working',
        currentState: 'waiting',
      }),
    )

    expect(result.action).toBe('notify')
    if (result.action !== 'notify') return
    expect(result.dedupKey).toBe('tm-1:waiting')
  })

  it('returns dedupKey for failed notification', () => {
    const result = decideTeammateNotification(
      baseInput({
        prevState: 'working',
        currentState: 'failed',
      }),
    )

    expect(result.action).toBe('notify')
    if (result.action !== 'notify') return
    expect(result.dedupKey).toBe('tm-1:failed')
  })
})
