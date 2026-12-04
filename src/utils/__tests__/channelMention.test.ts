/**
 * @mention 解析器测试（PA-19 #148）。
 *
 * 验收标准：
 * - 未 @ 任何队友时返回空数组（没有队友被触发）
 * - @ 一个队友只返回该队友（其他成员不动）
 * - @ 多个队友返回全部被提及的队友
 * - 不存在的队友名不返回（忽略无效 @）
 * - 大小写不敏感
 */
import { describe, expect, it } from 'vitest'
import { parseMentions } from '../channelMention'
import type { TeammateSummary } from '@/shared/channels/team'

function makeTeammate(id: string, name: string): TeammateSummary {
  return {
    id,
    teamId: 'team-default',
    name,
    title: '',
    instructions: '',
    provider: '',
    model: 'm',
    reasoningEffort: 'high',
    avatarSeed: `teammate:${id}`,
    avatarHue: null,
    avatarColor: null,
    avatarUrl: null,
    avatarShape: null,
    avatarFace: null,
    directoryBindings: [],
    skills: [],
    mcpServers: [],
    permissionProfile: 'default',
    status: 'idle',
    archivedAt: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  }
}

describe('parseMentions', () => {
  const teammates = [
    makeTeammate('tm-1', 'Scout'),
    makeTeammate('tm-2', 'Atlas'),
    makeTeammate('tm-3', 'Forge'),
  ]

  it('returns empty array when no @ mentions', () => {
    expect(parseMentions('Hello world', teammates)).toEqual([])
  })

  it('returns empty array for plain text without @', () => {
    expect(parseMentions('just a regular message', teammates)).toEqual([])
  })

  it('returns the mentioned teammate id when @name is used', () => {
    expect(parseMentions('Hey @Scout can you help?', teammates)).toEqual(['tm-1'])
  })

  it('only triggers the mentioned teammate, not others', () => {
    const result = parseMentions('@Atlas please review', teammates)
    expect(result).toEqual(['tm-2'])
    expect(result).not.toContain('tm-1')
    expect(result).not.toContain('tm-3')
  })

  it('returns multiple teammate ids when multiple @ mentions', () => {
    expect(parseMentions('@Scout and @Forge please collaborate', teammates)).toEqual([
      'tm-1',
      'tm-3',
    ])
  })

  it('ignores @ mentions for non-existent teammates', () => {
    expect(parseMentions('@Scout and @Nobody', teammates)).toEqual(['tm-1'])
  })

  it('is case-insensitive', () => {
    expect(parseMentions('@scout please help', teammates)).toEqual(['tm-1'])
    expect(parseMentions('@ATLAS review this', teammates)).toEqual(['tm-2'])
  })

  it('handles names with spaces (quoted mentions)', () => {
    const teammatesWithSpaces = [
      makeTeammate('tm-1', 'John Doe'),
      makeTeammate('tm-2', 'Jane Smith'),
    ]
    expect(parseMentions('Hey @"John Doe" can you help?', teammatesWithSpaces)).toEqual(['tm-1'])
  })

  it('does not match email addresses as mentions', () => {
    expect(parseMentions('Send to scout@example.com', teammates)).toEqual([])
  })

  it('does not match @@ double at', () => {
    expect(parseMentions('@@Scout test', teammates)).toEqual([])
  })

  it('deduplicates mentions of the same teammate', () => {
    expect(parseMentions('@Scout @Scout @Scout', teammates)).toEqual(['tm-1'])
  })

  it('returns empty array for empty input', () => {
    expect(parseMentions('', teammates)).toEqual([])
  })

  it('does not match archived teammates', () => {
    const withArchived = [
      ...teammates,
      makeTeammate('tm-4', 'Ghost'),
    ]
    withArchived[3].archivedAt = '2026-12-02T00:00:00.000Z'
    expect(parseMentions('@Ghost are you there?', withArchived)).toEqual([])
  })
})
