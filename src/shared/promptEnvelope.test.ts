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

  it('reduces a legacy worker assignment prompt to its goal section', () => {
    const legacy = [
      '# 工单指派：修登录',
      '',
      '- ticket: ticket-1',
      '- 授权（Mandate m-1）：policy v1 · strength=explicit · basis=addressed',
      '',
      '## 目标',
      '',
      '让登录页可用',
      '',
      '## 共享工作区现状',
      '',
      '工作区干净。',
    ].join('\n')

    expect(parseEngineUserPrompt(legacy)).toEqual({
      text: '让登录页可用',
      fileRefs: [],
    })
  })
})
