import { describe, it, expect } from 'vitest'
import {
  MAX_BACKUP_MODELS,
  RATE_LIMIT_COOLDOWN_MS,
  classifyModelFailure,
  failoverCooldownMs,
  isFailoverFailure,
  modelKey,
  nextBackupModel,
  normalizeBackupModels,
  normalizeModelRef,
  parseBackupModelsJson,
  shouldRestorePrimary,
  turnProducedWork,
  type ModelRef,
} from '../modelFailover'

const PRIMARY: ModelRef = { provider: 'anthropic', model: 'claude-sonnet-4-6', effort: 'high' }
const BACKUP_A: ModelRef = { provider: 'openai', model: 'gpt-5', effort: 'medium' }
const BACKUP_B: ModelRef = { provider: 'anthropic', model: 'claude-opus-4-1', effort: 'max' }

describe('classifyModelFailure', () => {
  it('classifies billing exhaustion', () => {
    expect(classifyModelFailure('402 Payment Required: insufficient_quota')).toBe('billing')
    expect(classifyModelFailure('You exceeded your current quota, please check your plan and billing details')).toBe('billing')
  })

  it('classifies rate limits', () => {
    expect(classifyModelFailure('API Error: 429 {"error":{"message":"slow down"}}')).toBe('rate_limit')
    expect(classifyModelFailure('inference exceeds tpm/rpm limit')).toBe('rate_limit')
    expect(classifyModelFailure('Rate limit reached for requests')).toBe('rate_limit')
  })

  it('classifies authentication failures', () => {
    expect(classifyModelFailure('API Error: 401 Unauthorized')).toBe('authentication')
    expect(classifyModelFailure('Invalid API key provided')).toBe('authentication')
    expect(classifyModelFailure('403 Forbidden')).toBe('authentication')
  })

  it('classifies timeouts before network errors', () => {
    expect(classifyModelFailure('Request timed out')).toBe('timeout')
    expect(classifyModelFailure('ETIMEDOUT: connect')).toBe('timeout')
  })

  it('classifies network failures', () => {
    expect(classifyModelFailure('fetch failed: ECONNREFUSED 127.0.0.1:443')).toBe('network')
    expect(classifyModelFailure('socket hang up')).toBe('network')
    expect(classifyModelFailure('API Error: 503 service unavailable')).toBe('network')
  })

  it('leaves unrelated failures unknown so they are not replayed on another model', () => {
    expect(classifyModelFailure('API Error: 400 invalid_request_error')).toBe('unknown')
    expect(classifyModelFailure('UnsupportedParamsError: thinking')).toBe('unknown')
    expect(classifyModelFailure('boom')).toBe('unknown')
    expect(classifyModelFailure(undefined)).toBe('unknown')
  })

  it('falls back to the already-classified category when the text has no clue', () => {
    expect(classifyModelFailure('', 'rate_limit')).toBe('rate_limit')
    expect(classifyModelFailure('boom', 'auth_error')).toBe('authentication')
    expect(classifyModelFailure('boom', 'server_error')).toBe('network')
    expect(classifyModelFailure('boom', 'unknown')).toBe('unknown')
  })

  it('treats every classified kind except unknown as failover-worthy', () => {
    expect(isFailoverFailure('billing')).toBe(true)
    expect(isFailoverFailure('rate_limit')).toBe(true)
    expect(isFailoverFailure('authentication')).toBe(true)
    expect(isFailoverFailure('network')).toBe(true)
    expect(isFailoverFailure('timeout')).toBe(true)
    expect(isFailoverFailure('unknown')).toBe(false)
  })
})

describe('failoverCooldownMs', () => {
  it('cools down rate limits so the primary is retried later', () => {
    expect(failoverCooldownMs('rate_limit')).toBe(RATE_LIMIT_COOLDOWN_MS)
  })

  it('never auto-returns for failures that need the user to fix something', () => {
    expect(failoverCooldownMs('billing')).toBe(0)
    expect(failoverCooldownMs('authentication')).toBe(0)
    expect(failoverCooldownMs('network')).toBe(0)
    expect(failoverCooldownMs('timeout')).toBe(0)
    expect(failoverCooldownMs('unknown')).toBe(0)
  })
})

describe('modelKey', () => {
  it('is provider/model so the same model behind two providers stays distinct', () => {
    expect(modelKey({ provider: 'anthropic', model: 'claude-sonnet-4-6' })).toBe('anthropic/claude-sonnet-4-6')
    expect(modelKey({ provider: 'openai', model: 'claude-sonnet-4-6' }))
      .not.toBe(modelKey({ provider: 'anthropic', model: 'claude-sonnet-4-6' }))
  })
})

describe('nextBackupModel', () => {
  it('returns the first untouched backup in order', () => {
    expect(nextBackupModel(PRIMARY, [BACKUP_A, BACKUP_B], [])).toEqual(BACKUP_A)
    expect(nextBackupModel(PRIMARY, [BACKUP_A, BACKUP_B], [modelKey(BACKUP_A)])).toEqual(BACKUP_B)
  })

  it('skips models that already had their replay', () => {
    expect(nextBackupModel(PRIMARY, [BACKUP_A, BACKUP_B], [modelKey(BACKUP_A), modelKey(BACKUP_B)])).toBeNull()
  })

  it('skips a backup that duplicates the primary', () => {
    expect(nextBackupModel(PRIMARY, [{ ...PRIMARY }], [])).toBeNull()
  })
})

describe('normalizeModelRef', () => {
  it('accepts a valid entry and defaults a missing effort to high', () => {
    expect(normalizeModelRef({ provider: 'openai', model: 'gpt-5' })).toEqual({
      provider: 'openai',
      model: 'gpt-5',
      effort: 'high',
    })
  })

  it('rejects malformed providers, models and effort levels', () => {
    expect(normalizeModelRef({ provider: '', model: 'gpt-5' })).toBeNull()
    expect(normalizeModelRef({ provider: 'openai', model: '' })).toBeNull()
    expect(normalizeModelRef({ provider: 'openai', model: 'gpt-5', effort: 'turbo' })).toBeNull()
    expect(normalizeModelRef({ provider: 'bad provider', model: 'gpt-5' })).toBeNull()
    expect(normalizeModelRef(null)).toBeNull()
  })
})

describe('normalizeBackupModels', () => {
  it('dedupes by provider/model and caps the list at MAX_BACKUP_MODELS', () => {
    const entries = [
      BACKUP_A,
      { ...BACKUP_A, effort: 'max' as const },
      BACKUP_B,
    ]
    expect(normalizeBackupModels(entries)).toEqual([BACKUP_A, BACKUP_B])

    const many = Array.from({ length: MAX_BACKUP_MODELS + 4 }, (_, index) => ({
      provider: 'openai',
      model: `gpt-${index}`,
      effort: 'high' as const,
    }))
    expect(normalizeBackupModels(many)).toHaveLength(MAX_BACKUP_MODELS)
  })

  it('drops invalid entries instead of failing the whole list', () => {
    expect(normalizeBackupModels([BACKUP_A, { provider: 'openai' }, 'nope'])).toEqual([BACKUP_A])
    expect(normalizeBackupModels(undefined)).toEqual([])
    expect(normalizeBackupModels('nope')).toEqual([])
  })
})

describe('parseBackupModelsJson', () => {
  it('tolerates corrupt JSON from old rows', () => {
    expect(parseBackupModelsJson('not json')).toEqual([])
    expect(parseBackupModelsJson('')).toEqual([])
    expect(parseBackupModelsJson('{"provider":"openai"}')).toEqual([])
  })

  it('parses and normalizes a valid row payload', () => {
    expect(parseBackupModelsJson(JSON.stringify([BACKUP_A, { provider: 'x' }]))).toEqual([BACKUP_A])
  })
})

describe('turnProducedWork', () => {
  it('replays only when the turn has produced nothing visible', () => {
    expect(turnProducedWork({})).toBe(false)
    expect(turnProducedWork({ text: '   ' })).toBe(false)
  })

  it('treats any text, reasoning or tool call as real work', () => {
    expect(turnProducedWork({ text: 'hello' })).toBe(true)
    expect(turnProducedWork({ messageContent: 'hello' })).toBe(true)
    expect(turnProducedWork({ hasToolCalls: true })).toBe(true)
  })
})

describe('shouldRestorePrimary', () => {
  const state = {
    primary: PRIMARY,
    active: BACKUP_A,
    reason: 'rate_limit' as const,
    usageLimitReturnAt: 1_000,
    tried: [modelKey(PRIMARY)],
  }

  it('returns once the usage-limit cooldown expires', () => {
    expect(shouldRestorePrimary(state, 999)).toBe(false)
    expect(shouldRestorePrimary(state, 1_000)).toBe(true)
  })

  it('never auto-returns without a cooldown or without a failover', () => {
    expect(shouldRestorePrimary({ ...state, usageLimitReturnAt: null }, 2_000)).toBe(false)
    expect(shouldRestorePrimary(undefined, 2_000)).toBe(false)
  })
})
