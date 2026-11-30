/**
 * LLM Service - Lightweight wrapper for direct LLM API calls
 *
 * Used for non-Agent features like commit message generation.
 * The main chat Agent now uses ClaudeCodeProcessManager instead.
 */

import { ref } from 'vue'
import { errorHandler } from '@/services/errorHandler'
import { api } from '@/services/electronAPI'
import { useSettingsStore } from '@/stores/settings'
import { withRetryAndTimeout, DEFAULT_API_TIMEOUT_MS } from '@/utils/retry'

export interface LLMConfig {
  provider: string
  apiKey: string
  baseUrl?: string
  model?: string
}

export const llmState = {
  provider: ref<string>(''),
  isConfigured: ref<boolean>(false),
}

let currentConfig: LLMConfig | null = null

export async function initLLMService(config?: LLMConfig): Promise<void> {
  if (config) {
    currentConfig = config
    llmState.provider.value = config.provider
    llmState.isConfigured.value = !!config.apiKey
  } else {
    // Try to load from settings
    try {
      const settings = useSettingsStore()
      const cfg = settings.config
      if (cfg.apiKey) {
        currentConfig = {
          provider: cfg.provider,
          apiKey: cfg.apiKey,
          baseUrl: cfg.baseUrl,
          model: cfg.model,
        }
        llmState.provider.value = cfg.provider
        llmState.isConfigured.value = true
      }
    } catch (e) {
      console.warn('[LLM] Failed to load config from settings:', e)
    }
  }
}

export function updateConfig(config: LLMConfig): void {
  currentConfig = config
  llmState.provider.value = config.provider
  llmState.isConfigured.value = !!config.apiKey
}

export function isLLMConfigured(): boolean {
  return !!currentConfig?.apiKey
}

function buildApiUrl(baseUrl: string | undefined, defaultBase: string, endpoint: string): string {
  if (!baseUrl) {
    return `${defaultBase}${endpoint}`
  }
  // Normalize baseUrl: remove trailing slash
  const normalized = baseUrl.replace(/\/$/, '')
  // If baseUrl already ends with the endpoint path, use it as-is
  if (normalized.endsWith(endpoint)) {
    return normalized
  }
  // If baseUrl ends with /v1, append the rest of the endpoint
  if (normalized.endsWith('/v1')) {
    return `${normalized}${endpoint.replace('/v1', '')}`
  }
  // Otherwise, append the full endpoint
  return `${normalized}${endpoint}`
}

function isOfficialAnthropic(baseUrl: string | undefined): boolean {
  if (!baseUrl) return true
  const normalized = baseUrl.replace(/\/+$/, '').toLowerCase()
  return normalized === 'https://api.anthropic.com' || normalized === 'https://api.anthropic.com/v1'
}

function buildAnthropicHeaders(apiKey: string, baseUrl: string | undefined): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
  }

  if (isOfficialAnthropic(baseUrl)) {
    headers['x-api-key'] = apiKey
  } else {
    headers['Authorization'] = `Bearer ${apiKey}`
    headers['x-api-key'] = apiKey
  }

  return headers
}

function classifyAnthropicError(response: { ok: boolean; status?: number; data?: string; error?: string } | null, provider: string, baseUrl: string | undefined): Error {
  if (!response) {
    return new Error('无法连接到 API 服务器，请检查网络连接。')
  }

  const text = response.error || response.data || ''
  const status = response.status

  if (text.includes('Please use Claude Code') || text.includes('third-party client')) {
    return new Error('当前认证方式不支持直接调用 API。请使用 API Key 认证方式（在设置中选择 Anthropic 并填写 API Key），或确认 Base URL 配置正确。')
  }

  if (status === 401 || status === 403) {
    if (text.includes('invalid') || text.includes('Invalid')) {
      return new Error('API Key 无效，请检查设置中的 API Key 配置。')
    }
    return new Error('认证失败，请检查 API Key 和 Base URL 配置。')
  }

  const classified = errorHandler.handleError(
    new Error(`API error: ${status ?? 'unknown'} - ${text.slice(0, 200)}`),
    { provider, baseUrl, phase: 'send' }
  )
  return new Error(classified.message)
}

export async function sendMessage(
  messages: Array<{ role: string; content: string }>,
  options?: { maxTokens?: number; system?: string; timeoutMs?: number; maxRetries?: number; model?: string },
): Promise<string> {
  if (!currentConfig?.apiKey) {
    throw new Error('LLM not configured')
  }

  const { provider, apiKey, baseUrl } = currentConfig
  // options.model 只覆盖本次请求: currentConfig 是模块级共享的, 改它会影响其它直连调用方
  const model = options?.model || currentConfig.model
  console.log('[LLM] sendMessage called:', { provider, baseUrl, model, hasApiKey: !!apiKey })

  const timeoutMs = options?.timeoutMs || DEFAULT_API_TIMEOUT_MS

  return await withRetryAndTimeout(
    async () => {
      if (provider === 'anthropic' || provider === 'anthropic_compatible') {
        const url = buildApiUrl(baseUrl, 'https://api.anthropic.com', '/v1/messages')
        console.log('[LLM] Anthropic URL:', url)
        const headers = buildAnthropicHeaders(apiKey, baseUrl)
        const response = await api.httpFetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model: model || 'claude-3-sonnet-20240229',
            max_tokens: options?.maxTokens || 1024,
            ...(options?.system ? { system: options.system } : {}),
            messages: messages.map(m => ({
              role: m.role as 'user' | 'assistant',
              content: m.content,
            })),
          }),
          timeoutMs,
        })

        if (!response || !response.ok) {
          const text = response?.error || response?.data || ''
          console.log('[LLM] Anthropic API error response:', text.slice(0, 500))
          throw classifyAnthropicError(response, provider, baseUrl)
        }

        const responseText = response.data
        console.log('[LLM] Anthropic raw response:', responseText.slice(0, 500))
        let data
        try {
          data = JSON.parse(responseText)
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e)
          throw new Error(`Invalid JSON response from API. Please check your Base URL setting. Error: ${message}`)
        }
        return data.content?.[0]?.text || ''
      }

      // OpenAI-compatible fallback
      const url = buildApiUrl(baseUrl, 'https://api.openai.com', '/v1/chat/completions')
      console.log('[LLM] OpenAI URL:', url)
      const response = await api.httpFetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: model || 'gpt-4',
          max_tokens: options?.maxTokens || 1024,
          messages: [
            ...(options?.system ? [{ role: 'system', content: options.system }] : []),
            ...messages,
          ],
        }),
        timeoutMs,
      })

      if (!response || !response.ok) {
        const text = response?.error || response?.data || ''
        console.log('[LLM] OpenAI API error response:', text.slice(0, 500))
        const classified = errorHandler.handleError(
          new Error(`API error: ${response?.status ?? 'unknown'} - ${text.slice(0, 200)}`),
          { provider, baseUrl, phase: 'send' }
        )
        throw new Error(classified.message)
      }

      const responseText = response.data
      console.log('[LLM] OpenAI raw response:', responseText.slice(0, 500))
      let data
      try {
        data = JSON.parse(responseText)
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e)
        throw new Error(`Invalid JSON response from API. Please check your Base URL setting. Error: ${message}`)
      }
      return data.choices?.[0]?.message?.content || ''
    },
    {
      timeoutMs,
      // undefined 时 withRetryAndTimeout 会用它自己的默认重试次数
      maxRetries: options?.maxRetries,
      onRetry: (attempt, error, delayMs) => {
        console.log(`[LLM] 第 ${attempt} 次重试，等待 ${delayMs}ms，错误: ${error.message}`)
      }
    }
  )
}
