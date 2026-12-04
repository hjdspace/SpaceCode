/**
 * Router 只读工具白名单（PA-14 / #143）。
 *
 * Spec §F：Router 工具面改为显式只读白名单 —— 读文件、git 状态、读工单与投影。
 * 白名单外请求继续拒绝并写审计。Router 仍不得改代码或建执行副作用。
 *
 * 之前 Router 以 `allowedTools: []` 启动（全部工具从引擎池移除），靠
 * permission_request 事件里的代码拒绝做第二道防线。本白名单把第一道防线从
 * 「零工具」改为「显式只读」，让 Router 能核实事实（读文件、搜索代码），
 * 但不放开任何写工具或命令执行。
 *
 * 与 `routerGuard`（noWait 检测）的关系：
 *  - `ROUTER_READ_ONLY_TOOLS` 是引擎工具池层面的裁剪（`--tools`），决定哪些工具
 *    **连调用都不会发生**。
 *  - `isRouterReadOnlyTool` 是 permission_request 事件层面的第二道防线：引擎能力
 *    边界不同（见 PiSessionProcess 映射），万一仍漏出工具请求，白名单外的工具
 *    被拒绝并产生 `routerToolNotAllowed` 审计；白名单内工具仍需过 noWait 检测
 *    （只读工具不会触发 noWait，但守卫逻辑保持不变）。
 *  - 白名单内工具的 permission_request 被**放行**，结果进入 Router 上下文。
 */

/**
 * Router 可用的只读工具白名单。
 *
 * 选工具依据：
 *  - `Read` — 读文件内容（不改文件）
 *  - `Grep` — 在文件中搜索（不改文件）
 *  - `Glob` — 按模式查找文件路径（不改文件）
 *  - `LS` — 列出目录内容（不改文件）
 *
 * 不包含：
 *  - Write / Edit / MultiEdit — 写工具，改文件
 *  - Bash / PowerShell / Shell — 命令执行，有副作用
 *  - TaskOutput / job_output — 作业输出阻塞等待（routerGuard 会拒绝）
 *  - 任何 MCP 工具 — 外部工具，副作用不可控
 *
 * 不存在通过只读工具间接写文件的路径：Read/Grep/Glob/LS 均为纯读操作。
 */
export const ROUTER_READ_ONLY_TOOLS: readonly string[] = Object.freeze([
  'Read',
  'Grep',
  'Glob',
  'LS',
])

/** 白名单查找集合（小写键），用于 O(1) 大小写不敏感匹配。 */
const READ_ONLY_TOOL_SET: ReadonlySet<string> = new Set(
  ROUTER_READ_ONLY_TOOLS.map((tool) => tool.toLowerCase()),
)

/**
 * 判断一个工具名是否属于 Router 只读白名单。
 *
 * 大小写不敏感：引擎与 MCP 来源的工具名大小写不一致（`Read` vs `read`），
 * 白名单匹配必须覆盖所有变体。
 *
 * @returns true = 白名单内只读工具；false = 白名单外，需拒绝并审计。
 */
export function isRouterReadOnlyTool(toolName: string): boolean {
  if (!toolName) return false
  return READ_ONLY_TOOL_SET.has(toolName.toLowerCase())
}
