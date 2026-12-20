/**
 * 桌面端内置 MCP 服务器清单（仅用于扩展页展示与工具列表弹窗）。
 *
 * 这些服务器由主进程随会话动态注入（loopback / 进程内实现），不写入
 * mcp-servers.json，也不会出现在用户可编辑的 MCP 配置里。这里的工具名必须与
 * electron/browser/browserTools.ts、electron/imagegen/imageGenTools.ts、
 * electron/todo/todoMcpTools.ts 中的定义保持一致。
 */
export interface DesktopBuiltinMcpTool {
  name: string
  description: string
}

export interface DesktopBuiltinMcpServer {
  name: string
  /** i18n key：extensions.mcp.desktopBuiltin.<id>.description */
  id: 'browser' | 'imagegen' | 'todo'
  tools: DesktopBuiltinMcpTool[]
}

export const DESKTOP_BUILTIN_MCP_SERVERS: DesktopBuiltinMcpServer[] = [
  {
    name: 'spacecode-browser',
    id: 'browser',
    tools: [
      { name: 'open', description: 'Open an HTTP(S) URL in a new persistent embedded-browser tab.' },
      { name: 'navigate', description: 'Navigate the tab to an HTTP(S) URL and return a fresh snapshot.' },
      { name: 'snapshot', description: 'Read the page as numbered elements plus visible text.' },
      { name: 'click', description: 'Click the element with the given snapshot index.' },
      { name: 'type', description: 'Replace the value of a text input by snapshot index.' },
      { name: 'scroll', description: 'Scroll the page by deltaY pixels.' },
      { name: 'close', description: 'Close the tab once the task no longer needs it.' },
      { name: 'list_tabs', description: 'List the persistent browser tabs.' },
      { name: 'request_takeover', description: 'Hand the tab to the user for sign-in or CAPTCHA steps.' },
      { name: 'submit_secret', description: 'Fill a password or one-time code through the secure input channel.' },
    ],
  },
  {
    name: 'spacecode-imagegen',
    id: 'imagegen',
    tools: [
      { name: 'generate_image', description: 'Generate a new raster image from a text prompt and save it into the workspace.' },
      { name: 'edit_image', description: 'Edit existing workspace images with a text instruction.' },
      { name: 'generate_batch', description: 'Generate a set of different images in one call.' },
    ],
  },
  {
    name: 'spacecode-todo',
    id: 'todo',
    tools: [
      { name: 'list_todos', description: 'List todos with optional filters.' },
      { name: 'get_todo', description: "Read a todo's full details and notes." },
      { name: 'create_todo', description: 'Create a new todo.' },
      { name: 'update_todo', description: 'Update an existing todo.' },
      { name: 'complete_todo', description: 'Mark a todo as completed.' },
      { name: 'reopen_todo', description: 'Reopen a completed todo.' },
      { name: 'delete_todo', description: 'Delete a todo.' },
      { name: 'set_reminders', description: "Replace a todo's reminder times." },
      { name: 'list_groups', description: 'List todo groups with their ids and names.' },
      { name: 'create_group', description: 'Create a new todo group.' },
    ],
  },
]
