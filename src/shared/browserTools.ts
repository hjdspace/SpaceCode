/**
 * 内嵌浏览器工具面的共享引用协议（两引擎注入点共用）。
 *
 * 与 todoReference 同款：内置 MCP 服务器 key 是工具名前缀的来源，
 * 可用性提示由两个 session 进程在 spawn 时按服务器是否在最终投影里拼进 system prompt。
 */

/** 内置 MCP 服务器在两个引擎里共用的 key（工具名前缀 mcp__<key>__）。 */
export const BROWSER_MCP_SERVER_KEY = 'spacecode-browser'
export const BROWSER_MCP_TOOL_PREFIX = `mcp__${BROWSER_MCP_SERVER_KEY}__`

/**
 * 内嵌浏览器的可用性提示（对齐 OpenBot 的浏览器指引口径）：
 * 按元素索引操作而不是像素坐标；遇到登录/验证码请求人工接管；
 * 密码绝不作为参数传递，一律走 submit_secret。
 */
export const BROWSER_AVAILABILITY_HINT = [
  '# Embedded browser (persistent tabs)',
  'You have access to the spacecode-browser MCP server: a real, persistent embedded browser whose tabs keep their sign-ins and page state between turns.',
  `Tools are prefixed with \`${BROWSER_MCP_TOOL_PREFIX}\`. If they are not directly in your tool list, they may be deferred behind ToolSearch.`,
  '',
  '## Tools',
  '- open: Open an HTTP(S) URL in a new persistent tab; returns its first snapshot.',
  '- navigate: Go to a URL, or back / forward / reload; returns a fresh snapshot.',
  '- snapshot: Read the page as numbered elements (index, role, name, value) plus visible text; refs stay valid until the next navigation.',
  '- click / type / scroll: Act on an element by its snapshot index. After any state-changing action, take a fresh snapshot to verify.',
  '- list_tabs: List the browser tabs you can use. After a sign-in click, check for a new tab and take a fresh snapshot there.',
  '- close: Close a tab once a task no longer needs it.',
  '- request_takeover: Ask the user to take over a tab for OAuth account selection, CAPTCHA, passkeys, or any step you cannot complete. The call waits until the user releases the tab.',
  '- submit_secret: Fill a password or one-time code through the secure channel: the user types it in the browser panel, it never appears in your context, in tool arguments, or in logs. Never pass a secret as an argument anywhere.',
  '',
  '## Rules',
  '- Prefer snapshot indices over pixel coordinates for every click and input.',
  '- Do not retry a refused action: refusals during user takeover or secure entry are hard blocks. Wait, or call request_takeover.',
  '- Never try to solve a CAPTCHA puzzle, reload a challenge page, or send page data anywhere. When a page shows a CAPTCHA or an unskippable verification, call request_takeover instead.',
  '- Close tabs you no longer need.',
].join('\n')
