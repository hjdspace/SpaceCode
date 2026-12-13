import { describe, it, expect } from 'vitest'
import { ENGINE_DESCRIPTORS, getEngineDescriptor } from '../engineDescriptor'

describe('getEngineDescriptor', () => {
  it('falls back to claude-code for missing or unknown engines', () => {
    expect(getEngineDescriptor()).toBe(ENGINE_DESCRIPTORS['claude-code'])
    expect(getEngineDescriptor(undefined)).toBe(ENGINE_DESCRIPTORS['claude-code'])
    expect(getEngineDescriptor('codex')).toBe(ENGINE_DESCRIPTORS['claude-code'])
    expect(getEngineDescriptor('pi')).toBe(ENGINE_DESCRIPTORS.pi)
  })
})

describe('engine capability differences', () => {
  it('describes model alias resolution per engine', () => {
    // claude-code 只按 haiku/sonnet/opus 槽位路由，真实模型名必须反查别名；
    // pi 把模型 id 直接交给上游，别名在它眼里是不存在的模型。
    expect(getEngineDescriptor('claude-code').resolvesModelAlias).toBe(false)
    expect(getEngineDescriptor('pi').resolvesModelAlias).toBe(true)
  })

  it('describes spawn-time-only capabilities', () => {
    expect(getEngineDescriptor('claude-code').supportsDisallowedTools).toBe(true)
    expect(getEngineDescriptor('pi').supportsDisallowedTools).toBe(false)
    expect(getEngineDescriptor('claude-code').hasEngineSource).toBe(true)
    expect(getEngineDescriptor('pi').hasEngineSource).toBe(false)
    expect(getEngineDescriptor('claude-code').supportsWarmup).toBe(true)
    expect(getEngineDescriptor('pi').supportsWarmup).toBe(false)
  })

  it('describes engine-internal retries and welcome dialect', () => {
    // pi 的上游 429/5xx 由引擎内部退避重试，耗尽后以 stop_reason:'error' 收场。
    expect(getEngineDescriptor('claude-code').internalRetries).toBe(false)
    expect(getEngineDescriptor('pi').internalRetries).toBe(true)
    expect(getEngineDescriptor('claude-code').welcomeDialect).toBe('claude')
    expect(getEngineDescriptor('pi').welcomeDialect).toBe('pi')
  })
})

describe('engine capability parity', () => {
  it('reports the capabilities both engines share', () => {
    for (const type of ['claude-code', 'pi'] as const) {
      const descriptor = getEngineDescriptor(type)
      expect(descriptor.type).toBe(type)
      // 两个引擎都接受运行中的 follow-up prompt，宿主也在工具边界做插话中止。
      expect(descriptor.steer).toBe(true)
      expect(descriptor.concurrentTurns).toBe(true)
      // 两边都在事件/result 帧里上报 token usage。
      expect(descriptor.reportsUsage).toBe(true)
      // 压缩由宿主决定何时触发（发送 /compact），引擎只执行。
      expect(descriptor.compaction).toBe('host')
    }
  })
})

describe('engine tool vocabulary', () => {
  it('maps pi lowercase tool names onto the renderer vocabulary', () => {
    const aliases = getEngineDescriptor('pi').tools.aliases
    expect(aliases.bash).toBe('Bash')
    expect(aliases.read).toBe('Read')
    expect(aliases.write).toBe('Write')
    expect(aliases.edit).toBe('Edit')
    expect(aliases.grep).toBe('Grep')
    expect(aliases.find).toBe('Glob')
    // claude-code 的原生名已经是渲染层口径，不需要映射。
    expect(getEngineDescriptor('claude-code').tools.aliases).toEqual({})
  })
})
