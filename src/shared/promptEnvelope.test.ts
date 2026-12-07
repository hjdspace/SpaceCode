import { describe, expect, it } from 'vitest'
import { parseEngineUserPrompt, wrapInternalEnginePrompt } from './promptEnvelope'

describe('internal engine prompts', () => {
  it('marks a wrapped prompt as internal while preserving its text', () => {
    const prompt = wrapInternalEnginePrompt('Introduce yourself briefly.')

    expect(parseEngineUserPrompt(prompt)).toEqual({
      text: 'Introduce yourself briefly.',
      fileRefs: [],
      internal: true,
    })
  })

  it('leaves ordinary user text visible', () => {
    expect(parseEngineUserPrompt('Hello there.')).toEqual({ text: 'Hello there.', fileRefs: [] })
  })
})
