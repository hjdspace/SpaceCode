import type { ToolCall } from '@/types'

type TaskStatus = 'pending' | 'in_progress' | 'completed'

interface TaskSyncManager {
  createTask: (id: string, content: string, description?: string) => void
  updateTask: (id: string, updates: { status?: TaskStatus, owner?: string }) => void
  clearTasks: () => void
  syncTasksFromList: (tasks: Array<{
    id: string
    content: string
    status: string
    owner?: string
    blockedBy?: string[]
  }>) => void
}

function asTaskStatus(value: unknown): TaskStatus | undefined {
  return value === 'pending' || value === 'in_progress' || value === 'completed'
    ? value
    : undefined
}

/** TodoWrite input.todos 的宽松条目形状（引擎侧不校验，逐字段兜底）。 */
interface TodoItemLike {
  id?: unknown
  content?: unknown
  status?: unknown
}

export interface TaskReplayToolCall {
  name: string
  input?: Record<string, unknown>
  output?: string
}

export interface TaskReplayMessage {
  /** 仅为了兼容 Message 形状；收集步骤时刻意不读取它，避免正文 delta 触发重算。 */
  content?: string
  toolCalls?: ReadonlyArray<TaskReplayToolCall> | undefined
}

export interface TaskReplayTodo {
  id?: unknown
  content?: unknown
  status?: unknown
}

export type TaskReplayStep =
  | { kind: 'tool'; name: 'TaskCreate' | 'TaskUpdate' | 'TaskList'; input?: Record<string, unknown>; output: string }
  | { kind: 'todo'; todos: TaskReplayTodo[] }

/**
 * 从消息历史抽取任务回放步骤。
 *
 * 只读取任务相关字段（工具名 / 任务工具 input+output / TodoWrite 条目字段），
 * 因此放进 computed 时不会因普通正文流式更新而失效——这是 ChatPanel 去掉
 * 全量 deep watch 后保持 O(1) 每 patch 的关键。
 */
export function collectTaskReplaySteps(messages: ReadonlyArray<TaskReplayMessage>): TaskReplayStep[] {
  const steps: TaskReplayStep[] = []
  for (const msg of messages) {
    const toolCalls = msg?.toolCalls
    if (!toolCalls || !Array.isArray(toolCalls)) continue
    for (const tc of toolCalls) {
      if (!tc) continue
      if (tc.name === 'TodoWrite' && Array.isArray(tc.input?.todos)) {
        const todos: TaskReplayTodo[] = []
        for (const item of tc.input.todos as unknown[]) {
          if (!item || typeof item !== 'object') continue
          const record = item as Record<string, unknown>
          todos.push({ id: record.id, content: record.content, status: record.status })
        }
        steps.push({ kind: 'todo', todos })
      } else if (tc.name === 'TaskCreate' || tc.name === 'TaskUpdate' || tc.name === 'TaskList') {
        // 显式读取会被回放消费的嵌套字段，保证原地修改 input 字段也能触发 computed 失效
        const input = tc.input
        if (input) {
          void input.description
          void input.taskId
          void input.task_id
          void input.status
          void input.owner
        }
        steps.push({
          kind: 'tool',
          name: tc.name,
          input,
          output: tc.output || '',
        })
      }
    }
  }
  return steps
}

/** 清空后按历史顺序回放；TodoWrite 是最新完整快照，最后统一覆盖（与旧 ChatPanel 语义一致）。 */
export function applyTaskReplaySteps(taskManager: TaskSyncManager, steps: ReadonlyArray<TaskReplayStep>): void {
  taskManager.clearTasks()
  let latestTodos: TaskReplayTodo[] | null = null
  for (const step of steps) {
    if (step.kind === 'todo') {
      latestTodos = step.todos
    } else {
      syncTaskStateFromToolCall(taskManager, { name: step.name, input: step.input ?? {} }, step.output)
    }
  }
  if (latestTodos && latestTodos.length > 0) {
    taskManager.syncTasksFromList(
      latestTodos
        .filter(t => t && typeof t.content === 'string')
        .map(t => ({
          id: String(t.id ?? t.content),
          content: t.content as string,
          status: (['pending', 'in_progress', 'completed'].includes(t.status as string)
            ? t.status
            : 'pending') as TaskStatus,
        }))
    )
  }
}

export function syncTaskStateFromToolCall(
  taskManager: TaskSyncManager,
  toolCall: Pick<ToolCall, 'name' | 'input'>,
  resultOutput = ''
): void {
  const toolName = toolCall.name
  if (toolName === 'TaskCreate') {
    const match = resultOutput.match(/^Task #(\d+) created successfully: (.+)$/m)
    if (match) {
      taskManager.createTask(match[1], match[2], toolCall.input?.description as string | undefined)
    }
  } else if (toolName === 'TaskUpdate') {
    const idFromOutput = resultOutput.match(/^Updated task #(\d+)/)?.[1]
    const idFromInput = typeof toolCall.input?.taskId === 'string'
      ? toolCall.input.taskId
      : typeof toolCall.input?.task_id === 'string'
        ? toolCall.input.task_id
        : undefined
    const taskId = idFromOutput || idFromInput
    if (taskId) {
      const updates: { status?: TaskStatus, owner?: string } = {}
      const inputStatus = asTaskStatus(toolCall.input?.status)
      if (inputStatus) {
        updates.status = inputStatus
      } else {
        const statusMatch = resultOutput.match(/status\w*:\s*(\w+)\s*->\s*(\w+)/i)
        const outputStatus = asTaskStatus(statusMatch?.[2])
        if (outputStatus) updates.status = outputStatus
      }
      if (typeof toolCall.input?.owner === 'string') {
        updates.owner = toolCall.input.owner
      } else {
        const ownerMatch = resultOutput.match(/owner\w*:\s*([^,\n]+)/i)
        if (ownerMatch) updates.owner = ownerMatch[1].trim()
      }
      taskManager.updateTask(taskId, updates)
    }
  } else if (toolName === 'TaskList') {
    if (resultOutput === 'No tasks found') {
      taskManager.clearTasks()
      return
    }
    const tasks: Array<{
      id: string
      content: string
      status: TaskStatus
      owner?: string
      blockedBy?: string[]
    }> = []
    const lines = resultOutput.split('\n')
    for (const line of lines) {
      const match = line.match(/^#([^\s]+) \[(pending|in_progress|completed)\] (.*?)(?: \(([^)]+)\))?(?: \[blocked by (.+)\])?$/)
      if (!match) continue
      tasks.push({
        id: match[1],
        status: match[2] as TaskStatus,
        content: match[3],
        owner: match[4],
        blockedBy: match[5]?.split(', ').map(id => id.replace(/^#/, '')).filter(Boolean) || []
      })
    }
    taskManager.syncTasksFromList(tasks)
  } else if (toolName === 'TodoWrite') {
    const todos = toolCall.input?.todos
    if (Array.isArray(todos)) {
      taskManager.syncTasksFromList(
        (todos as TodoItemLike[])
          .filter((t): t is TodoItemLike & { content: string } => !!t && typeof t.content === 'string')
          .map(t => ({
            id: String(t.id ?? t.content),
            content: t.content,
            status: asTaskStatus(t.status) || 'pending',
          }))
      )
    }
  }
}
