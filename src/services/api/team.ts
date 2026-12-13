/**
 * 团队域 renderer API（PA-03 #132）— invoke 与事件从 shared 定义表驱动生成。
 * 非桌面桥接没有团队库：读投影返回空状态，写命令明确返回 unavailable 信封。
 */
import { teamNamespace, teamWindowNamespace, defaultTeamSidebarLayout } from '@/shared/channels/team'
import type { TeamRendererApi, TeamEventApi, TeamWindowApi } from '@/shared/channels/team'
import { createRendererApi, createEventApi, type AnyElectronAPI } from '@/shared/rendererApi'
import { electronAPI } from './_context'

const invokeApi = createRendererApi(
  teamNamespace.channels,
  'team',
  electronAPI as unknown as AnyElectronAPI,
  {
    state: () => ({
      ok: true as const,
      value: {
        seq: 0,
        asOf: Date.now(),
        teams: [],
        teammates: [],
        layout: defaultTeamSidebarLayout(),
        dmUnread: {},
        automation: {},
      },
    }),
    health: () => ({
      // 非桌面环境没有团队库：如实报告不可用，而不是假装健康。
      ok: true as const,
      value: {
        ok: false,
        databasePath: '',
        schemaVersion: 0,
        journalMode: '',
        foreignKeys: false,
        writable: false,
        integrity: 'unavailable',
        lastBackupPath: null,
        updatedAt: new Date(0).toISOString(),
      },
    }),
    command: () => ({
      ok: false as const,
      error: {
        code: 'unavailable',
        category: 'unavailable' as const,
        i18nKey: 'team.errors.unavailable',
        params: {},
        known: true,
      },
    }),
    commandAsync: () => ({
      ok: false as const,
      error: {
        code: 'unavailable',
        category: 'unavailable' as const,
        i18nKey: 'team.errors.unavailable',
        params: {},
        known: true,
      },
    }),
  },
)

const eventApi = createEventApi(teamNamespace.events, 'team', electronAPI as unknown as AnyElectronAPI)

const windowApi = createRendererApi(
  teamWindowNamespace.channels,
  'team',
  electronAPI as unknown as AnyElectronAPI,
  { openAgentWindow: () => undefined },
)

export const team: TeamRendererApi & TeamEventApi & TeamWindowApi = {
  ...invokeApi,
  ...eventApi,
  ...windowApi,
}
