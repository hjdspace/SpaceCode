/**
 * 团队存储启动接口（PA-02 #131）。
 *
 * 主进程启动时调用：打开团队库（PA-01）→ 一次性导入旧 Super Agent 数据。
 * 任一环节失败都抛出稳定错误码，由启动层拒绝进入新版本；数据库连接在
 * 失败路径上会被关闭，不留下单写者锁。
 */
import { openTeamDatabase, type TeamDatabase } from './database'
import {
  importLegacySuperAgentData,
  type LegacyImportResult,
} from './legacyImport'
import { resetTransientTeammateStatuses } from './teammates'

export interface InitializeTeamStorageOptions {
  userDataDir: string
  now?: () => Date
}

export interface TeamStorageHandle {
  db: TeamDatabase
  legacyImport: LegacyImportResult
  close(): void
}

export function initializeTeamStorage(
  options: InitializeTeamStorageOptions,
): TeamStorageHandle {
  const db = openTeamDatabase({ userDataDir: options.userDataDir, now: options.now })
  try {
    const legacyImport = importLegacySuperAgentData({
      db,
      userDataDir: options.userDataDir,
      now: options.now,
    })
    // #161：working / waiting / asleep / responded 是上次进程的在飞事实，
    // 重启后不再成立；failed 保留给用户处理。
    resetTransientTeammateStatuses(db.connection)
    return {
      db,
      legacyImport,
      close() {
        db.close()
      },
    }
  } catch (err) {
    db.close()
    throw err
  }
}
