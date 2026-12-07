/** Return the instruction body of an agent definition, without its YAML metadata. */
export function agentPromptBody(content: string): string {
  return content
    .replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/, '')
    .replace(/\r\n/g, '\n')
    .trim()
}
