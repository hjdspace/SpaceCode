/**
 * 分析票的依赖计划协议（P3）。
 *
 * Worker 在最终 Report 之外输出一个 ```super-agent:plan 围栏：
 *   {"version":1,"items":[
 *     {"ref":"i12","title":"处理 issue #12","scope":"https://github.com/o/r/issues/12"},
 *     {"ref":"i15","title":"处理 issue #15","scope":"https://github.com/o/r/issues/15","dependsOn":["i12"]}
 *   ]}
 *
 * 严格解析：多个块、坏 JSON、未知字段、重复 ref、悬空依赖、环都直接失败。
 * 计划只描述"拆哪几件事、谁依赖谁"，不写实现方案；目标仍是人的原话，由宿主
 * 在展开时与 scope 组合（见 service/planExpansion.ts）。
 */
import { superAgentError } from './errors'
import { MAX_PLAN_ITEMS } from './domain/plans'
import type { SuperAgentPlanItem } from './model'

export const SUPER_AGENT_PLAN_FENCE = 'super-agent:plan'

const PLAN_BLOCK_PATTERN = new RegExp(
  `(^|\\n)[ \\t]*\`\`\`${SUPER_AGENT_PLAN_FENCE}[ \\t]*\\r?\\n([\\s\\S]*?)\\r?\\n?\`\`\``,
  'g',
)

const ROOT_FIELDS = new Set(['version', 'items'])
const ITEM_FIELDS = new Set(['ref', 'title', 'scope', 'dependsOn'])

export interface ParsedSuperAgentPlan {
  items: SuperAgentPlanItem[]
  raw: string
}

export function findSuperAgentPlanBlocks(text: string): string[] {
  const blocks: string[] = []
  for (const match of text.matchAll(PLAN_BLOCK_PATTERN)) {
    blocks.push((match[2] ?? '').trim())
  }
  return blocks
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw superAgentError('planInvalid', { field })
  }
  return value.trim()
}

function toPlanItem(value: unknown, index: number): SuperAgentPlanItem {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw superAgentError('planInvalid', { field: `items[${index}]` })
  }
  const item = value as Record<string, unknown>
  for (const field of Object.keys(item)) {
    if (!ITEM_FIELDS.has(field)) {
      throw superAgentError('planInvalid', { field: `items[${index}].${field}` })
    }
  }
  const ref = requireString(item.ref, `items[${index}].ref`)
  if (ref.length > 40) throw superAgentError('planInvalid', { field: `items[${index}].ref.length` })
  const title = requireString(item.title, `items[${index}].title`)
  if (title.length > 60) throw superAgentError('planInvalid', { field: `items[${index}].title.length` })
  const scope = requireString(item.scope, `items[${index}].scope`)
  if (scope.length > 500) throw superAgentError('planInvalid', { field: `items[${index}].scope.length` })

  let dependsOn: string[] = []
  if (item.dependsOn !== undefined && item.dependsOn !== null) {
    if (!Array.isArray(item.dependsOn)) {
      throw superAgentError('planInvalid', { field: `items[${index}].dependsOn` })
    }
    const seen = new Set<string>()
    dependsOn = item.dependsOn.map((dep) => {
      const ref = requireString(dep, `items[${index}].dependsOn`)
      if (seen.has(ref)) throw superAgentError('planInvalid', { field: `items[${index}].dependsOn` })
      seen.add(ref)
      return ref
    })
  }

  return { ref, title, scope, dependsOn }
}

/** 返回 null 表示这条 Worker 消息没有计划块（普通 Worker 正常路径）。 */
export function parseSuperAgentPlanText(text: string): ParsedSuperAgentPlan | null {
  const blocks = findSuperAgentPlanBlocks(text)
  if (blocks.length === 0) return null
  if (blocks.length > 1) throw superAgentError('planNotUnique')

  const raw = blocks[0]!
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw superAgentError('planUnparsable')
  }

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw superAgentError('planInvalid', { field: 'root' })
  }
  const record = value as Record<string, unknown>
  for (const field of Object.keys(record)) {
    if (!ROOT_FIELDS.has(field)) throw superAgentError('planInvalid', { field })
  }
  if (record.version !== 1) throw superAgentError('planInvalid', { field: 'version' })

  const itemsRaw = record.items
  if (!Array.isArray(itemsRaw) || itemsRaw.length === 0) {
    throw superAgentError('planInvalid', { field: 'items' })
  }
  if (itemsRaw.length > MAX_PLAN_ITEMS) {
    throw superAgentError('planInvalid', { field: 'items.length' })
  }

  const items = itemsRaw.map((item, index) => toPlanItem(item, index))
  const refs = new Set<string>()
  for (const item of items) {
    if (refs.has(item.ref)) throw superAgentError('planInvalid', { field: 'items.ref' })
    refs.add(item.ref)
  }
  for (const item of items) {
    for (const dep of item.dependsOn) {
      if (dep === item.ref || !refs.has(dep)) {
        throw superAgentError('planInvalid', { field: 'items.dependsOn' })
      }
    }
  }

  // 环检测：展开前就拒绝，避免宿主建出一半票。
  const byRef = new Map(items.map((item) => [item.ref, item]))
  const visiting = new Set<string>()
  const visited = new Set<string>()
  const visit = (ref: string): void => {
    if (visited.has(ref)) return
    if (visiting.has(ref)) throw superAgentError('planInvalid', { field: 'items.dependsOn' })
    visiting.add(ref)
    for (const dep of byRef.get(ref)?.dependsOn ?? []) visit(dep)
    visiting.delete(ref)
    visited.add(ref)
  }
  for (const item of items) visit(item.ref)

  return { items, raw }
}
