/**
 * 后台记忆 review 的模型调用（#167）。
 *
 * review 是低价值、可失败的旁路：只挑一份已配置的「便宜档」模型，
 * 任何失败都抛给 review 服务去记日志并放弃本次整理，不影响主对话。
 */
import { net } from 'electron'
import { readGuiSettingsSync } from '../ipc/settingsIpc'
import type { AgentMemoryReviewPrompt } from './agentMemoryReview'

interface ProviderConfig {
  apiKey?: string
  baseUrl?: string
  sonnetModel?: string
  haikuModel?: string
}

type Complete = (prompt: AgentMemoryReviewPrompt) => Promise<string>

function pickConfig(settings: Record<string, unknown>): {
  kind: 'anthropic' | 'openai' | 'gemini'
  config: ProviderConfig
  model: string
} | null {
  const anthropic = settings.anthropicConfig as ProviderConfig | undefined
  if (anthropic?.apiKey) {
    return { kind: 'anthropic', config: anthropic, model: anthropic.haikuModel || anthropic.sonnetModel || 'claude-3-5-haiku-latest' }
  }
  const openai = settings.openaiConfig as ProviderConfig | undefined
  if (openai?.apiKey) {
    return { kind: 'openai', config: openai, model: openai.haikuModel || openai.sonnetModel || 'gpt-4o-mini' }
  }
  const gemini = settings.geminiConfig as ProviderConfig | undefined
  if (gemini?.apiKey) {
    return { kind: 'gemini', config: gemini, model: gemini.haikuModel || gemini.sonnetModel || 'gemini-1.5-flash-latest' }
  }
  return null
}

/**
 * 用当前 GUI 设置构造一个 review 补全函数；没有可用凭据时返回 null，
 * 宿主据此跳过后台 review（只是没有自动整理，记忆与工具仍可用）。
 */
export function createAgentMemoryReviewCompleter(
  loadSettings: () => Record<string, unknown> | null = readGuiSettingsSync,
): Complete | null {
  const settings = loadSettings()
  if (!settings) return null
  const picked = pickConfig(settings)
  if (!picked) return null
  const { kind, config, model } = picked

  return async (prompt) => {
    if (kind === 'anthropic') {
      const base = (config.baseUrl || 'https://api.anthropic.com').replace(/\/+$/, '')
      const res = await net.fetch(`${base}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': config.apiKey || '',
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model,
          max_tokens: 1200,
          system: prompt.system,
          messages: [{ role: 'user', content: prompt.user }],
        }),
      })
      const body = await res.text()
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 300)}`)
      const data = JSON.parse(body) as { content?: Array<{ type?: string; text?: string }> }
      const block = data.content?.find(item => item.type === 'text')
      if (!block?.text?.trim()) throw new Error('Empty response from Anthropic endpoint')
      return block.text.trim()
    }

    if (kind === 'openai') {
      const base = (config.baseUrl || 'https://api.openai.com/v1').replace(/\/+$/, '')
      const res = await net.fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
          model,
          max_tokens: 1200,
          temperature: 0.2,
          messages: [
            { role: 'system', content: prompt.system },
            { role: 'user', content: prompt.user },
          ],
        }),
      })
      const body = await res.text()
      if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 300)}`)
      const data = JSON.parse(body) as { choices?: Array<{ message?: { content?: string } }> }
      const content = data.choices?.[0]?.message?.content
      if (!content?.trim()) throw new Error('Empty response from OpenAI-compatible endpoint')
      return content.trim()
    }

    const base = (config.baseUrl || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '')
    const res = await net.fetch(
      `${base}/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(config.apiKey || '')}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { role: 'system', parts: [{ text: prompt.system }] },
          contents: [{ role: 'user', parts: [{ text: prompt.user }] }],
          generationConfig: { maxOutputTokens: 1200, temperature: 0.2 },
        }),
      },
    )
    const body = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 300)}`)
    const data = JSON.parse(body) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
    }
    const text = data.candidates?.[0]?.content?.parts?.map(part => part.text ?? '').join('') ?? ''
    if (!text.trim()) throw new Error('Empty response from Gemini endpoint')
    return text.trim()
  }
}
