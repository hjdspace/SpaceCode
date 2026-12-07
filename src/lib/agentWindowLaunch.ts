/**
 * 独立助手窗口的启动参数：`?agentWindow=<teammateId>`。
 * 主进程创建该窗口时写入；渲染层据此只渲染该助手的对话。
 */
export function readAgentWindowTarget(search = window.location.search): string | null {
  const value = new URLSearchParams(search).get('agentWindow')?.trim()
  return value || null
}
