/**
 * 内置生图 MCP 工具名（渲染层共用）。与主进程 `IMAGEGEN_TOOL_NAMES` 拼前缀一致，
 * 由 tests/imagegen-tool-card-registration.test.ts 钉住。
 *
 * 这类调用的结果本身就是产物：主进程直接把图片写进工作区 outputs/imagegen/，
 * 不经过 Write/Bash，所以回合收口的「有没有写者」判断必须单独认它们。
 */

export const IMAGEGEN_TOOL_FULL_NAMES = [
  'mcp__spacecode-imagegen__generate_image',
  'mcp__spacecode-imagegen__edit_image',
  'mcp__spacecode-imagegen__generate_batch',
] as const

const IMAGEGEN_NAME_SET: ReadonlySet<string> = new Set(IMAGEGEN_TOOL_FULL_NAMES)

export function isImageGenToolName(name: unknown): name is string {
  return typeof name === 'string' && IMAGEGEN_NAME_SET.has(name)
}

/**
 * 生图调用有两种到达形态：直接调用，或被 Claude Code 引擎包进 ExecuteExtraTool
 * （真工具名在 input.tool_name）。
 */
export function isImageGenToolCall(tool: { name: string; input?: Record<string, unknown> }): boolean {
  if (isImageGenToolName(tool.name)) return true
  return tool.name === 'ExecuteExtraTool' && isImageGenToolName(tool.input?.tool_name)
}
