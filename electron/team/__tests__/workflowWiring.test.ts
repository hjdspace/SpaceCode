// @vitest-environment node
/**
 * #163 工作流宿主接线测试：运行收口回调与频道消息回调。
 *
 * 这两个回调是主进程接事件触发的唯一接缝 —— 收口只在终态通知一次，
 * 频道消息在落库后带上频道名/团队/消息 id 通知宿主。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { openTeamDatabase, type TeamDatabase } from '../database'
import { createTeamService, type ChannelMessageSentInfo } from '../service'
import type { WorkflowRunSummary } from '@/shared/channels/team'

const tempDirs: string[] = []
const openDatabases: TeamDatabase[] = []

function makeService(options: {
  stepRunner: Parameters<typeof createTeamService>[0]['stepRunner']
  onWorkflowRunSettled?: (run: WorkflowRunSummary) => void
  onChannelMessageSent?: (message: ChannelMessageSentInfo) => void
}) {
  const dir = mkdtempSync(join(tmpdir(), 'spacecode-wf-wiring-'))
  tempDirs.push(dir)
  const db = openTeamDatabase({ userDataDir: dir })
  openDatabases.push(db)
  return createTeamService({
    db,
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    newWorkflowId: () => 'wf-wiring-1',
    newWorkflowRunId: () => 'run-wiring-1',
    ...options,
  })
}

afterEach(() => {
  while (openDatabases.length > 0) openDatabases.pop()!.close()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('workflow host wiring', () => {
  it('Run 进入终态时只通知一次，待审批阶段不提前通知', async () => {
    const settled = vi.fn()
    const service = makeService({
      stepRunner: async () => ({ status: 'completed' as const, outputSummary: 'ok' }),
      onWorkflowRunSettled: settled,
    })

    service.execute({
      type: 'team.workflow.create',
      name: 'Deploy WF',
      steps: [
        { kind: 'teammate', teammateId: 'tm-1', instruction: 'Build' },
        { kind: 'approval', instruction: 'Approve deploy?' },
      ],
    })

    const paused = await service.executeAsync({
      type: 'team.workflow.run',
      workflowId: 'wf-wiring-1',
    }) as WorkflowRunSummary
    expect(paused.state).toBe('awaiting_approval')
    expect(settled).not.toHaveBeenCalled()

    const approved = await service.executeAsync({
      type: 'team.workflow.run.approve',
      runId: 'run-wiring-1',
      response: 'approved',
    }) as WorkflowRunSummary
    expect(approved.state).toBe('completed')

    // 终态只通知一次：后续再触发同一 Run 的命令不会重复通知。
    await service.executeAsync({
      type: 'team.workflow.run.approve',
      runId: 'run-wiring-1',
      response: 'approved',
    }).catch(() => undefined)
    expect(settled).toHaveBeenCalledTimes(1)
    expect(settled.mock.calls[0][0]).toMatchObject({
      id: 'run-wiring-1',
      state: 'completed',
    })
  })

  it('频道消息落库后带上频道名、团队与作者通知宿主', async () => {
    const received: ChannelMessageSentInfo[] = []
    const service = makeService({
      stepRunner: async () => ({ status: 'completed' as const }),
      onChannelMessageSent: (message) => received.push(message),
    })

    const channel = service.execute({
      type: 'team.channel.create',
      name: '发布频道',
    }) as { id: string; teamId: string; name: string }

    service.execute({
      type: 'team.channel.sendMessage',
      channelId: channel.id,
      messageId: 'msg-1',
      authorId: 'user',
      authorKind: 'human',
      body: '@研究员 请看一下',
    })

    expect(received).toEqual([
      {
        channelId: channel.id,
        channelName: '发布频道',
        teamId: channel.teamId,
        messageId: 'msg-1',
        authorId: 'user',
        body: '@研究员 请看一下',
      },
    ])
  })
})
