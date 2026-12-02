/**
 * 旧 Super Agent 项目状态的固定样例（PA-02 #131）。
 *
 * 形状与 `electron/superAgent/model.ts` 的 `SuperAgentDomainState` 对齐：
 * 快照式 WAL 的每条事务把完整领域状态放进 `events[0]`，`state.json` 是同一投影。
 * 这里只放导入关心的五类事实，外加少量原样保留字段用于验证 payload 保真。
 */

export const LEGACY_PROJECT_KEY = 'a1b2c3d4e5f60708'
export const LEGACY_REPO_ROOT = 'D:/repos/legacy-project'

export const LEGACY_IMPORT_NOW = '2026-03-01T00:00:00.000Z'

function baseTicket(ticketId: string, title: string, state: 'open' | 'ended') {
  return {
    ticketId,
    title,
    state,
    createdAt: '2026-01-01T00:00:00.000Z',
    origin: { triggerId: `trigger-${ticketId}`, triggerIds: [`trigger-${ticketId}`] },
    mandateId: `mandate-${ticketId}`,
    threadId: `thread-${ticketId}`,
    assignmentIds: [`assignment-${ticketId}`],
    inputIds: [`input-${ticketId}`],
    answers: [],
    attentionId: null,
    execution: {
      name: 'Worker',
      directory: LEGACY_REPO_ROOT,
      assignmentId: `assignment-${ticketId}`,
    },
    follows: [],
    delivery: null,
    undelivered: [],
    reviewRemindedAt: null,
    ended:
      state === 'ended'
        ? {
            at: '2026-01-02T00:00:00.000Z',
            by: 'user' as const,
            outcome: 'completed' as const,
            reason: 'accepted',
          }
        : null,
  }
}

/** 默认事务序号（供 state.json 使用，可被测试覆盖以模拟 events 更新）。 */
export const LEGACY_STATE_LAST_SEQ = 10

export function createLegacyDomainState(ticket1Title = 'Fix login'): Record<string, unknown> {
  return {
    seq: 12,
    triggers: {
      'trigger-ticket-1': { triggerId: 'trigger-ticket-1', key: 'k1', ordinal: 1, source: 'desktop' },
    },
    threads: {
      'thread-ticket-1': { threadId: 'thread-ticket-1', source: 'desktop', triggerIds: ['trigger-ticket-1'] },
    },
    tickets: {
      'ticket-1': baseTicket('ticket-1', ticket1Title, 'open'),
      'ticket-2': baseTicket('ticket-2', 'Old task', 'ended'),
    },
    assignments: {
      'assignment-ticket-1': {
        assignmentId: 'assignment-ticket-1',
        ticketId: 'ticket-1',
        generation: 1,
        state: 'running',
        createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: '2026-01-01T00:00:01.000Z',
        endedAt: null,
        endedReason: null,
        createdOrdinal: 2,
        endedOrdinal: null,
        report: null,
        deliveredAt: null,
        idleAt: null,
      },
      'assignment-ticket-2': {
        assignmentId: 'assignment-ticket-2',
        ticketId: 'ticket-2',
        generation: 1,
        state: 'ended',
        createdAt: '2026-01-01T00:00:00.000Z',
        startedAt: '2026-01-01T00:00:01.000Z',
        endedAt: '2026-01-02T00:00:00.000Z',
        endedReason: 'completed',
        createdOrdinal: 3,
        endedOrdinal: 4,
        report: null,
        deliveredAt: null,
        idleAt: null,
      },
    },
    decisions: {},
    inputs: {
      'input-ticket-1': {
        inputId: 'input-ticket-1',
        ticketId: 'ticket-1',
        ordinal: 1,
        kind: 'trigger',
        status: 'read',
        human: true,
        context: false,
        note: null,
        text: 'Please fix login',
        triggerId: 'trigger-ticket-1',
        requestId: 'req-1',
        at: '2026-01-01T00:00:00.000Z',
        readAt: '2026-01-01T00:00:02.000Z',
        deliveredTo: 'session-1',
        deliveredAt: '2026-01-01T00:00:01.000Z',
        releasedAt: null,
      },
      'input-ticket-2': {
        inputId: 'input-ticket-2',
        ticketId: 'ticket-2',
        ordinal: 2,
        kind: 'text',
        status: 'read',
        human: true,
        context: false,
        note: null,
        text: 'Old message',
        triggerId: null,
        requestId: 'req-2',
        at: '2026-01-01T00:00:00.000Z',
        readAt: '2026-01-01T00:00:02.000Z',
        deliveredTo: 'session-2',
        deliveredAt: '2026-01-01T00:00:01.000Z',
        releasedAt: null,
      },
    },
    mandates: {},
    reports: {
      'report-1': {
        reportId: 'report-1',
        assignmentId: 'assignment-ticket-1',
        ticketId: 'ticket-1',
        ordinal: 3,
        kind: 'progress',
        summary: 'Halfway',
        at: '2026-01-01T01:00:00.000Z',
        question: null,
        askedBy: null,
        answers: [],
        details: null,
        artifacts: [],
      },
      'report-2': {
        reportId: 'report-2',
        assignmentId: 'assignment-ticket-2',
        ticketId: 'ticket-2',
        ordinal: 4,
        kind: 'ready',
        summary: 'Done',
        at: '2026-01-02T00:00:00.000Z',
        question: null,
        askedBy: null,
        answers: [],
        details: null,
        artifacts: [],
      },
    },
    attentions: {
      'attention-1': {
        attentionId: 'attention-1',
        ticketId: 'ticket-1',
        assignmentId: 'assignment-ticket-1',
        kind: 'question',
        question: 'Which environment?',
        askedBy: 'worker',
        askedAt: '2026-01-01T02:00:00.000Z',
        status: 'open',
        answers: [],
        answeredAt: null,
        sessionId: 'session-1',
        requestId: 'perm-1',
      },
    },
    idempotency: {},
    handbacks: [],
    paused: false,
    pausedAt: null,
    executionPolicy: { mode: 'serial', maxWorkers: 1, worktree: 'none' },
    policy: { version: 1, acceptMode: 'off', rules: [], admissions: [] },
    evals: {},
    outbox: {},
    workerActions: [],
  }
}

export function createLegacyStateFile(
  state: Record<string, unknown> = createLegacyDomainState(),
  lastSeq = LEGACY_STATE_LAST_SEQ,
): Record<string, unknown> {
  return { schemaVersion: 2, lastSeq, state }
}

/** 一条符合 WAL 事务格式的事件行；`events[0]` 是完整领域状态。 */
export function createLegacyEventLine(
  state: Record<string, unknown>,
  seq: number,
  at = '2026-01-01T00:10:00.000Z',
): string {
  return JSON.stringify({ seq, at, events: [state], effects: [], outbox: [] })
}
