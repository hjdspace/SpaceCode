import type { ToolCall } from '@/types'
import { IMAGEGEN_TOOL_FULL_NAMES, isImageGenToolName } from '@/shared/imageGenTools'

// 名单与判定逻辑住在 shared（store 侧也要用），这里原样转出保持既有 import 路径。
export { IMAGEGEN_TOOL_FULL_NAMES, isImageGenToolName }

interface TextBlock {
  type: string
  text: string
}

function isTextBlock(block: unknown): block is TextBlock {
  return (
    !!block &&
    typeof block === 'object' &&
    (block as TextBlock).type === 'text' &&
    typeof (block as TextBlock).text === 'string'
  )
}

function textBlocksOf(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  const texts = value.filter(isTextBlock).map(block => block.text)
  return texts.length ? texts : null
}

/**
 * 把 MCP 工具结果的传输外壳剥成内层文本 —— 生图工具自身的 JSON（成功）
 * 或错误原文（失败）。外壳有三种：直接调用的 `[{type:'text',text}]`、
 * ExecuteExtraTool 的 `{result:[...]}`、以及 `{content:[...]}` 包法。
 * 不是这些形状就原样返回，交给卡片按整次失败处理。
 *
 * 直接调用 MCP 工具时实测送进渲染层的就是裸 content 块数组；不剥壳的话
 * 卡片 JSON.parse 出来是个数组，`images` 永远为空，图全都不显示。
 */
export function unwrapToolResultText(output?: string): string | undefined {
  if (!output) return output
  try {
    const parsed = JSON.parse(output) as { result?: unknown; content?: unknown } | unknown[]
    const texts =
      textBlocksOf(parsed)
      ?? textBlocksOf((parsed as { result?: unknown })?.result)
      ?? textBlocksOf((parsed as { content?: unknown })?.content)
    if (texts) return texts.join('\n')
  } catch {
    // 整次失败时输出可能是纯文本，解析不动就保留原文。
  }
  return output
}

/**
 * Claude Code 引擎把生图 MCP 工具藏在 ToolSearch 后面：真实 tool_use 名是
 * `ExecuteExtraTool`，真工具名在 `input.tool_name`、参数在 `input.params`、
 * 结果包在 `output.result[].text` 里。渲染层必须先还原成生图工具本身，
 * 折叠分组（PROMOTED）、卡片解析（TOOL_COMPONENT_MAP）与卡片入参才能命中 ——
 * 否则用户只看到「1 个工具调用」，图片被吞进折叠组（#113 后续实测缺陷）。
 *
 * 非生图的 ExecuteExtraTool 与其它工具原样返回，不影响通用额外工具卡片。
 */
export function unwrapExtraToolCall(tool: ToolCall): ToolCall {
  if (tool.name !== 'ExecuteExtraTool') return tool
  const target: unknown = tool.input?.tool_name
  if (!isImageGenToolName(target)) return tool
  const params = tool.input?.params as Record<string, unknown> | undefined
  return {
    ...tool,
    name: target,
    input: params && typeof params === 'object' ? params : {},
    output: unwrapToolResultText(tool.output),
  }
}