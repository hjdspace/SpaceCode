// aiNextReply 特征化测试：最后一轮提取与截断、prompt 结构、建议清洗、
// 候选缓存 + single-flight（同一 candidate.id 不重复烧 token）。
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import type { Message } from '@/types'
import {
  buildNextReplyPrompt,
  clearNextReplyCache,
  extractLastTurnPair,
  getNextReplySuggestion,
  normalizeGeneratedSuggestion,
  stripDataUrls,
} from '@/services/aiNextReply'

vi.mock('@/services/llm', () => ({
  initLLMService: vi.fn().mockResolvedValue(undefined),
  sendMessage: vi.fn().mockResolvedValue(''),
  llmState: { provider: { value: '' }, isConfigured: { value: false } },
}))

import { initLLMService, sendMessage } from '@/services/llm'
import { useSettingsStore } from '@/stores/settings'

const mockedSendMessage = vi.mocked(sendMessage)

function msg(partial: Partial<Message> & { id: string; role: Message['role'] }): Message {
  return { content: '', timestamp: 1, ...partial }
}

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
  vi.clearAllMocks()
  clearNextReplyCache()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('stripDataUrls', () => {
  it('把 base64 图片 payload 换成占位符', () => {
    const input = '看这张图 data:image/png;base64,AAAA1234== 好吗'
    expect(stripDataUrls(input)).toBe('看这张图 [图片] 好吗')
  })
})

describe('extractLastTurnPair', () => {
  it('从尾向前扫出最后一轮问答并按上限截断', () => {
    const messages = [
      msg({ id: 'u0', role: 'user', content: 'first question' }),
      msg({ id: 'a0', role: 'assistant', content: 'first answer' }),
      msg({ id: 'u1', role: 'user', content: 'x'.repeat(1300) }),
      msg({ id: 'a1', role: 'assistant', content: 'y'.repeat(3100) }),
    ]
    const pair = extractLastTurnPair(messages)
    expect(pair?.userMessage).toBe(`${'x'.repeat(1200)}…`)
    expect(pair?.assistantMessage).toBe(`${'y'.repeat(3000)}…`)
  })

  it('最后一条不是 assistant 或缺少 user 时返回 null', () => {
    expect(extractLastTurnPair([msg({ id: 'u1', role: 'user', content: 'hi' })])).toBeNull()
    expect(extractLastTurnPair([msg({ id: 'a1', role: 'assistant', content: 'hi' })])).toBeNull()
  })

  it('空正文的最后一轮返回 null', () => {
    const messages = [
      msg({ id: 'u1', role: 'user', content: 'hi' }),
      msg({ id: 'a1', role: 'assistant', content: '   ' }),
    ]
    expect(extractLastTurnPair(messages)).toBeNull()
  })
})

describe('buildNextReplyPrompt', () => {
  it('中文 prompt 要求只输出建议文本，none 表示无可建议', () => {
    const prompt = buildNextReplyPrompt({ userMessage: 'q', assistantMessage: 'a' }, true)
    expect(prompt.system).toContain('只输出建议文本本身')
    expect(prompt.system).toContain('none')
    expect(prompt.user).toContain('q')
    expect(prompt.user).toContain('a')
  })

  it('英文 prompt 同构', () => {
    const prompt = buildNextReplyPrompt({ userMessage: 'q', assistantMessage: 'a' }, false)
    expect(prompt.system).toContain('Output only the suggestion text')
    expect(prompt.user).toContain('q')
  })
})

describe('normalizeGeneratedSuggestion', () => {
  it('剥引号、列表前缀与「建议：」标签', () => {
    expect(normalizeGeneratedSuggestion('"先跑一遍测试"')).toBe('先跑一遍测试')
    expect(normalizeGeneratedSuggestion('1. 补充单元测试')).toBe('补充单元测试')
    expect(normalizeGeneratedSuggestion('建议：重构目录')).toBe('重构目录')
  })

  it('识别 none 哨兵与空值', () => {
    expect(normalizeGeneratedSuggestion('none')).toBeNull()
    expect(normalizeGeneratedSuggestion('无')).toBeNull()
    expect(normalizeGeneratedSuggestion('')).toBeNull()
    expect(normalizeGeneratedSuggestion(null)).toBeNull()
  })

  it('超长截断到 120 字符加省略号', () => {
    const long = 'x'.repeat(150)
    expect(normalizeGeneratedSuggestion(long)).toBe(`${'x'.repeat(120)}…`)
  })
})

describe('getNextReplySuggestion', () => {  function setupSettings(apiKey: string) {
    const settings = useSettingsStore()
    settings.authMethod = 'anthropic_compatible'
    settings.anthropicConfig = {
      ...settings.anthropicConfig,
      apiKey,
      haikuModel: 'claude-haiku-test',
    }
    return settings
  }

  const pair = { userMessage: 'q', assistantMessage: 'a' }

  it('模型产出经清洗后返回', async () => {
    setupSettings('key')
    mockedSendMessage.mockResolvedValue('"先把导航栏改成吸顶"')
    await expect(getNextReplySuggestion('c1', pair, true)).resolves.toBe('先把导航栏改成吸顶')
    // 用 haiku 快速槽位
    expect(mockedSendMessage.mock.calls[0][1]?.model).toBe('claude-haiku-test')
  })

  it('模型输出 none 时返回 null 且缓存该结果', async () => {
    setupSettings('key')
    mockedSendMessage.mockResolvedValue('none')
    await expect(getNextReplySuggestion('c2', pair, true)).resolves.toBeNull()
    // 缓存命中：第二次不再发请求
    await expect(getNextReplySuggestion('c2', pair, true)).resolves.toBeNull()
    expect(mockedSendMessage).toHaveBeenCalledTimes(1)
  })

  it('请求失败静默返回 null，同样缓存', async () => {
    setupSettings('key')
    mockedSendMessage.mockRejectedValue(new Error('boom'))
    await expect(getNextReplySuggestion('c3', pair, true)).resolves.toBeNull()
    expect(mockedSendMessage).toHaveBeenCalledTimes(1)
    await expect(getNextReplySuggestion('c3', pair, true)).resolves.toBeNull()
    expect(mockedSendMessage).toHaveBeenCalledTimes(1)
  })

  it('无 API Key（OAuth 登录）不发请求直接降级', async () => {
    setupSettings('')
    await expect(getNextReplySuggestion('c4', pair, true)).resolves.toBeNull()
    expect(mockedSendMessage).not.toHaveBeenCalled()
  })

  it('并发调用同一候选只发一次请求（single-flight，重复调用即时返回）', async () => {
    setupSettings('key')
    let resolveRpc: ((v: string) => void) = () => {}
    mockedSendMessage.mockImplementation(
      () => new Promise<string>((resolve) => { resolveRpc = resolve }),
    )
    const p1 = getNextReplySuggestion('c5', pair, true)
    // 第二个调用在在途窗口内到达：不共享 Promise，直接返回 null 降级
    await expect(getNextReplySuggestion('c5', pair, true)).resolves.toBeNull()
    expect(mockedSendMessage).toHaveBeenCalledTimes(1)
    resolveRpc('"答案"')
    await expect(p1).resolves.toBe('答案')
    // 结果经缓存可达
    await expect(getNextReplySuggestion('c5', pair, true)).resolves.toBe('答案')
    expect(mockedSendMessage).toHaveBeenCalledTimes(1)
  })

  it('请求前初始化 LLM service', async () => {
    setupSettings('key')
    mockedSendMessage.mockResolvedValue('ok')
    await getNextReplySuggestion('c6', pair, true)
    expect(initLLMService).toHaveBeenCalledOnce()
  })
})
