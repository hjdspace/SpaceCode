// @vitest-environment node
/**
 * 频道版本化摘要与事实指纹存储（#165）。
 *
 * 真实 SQLite + 真实迁移：摘要 sequence 必须按频道单调递增，
 * 事实指纹必须按 (channel, member) upsert。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type Database from 'better-sqlite3'
import DatabaseConstructor from 'better-sqlite3'
import { TEAM_MIGRATIONS } from '../schema'
import { createChannelRow } from '../channels'
import {
  buildChannelSummaryPrompt,
  getChannelContextFactsFingerprintRow,
  insertChannelSummaryRow,
  latestChannelSummaryRow,
  listChannelSummariesRow,
  saveChannelContextFactsFingerprintRow,
} from '../channelSummaries'

let db: Database.Database

beforeEach(() => {
  db = new DatabaseConstructor(':memory:')
  for (const migration of TEAM_MIGRATIONS) {
    migration.up(db)
  }
  createChannelRow(db, {
    id: 'ch-1',
    teamId: 'team-1',
    name: 'general',
    purpose: '协同',
    directories: [],
    coordinatorId: null,
    at: '2026-12-05T00:00:00.000Z',
  })
})

describe('channel summaries', () => {
  it('按频道单调递增 sequence，并保留来源消息 id', () => {
    insertChannelSummaryRow(db, {
      channelId: 'ch-1',
      throughSeq: 10,
      sourceMessageIds: ['m-1', 'm-2'],
      summary: '第一版',
      at: '2026-12-05T01:00:00.000Z',
    })
    insertChannelSummaryRow(db, {
      channelId: 'ch-1',
      throughSeq: 30,
      sourceMessageIds: ['m-3'],
      summary: '第二版',
      at: '2026-12-05T02:00:00.000Z',
    })

    const summaries = listChannelSummariesRow(db, 'ch-1')
    expect(summaries.map((summary) => summary.sequence)).toEqual([1, 2])
    expect(summaries[1].sourceMessageIds).toEqual(['m-3'])
    expect(latestChannelSummaryRow(db, 'ch-1')?.throughSeq).toBe(30)
  })

  it('事实指纹按成员 upsert，互不覆盖', () => {
    saveChannelContextFactsFingerprintRow(db, {
      channelId: 'ch-1',
      memberId: 'tm-a',
      fingerprint: 'aaaa',
      at: '2026-12-05T01:00:00.000Z',
    })
    saveChannelContextFactsFingerprintRow(db, {
      channelId: 'ch-1',
      memberId: 'tm-b',
      fingerprint: 'bbbb',
      at: '2026-12-05T01:00:00.000Z',
    })
    saveChannelContextFactsFingerprintRow(db, {
      channelId: 'ch-1',
      memberId: 'tm-a',
      fingerprint: 'cccc',
      at: '2026-12-05T02:00:00.000Z',
    })

    expect(getChannelContextFactsFingerprintRow(db, 'ch-1', 'tm-a')).toBe('cccc')
    expect(getChannelContextFactsFingerprintRow(db, 'ch-1', 'tm-b')).toBe('bbbb')
  })

  it('摘要提示词只带上一版摘要与新增消息', () => {
    const prompt = buildChannelSummaryPrompt({
      channelName: 'general',
      purpose: '协同',
      previous: {
        sequence: 1,
        throughSeq: 10,
        sourceMessageIds: [],
        summary: 'PREVIOUS_SUMMARY',
      },
      messages: [
        {
          id: 'm-11',
          seq: 11,
          authorId: 'tm-a',
          authorKind: 'agent',
          body: 'NEW_MESSAGE',
          replyToMessageId: null,
          createdAt: '2026-12-05T01:00:00.000Z',
        },
      ],
    })
    expect(prompt).toContain('PREVIOUS_SUMMARY')
    expect(prompt).toContain('NEW_MESSAGE')
    expect(prompt).toContain('不超过')
  })
})
