import { describe, expect, it } from 'vitest'
import { buildStartupFingerprint, diffStartupConfig } from '../sessionStartup'

const direct = { apiKey: 'key-A', usesProxy: false }
const applied = buildStartupFingerprint({ ...direct, systemPrompt: 'OLD-PROMPT', agent: 'OLD-SKILL' })

describe('session startup config reconcile', () => {
  it('detects a systemPrompt-only change', () => {
    expect(diffStartupConfig(applied, { ...direct, systemPrompt: 'NEW-PROMPT', agent: 'OLD-SKILL' }))
      .toEqual(['systemPrompt'])
  })

  it('detects an agent-only change', () => {
    expect(diffStartupConfig(applied, { ...direct, systemPrompt: 'OLD-PROMPT', agent: 'NEW-SKILL' }))
      .toEqual(['agent'])
  })

  it('detects a credential-only change in direct mode', () => {
    expect(diffStartupConfig(applied, { ...direct, apiKey: 'key-B', systemPrompt: 'OLD-PROMPT', agent: 'OLD-SKILL' }))
      .toEqual(['credential'])
  })

  it('reports nothing when systemPrompt, agent and key are all unchanged', () => {
    expect(diffStartupConfig(applied, { ...direct, systemPrompt: 'OLD-PROMPT', agent: 'OLD-SKILL' })).toEqual([])
  })

  it('ignores fields the caller did not declare', () => {
    // 普通聊天的 initClaudeCodeSession 不带 overrides：不能把设计会话判成配置漂移
    expect(diffStartupConfig(applied, direct)).toEqual([])
  })

  it('leaves credential reconciliation to the proxy in proxy mode', () => {
    const proxyApplied = buildStartupFingerprint({
      systemPrompt: 'OLD-PROMPT', agent: 'OLD-SKILL', apiKey: 'key-A', usesProxy: true,
    })
    expect(proxyApplied.credential).toBeUndefined()
    expect(diffStartupConfig(proxyApplied, {
      systemPrompt: 'OLD-PROMPT', agent: 'OLD-SKILL', apiKey: 'key-B', usesProxy: true,
    })).toEqual([])
  })

  it('treats a session without a fingerprint as unknown and restarts once', () => {
    expect(diffStartupConfig(undefined, direct)).toEqual(['credential'])
  })

  it('treats an empty key and a missing key as the same credential', () => {
    const oauthApplied = buildStartupFingerprint({ usesProxy: false })
    expect(diffStartupConfig(oauthApplied, { apiKey: '', usesProxy: false })).toEqual([])
    expect(diffStartupConfig(oauthApplied, { apiKey: undefined, usesProxy: false })).toEqual([])
    expect(diffStartupConfig(oauthApplied, { apiKey: 'key-A', usesProxy: false })).toEqual(['credential'])
  })

  it('never exposes the plaintext value through the fingerprint', () => {
    const fingerprint = buildStartupFingerprint({ ...direct, systemPrompt: 'LONG-DESIGN-PROMPT-STACK' })
    expect(JSON.stringify(fingerprint)).not.toContain('key-A')
    expect(JSON.stringify(fingerprint)).not.toContain('LONG-DESIGN-PROMPT-STACK')
    expect(fingerprint).toEqual(buildStartupFingerprint({ ...direct, systemPrompt: 'LONG-DESIGN-PROMPT-STACK' }))
    expect(buildStartupFingerprint({ apiKey: 'key-B', usesProxy: false }).credential)
      .not.toBe(buildStartupFingerprint({ apiKey: 'key-C', usesProxy: false }).credential)
  })

  // ── 队友能力白名单（skills / mcpServers）：与 systemPrompt 同口径，spawn 期
  //    一次性下发，运行中的进程收不到更新 —— 变更必须触发重启对账。
  const caps = { skills: ['officecli'], mcpServers: ['github'] }

  it('detects a capabilities change on a teammate DM session', () => {
    const appliedCaps = buildStartupFingerprint({ ...direct, ...caps })
    expect(diffStartupConfig(appliedCaps, { ...direct, ...caps })).toEqual([])
    expect(diffStartupConfig(appliedCaps, { ...direct, skills: ['officecli', 'dataviz'], mcpServers: ['github'] }))
      .toEqual(['capabilities'])
    expect(diffStartupConfig(appliedCaps, { ...direct, skills: ['officecli'], mcpServers: [] }))
      .toEqual(['capabilities'])
  })

  it('does not reconcile capabilities the caller did not declare', () => {
    // 非队友会话（capabilities 未声明）不得因为旧指纹里有 capabilities 而误判漂移
    const appliedCaps = buildStartupFingerprint({ ...direct, ...caps })
    expect(diffStartupConfig(appliedCaps, direct)).toEqual([])
  })

  // #160：队友工具面与能力白名单同口径 —— 只在 teammateDm 会话声明，
  // 变更（例如会话类型被改写）必须触发一次重启，普通会话不受影响。
  it('detects a team-tools change only when the caller declared it', () => {
    const applied = buildStartupFingerprint({ ...direct, ...caps, teamAgentTeammateId: 'tm-scout' })
    expect(diffStartupConfig(applied, { ...direct, ...caps, teamAgentTeammateId: 'tm-scout' })).toEqual([])
    expect(diffStartupConfig(applied, { ...direct, ...caps, teamAgentTeammateId: 'tm-router' }))
      .toEqual(['capabilities'])
    // 会话不再是 DM：工具面必须撤下，也要一次重启
    expect(diffStartupConfig(applied, { ...direct, ...caps })).toEqual(['capabilities'])
    // 普通编码会话（完全没有能力声明）不参与对账
    expect(diffStartupConfig(applied, direct)).toEqual([])
  })
})
