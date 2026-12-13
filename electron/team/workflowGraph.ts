import {
  EMPTY_WORKFLOW_GRAPH,
  TEAM_WORKFLOW_NODE_KINDS,
  type WorkflowFieldValue,
  type WorkflowGraph,
  type WorkflowGraphNode,
} from '@/shared/channels/team'
import { isTeammateId } from './teammates'
import { teamError } from './errors'
import type { NormalizedWorkflowStep } from './workflows'

const MAX_NODES = 128
const MAX_EDGES = 512
const MAX_STROKES = 512

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeFields(value: unknown): Record<string, WorkflowFieldValue> {
  if (!isRecord(value)) throw teamError('invalidWorkflowStep')
  const fields: Record<string, WorkflowFieldValue> = {}
  for (const [key, field] of Object.entries(value)) {
    if (!key || key.length > 128 ||
        !(typeof field === 'string' || typeof field === 'boolean' || (typeof field === 'number' && Number.isFinite(field))) ||
        (typeof field === 'string' && field.length > 100_000)) {
      throw teamError('invalidWorkflowStep')
    }
    fields[key] = field
  }
  return fields
}

function normalizePoint(value: unknown): { x: number; y: number } {
  if (!isRecord(value) || typeof value.x !== 'number' || !Number.isFinite(value.x) || Math.abs(value.x) > 1_000_000 ||
      typeof value.y !== 'number' || !Number.isFinite(value.y) || Math.abs(value.y) > 1_000_000) {
    throw teamError('invalidWorkflowStep')
  }
  return { x: value.x, y: value.y }
}

function uniqueId(value: unknown, ids: Set<string>): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 128 || ids.has(value)) {
    throw teamError('invalidWorkflowStep')
  }
  ids.add(value)
  return value
}

export function normalizeWorkflowGraph(value: unknown): WorkflowGraph {
  if (!isRecord(value) || !Array.isArray(value.nodes) || !Array.isArray(value.edges) || !Array.isArray(value.strokes) ||
      value.nodes.length > MAX_NODES || value.edges.length > MAX_EDGES || value.strokes.length > MAX_STROKES) {
    throw teamError('invalidWorkflowStep')
  }

  const nodeIds = new Set<string>()
  const nodes: WorkflowGraphNode[] = value.nodes.map((entry) => {
    if (!isRecord(entry) || typeof entry.kind !== 'string' ||
        !(TEAM_WORKFLOW_NODE_KINDS as readonly string[]).includes(entry.kind)) throw teamError('invalidWorkflowStep')
    const node: WorkflowGraphNode = {
      id: uniqueId(entry.id, nodeIds),
      kind: entry.kind as WorkflowGraphNode['kind'],
      at: normalizePoint(entry.at),
      fields: normalizeFields(entry.fields ?? {}),
    }
    if (entry.locked !== undefined) {
      if (typeof entry.locked !== 'boolean') throw teamError('invalidWorkflowStep')
      node.locked = entry.locked
    }
    if (entry.size !== undefined) {
      if (!isRecord(entry.size)) throw teamError('invalidWorkflowStep')
      const size: NonNullable<WorkflowGraphNode['size']> = {}
      for (const key of ['width', 'height', 'font'] as const) {
        const field = entry.size[key]
        if (field === undefined) continue
        if (typeof field !== 'number' || !Number.isFinite(field) || field < 1 || field > 8192) throw teamError('invalidWorkflowStep')
        size[key] = field
      }
      node.size = size
    }
    if (entry.schedule !== undefined) node.schedule = normalizeFields(entry.schedule)
    return node
  })

  const edgeIds = new Set<string>()
  const edges: WorkflowGraph['edges'] = value.edges.map((entry) => {
    if (!isRecord(entry) || typeof entry.from !== 'string' || !nodeIds.has(entry.from) ||
        typeof entry.to !== 'string' || !nodeIds.has(entry.to) ||
        !['text', 'image', 'file'].includes(String(entry.type)) ||
        (entry.branch !== undefined && entry.branch !== 'yes' && entry.branch !== 'no')) {
      throw teamError('invalidWorkflowStep')
    }
    return {
      id: uniqueId(entry.id, edgeIds),
      from: entry.from,
      to: entry.to,
      type: entry.type as WorkflowGraph['edges'][number]['type'],
      ...(entry.branch === undefined ? {} : { branch: entry.branch }),
    }
  })

  const strokeIds = new Set<string>()
  const strokes: WorkflowGraph['strokes'] = value.strokes.map((entry) => {
    if (!isRecord(entry) || typeof entry.brush !== 'string' || entry.brush.length > 40 ||
        typeof entry.color !== 'string' || entry.color.length > 40 ||
        typeof entry.width !== 'number' || !Number.isFinite(entry.width) || entry.width <= 0 || entry.width > 128 ||
        !Array.isArray(entry.points) || entry.points.length > 20_000) throw teamError('invalidWorkflowStep')
    return {
      id: uniqueId(entry.id, strokeIds),
      brush: entry.brush,
      color: entry.color,
      width: entry.width,
      points: entry.points.map(normalizePoint),
    }
  })
  return { nodes, edges, strokes }
}

export function graphFromLegacySteps(steps: readonly NormalizedWorkflowStep[]): WorkflowGraph {
  const nodes: WorkflowGraphNode[] = steps.map((step, index) => {
    const fields: Record<string, WorkflowFieldValue> = step.kind === 'approval'
      ? { question: step.instruction }
      : { agentId: step.teammateId ?? '', task: step.instruction }
    return { id: `step-${index}`, kind: step.kind === 'approval' ? 'approval' : 'agent', at: { x: index * 440, y: 0 }, fields }
  })
  return {
    nodes,
    edges: nodes.slice(1).map((node, index) => ({
      id: `edge-${index}`,
      from: nodes[index].id,
      to: node.id,
      type: 'text',
    })),
    strokes: [],
  }
}

export function legacyStepsFromGraph(graph: WorkflowGraph): NormalizedWorkflowStep[] {
  const steps: NormalizedWorkflowStep[] = []
  const byPosition = (left: WorkflowGraph['nodes'][number], right: WorkflowGraph['nodes'][number]) =>
    left.at.x - right.at.x || left.at.y - right.at.y || left.id.localeCompare(right.id)
  const indegree = new Map(graph.nodes.map((node) => [node.id, 0]))
  const outgoing = new Map(graph.nodes.map((node) => [node.id, [] as string[]]))
  for (const edge of graph.edges) {
    indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1)
    outgoing.get(edge.from)?.push(edge.to)
  }
  const queue = graph.nodes.filter((node) => indegree.get(node.id) === 0).sort(byPosition)
  const ordered = [] as typeof graph.nodes
  while (queue.length) {
    const current = queue.shift()!
    ordered.push(current)
    for (const nextId of outgoing.get(current.id) ?? []) {
      const nextIndegree = (indegree.get(nextId) ?? 1) - 1
      indegree.set(nextId, nextIndegree)
      if (nextIndegree === 0) {
        const next = graph.nodes.find((node) => node.id === nextId)
        if (next) queue.push(next)
      }
    }
    queue.sort(byPosition)
  }
  const orderedIds = new Set(ordered.map((node) => node.id))
  ordered.push(...graph.nodes.filter((node) => !orderedIds.has(node.id)).sort(byPosition))
  const nodes = ordered.filter((node) => node.kind === 'agent' || node.kind === 'approval')
  for (const node of nodes) {
    if (node.kind === 'approval') {
      steps.push({ kind: 'approval', teammateId: null, modelOverride: null, providerOverride: null,
        instruction: String(node.fields.question ?? node.fields.task ?? '') })
      continue
    }
    const teammateId = node.fields.agentId ?? node.fields.teammateId
    if (typeof teammateId !== 'string' || !isTeammateId(teammateId)) continue
    steps.push({ kind: 'teammate', teammateId, modelOverride: null, providerOverride: null,
      instruction: String(node.fields.task ?? node.fields.prompt ?? '') })
  }
  return steps
}

export function parseWorkflowGraph(json: string, legacySteps: readonly NormalizedWorkflowStep[]): WorkflowGraph {
  try {
    const parsed = normalizeWorkflowGraph(JSON.parse(json))
    return parsed.nodes.length || legacySteps.length === 0 ? parsed : graphFromLegacySteps(legacySteps)
  } catch {
    return legacySteps.length ? graphFromLegacySteps(legacySteps) : EMPTY_WORKFLOW_GRAPH
  }
}
