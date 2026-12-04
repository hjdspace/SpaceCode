import { describe, it, expect } from 'vitest'
import { useHandoffToggle } from '../useHandoffToggle'
import type { HandoffEntry } from '@/types'

const entries: HandoffEntry[] = [
  {
    sourceName: 'Atlas',
    sourceColor: '#f59e0b',
    timestamp: Date.now(),
    body: '定价页的对比交给 Scout 跟进。',
    quote: '发布节奏那部分先别动。',
    attachments: [{ name: 'pricing-watch.md', size: 6144, mimeType: 'text/markdown' }],
  },
  {
    sourceName: 'Pulse',
    sourceColor: '#8b5cf6',
    timestamp: Date.now() + 1000,
    body: 'Signals 里看到两条定价变动。',
  },
]

describe('useHandoffToggle', () => {
  it('defaults to collapsed', () => {
    const { isExpanded } = useHandoffToggle(entries)
    expect(isExpanded.value).toBe(false)
  })

  it('toggle flips the expanded state', () => {
    const { isExpanded, toggle } = useHandoffToggle(entries)
    expect(isExpanded.value).toBe(false)
    toggle()
    expect(isExpanded.value).toBe(true)
    toggle()
    expect(isExpanded.value).toBe(false)
  })

  it('collapse sets expanded to false', () => {
    const { isExpanded, toggle, collapse } = useHandoffToggle(entries)
    toggle()
    expect(isExpanded.value).toBe(true)
    collapse()
    expect(isExpanded.value).toBe(false)
  })

  it('handles empty entries without error', () => {
    const { isExpanded, toggle } = useHandoffToggle([])
    expect(isExpanded.value).toBe(false)
    toggle()
    expect(isExpanded.value).toBe(true)
  })

  it('preserves expanded state across entry array identity changes (stable by message id)', () => {
    const { isExpanded, toggle, setEntries } = useHandoffToggle(entries)
    toggle()
    expect(isExpanded.value).toBe(true)
    // Simulate reactive replacement of entries (new array reference, same content)
    const nextEntries: HandoffEntry[] = entries.map(e => ({ ...e }))
    setEntries(nextEntries)
    // Expanded state should persist — it is owned by the component, not the data
    expect(isExpanded.value).toBe(true)
  })
})
