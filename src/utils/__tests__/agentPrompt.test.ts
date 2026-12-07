import { describe, expect, it } from 'vitest'
import { agentPromptBody } from '../agentPrompt'

describe('agent definition prompt body', () => {
  it('removes YAML metadata while preserving the full persona instructions', () => {
    expect(agentPromptBody('---\r\nname: code-simplifier\r\n---\r\n\r\n# Persona\r\nSimplify code.'))
      .toBe('# Persona\nSimplify code.')
  })

  it('keeps a plain prompt without front matter', () => {
    expect(agentPromptBody('Be a careful reviewer.')).toBe('Be a careful reviewer.')
  })
})
