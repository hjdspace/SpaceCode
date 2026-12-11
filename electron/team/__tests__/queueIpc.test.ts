// @vitest-environment node
/**
 * 队列域 IPC 信封（#162）：只钉 handler 的对外承诺。
 *
 *  - snapshot 返回 `ok:true` 信封（空库 = 空数组，不是报错）；
 *  - command 写入成功后返回值形态正确（enqueue 带回 delivery）；
 *  - 形态非法的命令得到 `ok:false` 稳定错误，不向渲染层抛异常。
 *
 * ipcMain 在 node 测试环境不可用：与 teamIpc.test 同构，用 probe 记录注册，
 * 直接调用注册的 handler 验证信封。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const probe = vi.hoisted(() => ({
  handlers: {} as Record<string, (...args: unknown[]) => unknown>,
  handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
    probe.handlers[channel] = handler
  }),
  send: vi.fn(),
}))

vi.mock('electron', () => ({
  ipcMain: { handle: probe.handle },
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: probe.send } }],
  },
  app: { getPath: () => tmpdir() },
}))

vi.mock('../../infra/logger', () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  debug: vi.fn(),
}))

import { openTeamDatabase, type TeamDatabase } from '../database'
import { registerQueueIPCHandlers } from '../queueIpc'
import { QUEUE_PREFIX, type QueueResult, type QueueSnapshot } from '@/shared/channels/queue'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

beforeEach(() => {
  for (const key of Object.keys(probe.handlers)) delete probe.handlers[key]
  probe.send.mockClear()
})

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const SESSION_ID = '11111111-2222-5333-8444-555555555555'

function makeDatabase(): TeamDatabase {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-queue-ipc-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return db
}

/** registerHandlers 的 wrapper 第一参是 ipcMain event，业务参数在其后（与 teamIpc.test 同构）。 */
function invoke(method: string, ...args: unknown[]): Promise<QueueResult<unknown>> {
  const handler = probe.handlers[`${QUEUE_PREFIX}${method}`] as (...a: unknown[]) => QueueResult<unknown>
  return Promise.resolve(handler(null, ...args))
}

describe('queue IPC 信封', () => {
  it('snapshot 对空会话返回 ok:true + 空数组；写命令后快照带该条', async () => {
    const db = makeDatabase()
    registerQueueIPCHandlers(db)

    const empty = await invoke('snapshot', SESSION_ID) as QueueResult<QueueSnapshot>
    expect(empty.ok).toBe(true)
    if (empty.ok) {
      expect(empty.value.sessionId).toBe(SESSION_ID)
      expect(empty.value.deliveries).toEqual([])
    }

    const enqueued = await invoke('command', {
      type: 'queue.enqueue',
      sessionId: SESSION_ID,
      id: 'd-1',
      idempotencyKey: 'key-1',
      payload: { content: '补充', attachments: [], images: [], priority: 'later' },
    }) as QueueResult<{ delivery: { id: string } | null }>
    expect(enqueued.ok).toBe(true)
    if (enqueued.ok) expect(enqueued.value.delivery?.id).toBe('d-1')

    // 写命令成功 → 广播通道收到最新快照
    expect(probe.send).toHaveBeenCalled()
    const after = await invoke('snapshot', SESSION_ID) as QueueResult<QueueSnapshot>
    expect(after.ok).toBe(true)
    if (after.ok) expect(after.value.deliveries.map(d => d.id)).toEqual(['d-1'])
  })

  it('形态非法的命令回 ok:false 稳定错误（不向渲染层抛异常）', async () => {
    const db = makeDatabase()
    registerQueueIPCHandlers(db)

    const bad = await invoke('command', { type: 'queue.enqueue' }) as QueueResult<unknown>
    expect(bad.ok).toBe(false)
    if (!bad.ok) {
      // 队列命令抛的是普通 Error（非领域错误）：serializeTeamError 压成
      // known=false 的通用信封 —— 稳定形态不变，只是没有专属文案。
      expect(typeof bad.error.code).toBe('string')
      expect(typeof bad.error.i18nKey).toBe('string')
    }
  })
})
