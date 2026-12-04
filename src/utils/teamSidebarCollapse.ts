/**
 * 侧边栏团队分组的折叠状态（PA-06 #135）。
 *
 * 折叠是纯客户端 UI 状态（OpenBot 同款语义：不进布局快照、不占领域 seq），
 * 落 localStorage。读取宽松校验：解析失败、形态不对一律回退「无折叠」；
 * 写入失败静默（隐私模式 / 配额满不致崩）。
 */
const STORAGE_KEY = 'spacecode:team-sidebar-collapsed:v1'

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>

/** 读取已折叠分组 ID；去重保序，坏数据回退空集。 */
export function readCollapsedGroupIds(storage: StorageLike = window.localStorage): string[] {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(STORAGE_KEY) ?? '[]')
    if (!Array.isArray(parsed)) return []
    const ids: string[] = []
    for (const entry of parsed) {
      if (typeof entry === 'string' && entry.trim() !== '' && !ids.includes(entry)) {
        ids.push(entry)
      }
    }
    return ids
  } catch {
    return []
  }
}

/** 持久化折叠集合；失败静默。 */
export function writeCollapsedGroupIds(
  ids: readonly string[],
  storage: StorageLike = window.localStorage,
): void {
  try {
    storage.setItem(STORAGE_KEY, JSON.stringify([...new Set(ids)]))
  } catch {
    // localStorage 不可用（配额 / 隐私模式）：折叠状态退化为本次会话内有效
  }
}
