import { defineStore } from 'pinia'
import { ref, computed, watch } from 'vue'
import { type Locale, applyLocale, detectSystemLanguage, i18n } from '@/i18n'
import { api } from '@/services/electronAPI'
import { resolveContextWindowOverrides } from '@/utils/contextUsage'
import type { ModelProfile, ModelCapabilityOverride, ModelDetectedCapabilities, ProfilesFile, ProfileApplyFailure } from '@/types/profile'
import type { ImageGenConfig } from '@/shared/imageGenReference'
import type { RouterConfig } from '@/types/workRouting'
import { type EffortLevel, normalizeEffortLevel } from '@/shared/effort'
import {
  normalizeSuperAgentMaxWorkers,
  SUPER_AGENT_DEFAULT_MAX_WORKERS,
} from '@/shared/channels/superAgent'

export type AuthMethod = 'anthropic_compatible' | 'openai_compatible' | 'gemini_api' | 'claudeai' | 'console'

export type EngineSource = 'bundled' | 'installed'

export interface ProviderConfig {
  baseUrl: string
  apiKey: string
  haikuModel: string
  sonnetModel: string
  opusModel: string
}

/** Default context window (tokens) shared by most models. */
export const DEFAULT_CONTEXT_WINDOW = 200_000

/** Preset context window options offered in the UI. */
export const CONTEXT_WINDOW_PRESETS = [
  { label: '128K', value: 128_000 },
  { label: '200K', value: 200_000 },
  { label: '256K', value: 256_000 },
  { label: '400K', value: 400_000 },
  { label: '1M', value: 1_000_000 },
] as const

export interface OAuthAccountInfo {
  email: string
  subscription?: string
}

export type EngineType = 'claude-code' | 'pi'

export type PermissionMode = 'default' | 'plan' | 'acceptEdits' | 'bypassPermissions'

export interface AppearanceSettings {
  theme: 'system' | 'light' | 'dark' | 'anthropic' | 'anthropic-dark'
  fontSize: number
  fontFamily: string
  codeFontFamily: string
  density: 'compact' | 'default' | 'comfortable'
  showLineNumbers: boolean
  wordWrap: boolean
  showMinimap: boolean
  smoothScrolling: boolean
  accentColor: string
  /** Show context % chip in chat header (default: on). */
  showContextUsage?: boolean
  /** Play a notification sound when a chat task completes (default: off). */
  soundOnTaskComplete?: boolean
  /** Show a desktop system notification when a chat task completes (default: on). */
  desktopNotifyOnTaskComplete?: boolean
  /** Show a desktop system notification when the chat is waiting for the user to answer or approve (default: on). */
  desktopNotifyOnWaiting?: boolean
}

export interface AuthSettings {
  authMethod: AuthMethod
  anthropicConfig: ProviderConfig
  openaiConfig: ProviderConfig
  geminiConfig: ProviderConfig
  oauthAccount: OAuthAccountInfo | null
  projectRoot: string
  thinkingEnabled?: boolean
  language?: Locale
  engineType?: EngineType
  permissionMode?: PermissionMode
  appearance?: AppearanceSettings
  engineSource?: EngineSource
  installedCliPath?: string
  lastViewedChangelogVersion?: string
  effortLevel?: EffortLevel
  /** Per-model context window overrides (modelId → token count). */
  modelContextWindows?: Record<string, number>
  /** Per-model capability overrides (contextWindow / maxTokens / supportsImages). */
  modelCapabilities?: Record<string, ModelCapabilityOverride>
  /** 上游端点/目录探测到的模型能力缓存（独立于 Profile，用户覆盖优先于它）。 */
  modelDetectedCapabilities?: Record<string, ModelDetectedCapabilities>
  /** 是否启用 RTK (Rust Token Killer) token 优化 */
  rtkEnabled?: boolean
  /** 是否用 AI 总结首条消息生成会话标题；关闭时沿用截取命名 */
  aiSessionTitleEnabled?: boolean
  /** 是否在回合结束后用 AI 生成「下一步建议」（LLM 版）；关闭时只显示静态规则建议 */
  aiNextReplyEnabled?: boolean
  /** 是否在侧边栏显示技能管理器入口；默认隐藏 */
  showSkillsManagerEntry?: boolean
  /** 自动归档阈值（天）：超过这么多天未更新的会话自动归档。0 = 禁用（默认）。 */
  archiveAfterDays?: number
  /** 有启用中的定时任务或任务执行中时阻止系统休眠（默认关）。 */
  cronKeepAwake?: boolean
  /** Super Agent 并行 Worker 上限（安全阀，默认 10）。串行固定 1，并行至少 2。 */
  superAgentMaxWorkers?: number
  /** 语音模型的自定义下载地址，仅作为 GitHub 与镜像都失败后的第三顺位来源 */
  voiceInputCustomUrl?: string
  /** 用户最近一次在输入框下拉中选择的模型（实际模型名，非别名）。
   *  持久化以避免 GUI 重启后回退到 sonnet 槽位。 */
  lastSelectedModel?: string
  /** 首次启动引导是否已走完（走完或用户明确「不再提醒」）。 */
  hasCompletedOnboarding?: boolean
  /** 生图模型配置。独立于 Profile：生图账号与对话账号是两套，跟着 Profile 切换会迫使重复填写。
   *  apiKey 只写 —— 主进程回读时清空，是否已配置看 hasApiKey。 */
  imageGenConfig?: ImageGenConfig | null
  /** 办公助手路由配置。独立于 Profile；默认开启并跟随当前登录方式的快速模型槽位。 */
  routerConfig?: RouterConfig
}

const SETTINGS_STORAGE_KEY = 'claude_desktop_settings'
const LEGACY_STORAGE_KEY = 'llm_settings'

// All Electron API calls go through the centralized api wrapper

function createDefaultProviderConfig(): ProviderConfig {
  return {
    baseUrl: '',
    apiKey: '',
    haikuModel: '',
    sonnetModel: '',
    opusModel: ''
  }
}

export const DEFAULT_ROUTER_CONFIG: RouterConfig = {
  enabled: true,
  modelSource: 'follow-fast',
}

/** 未知/损坏的持久化值一律收敛到默认值，避免 hydrate 出一个半截配置。 */
export function normalizeRouterConfig(value: unknown): RouterConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...DEFAULT_ROUTER_CONFIG }
  }
  const record = value as Record<string, unknown>
  const modelSource = record.modelSource === 'custom'
    ? 'custom'
    : record.modelSource === 'jev'
      ? 'jev'
      : 'follow-fast'
  const provider = record.provider === 'openai'
    ? 'openai'
    : record.provider === 'anthropic'
      ? 'anthropic'
      : undefined
  const baseUrl = typeof record.baseUrl === 'string' && record.baseUrl ? record.baseUrl : undefined
  const apiKey = typeof record.apiKey === 'string' && record.apiKey ? record.apiKey : undefined
  const model = typeof record.model === 'string' && record.model ? record.model : undefined
  const jevEndpoint = typeof record.jevEndpoint === 'string' && record.jevEndpoint ? record.jevEndpoint : undefined
  const jevApiKey = typeof record.jevApiKey === 'string' && record.jevApiKey ? record.jevApiKey : undefined
  const jevModel = typeof record.jevModel === 'string' && record.jevModel ? record.jevModel : undefined
  return {
    enabled: record.enabled !== false,
    modelSource,
    ...(provider ? { provider } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(model ? { model } : {}),
    ...(jevEndpoint ? { jevEndpoint } : {}),
    ...(jevApiKey ? { jevApiKey } : {}),
    ...(jevModel ? { jevModel } : {}),
  }
}

function loadSavedSettings(): Partial<AuthSettings> {
  try {
    const saved = localStorage.getItem(SETTINGS_STORAGE_KEY)
    if (saved) {
      return JSON.parse(saved)
    }
  } catch (e) {
    console.error('[Settings] Failed to load saved settings')
  }
  return {}
}

function parseSavedSettings(saved: string | null | undefined): Partial<AuthSettings> {
  if (!saved) return {}
  try {
    return JSON.parse(saved)
  } catch {
    return {}
  }
}

// 检查环境变量配置是否包含有效的API凭证
function checkEnvHasCredentials(envSettings: Partial<AuthSettings>, authMethod: AuthMethod): boolean {
  switch (authMethod) {
    case 'anthropic_compatible':
      return !!(envSettings.anthropicConfig?.apiKey || envSettings.anthropicConfig?.baseUrl)
    case 'openai_compatible':
      return !!(envSettings.openaiConfig?.apiKey || envSettings.openaiConfig?.baseUrl)
    case 'gemini_api':
      return !!(envSettings.geminiConfig?.apiKey || envSettings.geminiConfig?.baseUrl)
    default:
      return false
  }
}

function loadLegacySettings(): Partial<AuthSettings> {
  try {
    const saved = localStorage.getItem(LEGACY_STORAGE_KEY)
    if (saved) {
      const parsed = JSON.parse(saved)
      const settings: Partial<AuthSettings> = {}

      if (parsed.provider === 'anthropic') {
        settings.authMethod = 'anthropic_compatible'
        settings.anthropicConfig = {
          ...createDefaultProviderConfig(),
          baseUrl: parsed.baseUrl || parsed.apiUrl || '',
          apiKey: parsed.apiKey || ''
        }
      } else if (parsed.provider === 'openai') {
        settings.authMethod = 'openai_compatible'
        settings.openaiConfig = {
          ...createDefaultProviderConfig(),
          baseUrl: parsed.baseUrl || parsed.apiUrl || '',
          apiKey: parsed.apiKey || '',
          sonnetModel: parsed.model || ''
        }
      }

      settings.projectRoot = parsed.projectRoot
      return settings
    }
  } catch (e) {
    console.error('[Settings] Failed to load legacy settings')
  }
  return {}
}

async function loadEnvSettings(): Promise<Partial<AuthSettings>> {
  try {
    const [
      llmProvider,
      anthropicKey,
      openaiKey,
      openaiBaseUrl,
      anthropicBaseUrl,
      openaiModel,
      geminiKey,
      geminiBaseUrl,
    ] = await Promise.all([
      api.getEnv('LLM_PROVIDER'),
      api.getEnv('ANTHROPIC_API_KEY'),
      api.getEnv('OPENAI_API_KEY'),
      api.getEnv('OPENAI_BASE_URL'),
      api.getEnv('ANTHROPIC_BASE_URL'),
      api.getEnv('OPENAI_MODEL'),
      api.getEnv('GEMINI_API_KEY'),
      api.getEnv('GEMINI_BASE_URL'),
    ])

    // 优先根据 LLM_PROVIDER 环境变量判断
    if (llmProvider === 'openai' || llmProvider === 'openai_compatible') {
      if (openaiKey || openaiBaseUrl) {
        return {
          authMethod: 'openai_compatible',
          openaiConfig: {
            ...createDefaultProviderConfig(),
            baseUrl: openaiBaseUrl || '',
            apiKey: openaiKey || '',
            sonnetModel: openaiModel || ''
          }
        }
      }
    } else if (llmProvider === 'anthropic' || llmProvider === 'anthropic_compatible') {
      if (anthropicKey || anthropicBaseUrl) {
        return {
          authMethod: 'anthropic_compatible',
          anthropicConfig: {
            ...createDefaultProviderConfig(),
            baseUrl: anthropicBaseUrl || '',
            apiKey: anthropicKey || ''
          }
        }
      }
    } else if (llmProvider === 'gemini' || llmProvider === 'gemini_api') {
      if (geminiKey || geminiBaseUrl) {
        return {
          authMethod: 'gemini_api',
          geminiConfig: {
            ...createDefaultProviderConfig(),
            baseUrl: geminiBaseUrl || '',
            apiKey: geminiKey || ''
          }
        }
      }
    }

    // 如果没有 LLM_PROVIDER，使用智能优先级检测
    // 优先级：Anthropic > OpenAI > Gemini（因为ANTHROPIC_*变量更明确）
    if (anthropicKey || anthropicBaseUrl) {
      return {
        authMethod: 'anthropic_compatible',
        anthropicConfig: {
          ...createDefaultProviderConfig(),
          baseUrl: anthropicBaseUrl || '',
          apiKey: anthropicKey || ''
        }
      }
    } else if (openaiKey || openaiBaseUrl) {
      return {
        authMethod: 'openai_compatible',
        openaiConfig: {
          ...createDefaultProviderConfig(),
          baseUrl: openaiBaseUrl || '',
          apiKey: openaiKey || '',
          sonnetModel: openaiModel || ''
        }
      }
    } else if (geminiKey || geminiBaseUrl) {
      return {
        authMethod: 'gemini_api',
        geminiConfig: {
          ...createDefaultProviderConfig(),
          baseUrl: geminiBaseUrl || '',
          apiKey: geminiKey || ''
        }
      }
    }
  } catch (e) {
    console.error('[Settings] Failed to load env settings')
  }
  return {}
}

export const useSettingsStore = defineStore('settings', () => {
  const saved = { ...loadLegacySettings(), ...loadSavedSettings() }

  // 默认使用anthropic_compatible（Claude Code的主要模式）
  const authMethod = ref<AuthMethod>(saved.authMethod || 'anthropic_compatible')
  const anthropicConfig = ref<ProviderConfig>({
    ...createDefaultProviderConfig(),
    ...(saved.anthropicConfig || {})
  })
  const openaiConfig = ref<ProviderConfig>({
    ...createDefaultProviderConfig(),
    ...(saved.openaiConfig || {})
  })
  const geminiConfig = ref<ProviderConfig>({
    ...createDefaultProviderConfig(),
    ...(saved.geminiConfig || {})
  })
  const oauthAccount = ref<OAuthAccountInfo | null>(saved.oauthAccount || null)
  const projectRoot = ref(saved.projectRoot || '')
  const effortLevel = ref<EffortLevel>(normalizeEffortLevel(saved.effortLevel))
  const thinkingEnabled = ref<boolean>(saved.thinkingEnabled !== undefined ? saved.thinkingEnabled : true)
  const language = ref<Locale>(saved.language || detectSystemLanguage())
  const engineType = ref<EngineType>(saved.engineType || 'claude-code')
  const permissionMode = ref<PermissionMode>(saved.permissionMode || 'default')
  const appearance = ref<AppearanceSettings>(saved.appearance || {
    theme: 'system',
    fontSize: 15,
    fontFamily: 'system',
    codeFontFamily: 'jetbrains',
    density: 'default',
    showLineNumbers: true,
    wordWrap: true,
    showMinimap: false,
    smoothScrolling: true,
    accentColor: 'blue',
    soundOnTaskComplete: false,
    desktopNotifyOnTaskComplete: true,
    desktopNotifyOnWaiting: true,
  })
  const engineSource = ref<EngineSource>(saved.engineSource || 'bundled')
  const installedCliPath = ref<string | null>(saved.installedCliPath || null)
  const lastViewedChangelogVersion = ref<string | null>(saved.lastViewedChangelogVersion || null)
  const modelContextWindows = ref<Record<string, number>>(saved.modelContextWindows || {})
  const modelCapabilities = ref<Record<string, ModelCapabilityOverride>>(saved.modelCapabilities || {})
  const modelDetectedCapabilities = ref<Record<string, ModelDetectedCapabilities>>(saved.modelDetectedCapabilities || {})
  const rtkEnabled = ref<boolean>(saved.rtkEnabled ?? false)
  const aiSessionTitleEnabled = ref<boolean>(saved.aiSessionTitleEnabled ?? false)
  // 下一步建议只剩 LLM 一条来源，默认开启；保存过 false 的老配置仍尊重其关闭。
  const aiNextReplyEnabled = ref<boolean>(saved.aiNextReplyEnabled ?? true)
  const showSkillsManagerEntry = ref<boolean>(saved.showSkillsManagerEntry ?? false)
  // 默认禁用：升级后若默认开启，超过阈值的旧会话会在首次启动时集体从侧栏消失。
  const archiveAfterDays = ref<number>(saved.archiveAfterDays ?? 0)
  const cronKeepAwake = ref<boolean>(saved.cronKeepAwake ?? false)
  // Super Agent 并行上限（安全阀）：缺省 10，非法值回落默认。
  const superAgentMaxWorkers = ref<number>(
    normalizeSuperAgentMaxWorkers(saved.superAgentMaxWorkers ?? SUPER_AGENT_DEFAULT_MAX_WORKERS),
  )
  const voiceInputCustomUrl = ref<string>(saved.voiceInputCustomUrl ?? '')
  const lastSelectedModel = ref<string>(saved.lastSelectedModel || '')
  const hasCompletedOnboarding = ref<boolean>(saved.hasCompletedOnboarding === true)
  const imageGenConfig = ref<ImageGenConfig | null>(saved.imageGenConfig ?? null)
  const routerConfig = ref<RouterConfig>(normalizeRouterConfig(saved.routerConfig))

  /** gui-settings.json / .env 的异步读取是否已经落定。
   *  首启动判定必须等它 — 否则标记还在默认 false，会给所有老用户误弹引导。 */
  const settingsReady = ref(false)

  // ── Profile 管理（多套模型配置切换）──
  const profiles = ref<ModelProfile[]>([])
  const activeProfileId = ref<string | null>(null)
  const expandedProfileId = ref<string | null>(null)  // UI 层：哪张卡展开

  // Computed: current provider for LLM service compatibility
  const provider = computed(() => {
    switch (authMethod.value) {
      case 'anthropic_compatible':
      case 'claudeai':
      case 'console':
        return 'anthropic' as const
      case 'openai_compatible':
        return 'openai' as const
      case 'gemini_api':
        return 'gemini' as const
      default:
        return 'openai' as const
    }
  })

  // Computed: legacy config format for backward compatibility
  const config = computed(() => {
    let apiKey = ''
    let baseUrl = ''
    let model = ''

    switch (authMethod.value) {
      case 'anthropic_compatible':
        apiKey = anthropicConfig.value.apiKey
        baseUrl = anthropicConfig.value.baseUrl
        model = anthropicConfig.value.sonnetModel
        break
      case 'openai_compatible':
        apiKey = openaiConfig.value.apiKey
        baseUrl = openaiConfig.value.baseUrl
        model = openaiConfig.value.sonnetModel
        break
      case 'gemini_api':
        apiKey = geminiConfig.value.apiKey
        baseUrl = geminiConfig.value.baseUrl
        model = geminiConfig.value.sonnetModel
        break
      case 'claudeai':
      case 'console':
        // OAuth-based, no direct API key
        break
    }

    return {
      provider: provider.value,
      apiKey,
      baseUrl: baseUrl || undefined,
      model: model || undefined,
      effortLevel: effortLevel.value
    }
  })

  const isConfigured = computed(() => {
    switch (authMethod.value) {
      case 'anthropic_compatible':
        return !!anthropicConfig.value.apiKey
      case 'openai_compatible':
        return !!openaiConfig.value.apiKey
      case 'gemini_api':
        return !!geminiConfig.value.apiKey
      case 'claudeai':
      case 'console':
        return !!oauthAccount.value
      default:
        return false
    }
  })

  // Get individual models from GUI config (for injecting into settings.json)
  function getHaikuModel(): string | undefined {
    switch (authMethod.value) {
      case 'anthropic_compatible': return anthropicConfig.value.haikuModel || undefined
      case 'openai_compatible': return openaiConfig.value.haikuModel || undefined
      case 'gemini_api': return geminiConfig.value.haikuModel || undefined
      default: return undefined
    }
  }

  function getSonnetModel(): string | undefined {
    switch (authMethod.value) {
      case 'anthropic_compatible': return anthropicConfig.value.sonnetModel || undefined
      case 'openai_compatible': return openaiConfig.value.sonnetModel || undefined
      case 'gemini_api': return geminiConfig.value.sonnetModel || undefined
      default: return undefined
    }
  }

  function getOpusModel(): string | undefined {
    switch (authMethod.value) {
      case 'anthropic_compatible': return anthropicConfig.value.opusModel || undefined
      case 'openai_compatible': return openaiConfig.value.opusModel || undefined
      case 'gemini_api': return geminiConfig.value.opusModel || undefined
      default: return undefined
    }
  }

  // Get the primary model from GUI config (legacy, kept for compatibility)
  function getPrimaryModel(): string | undefined {
    return getSonnetModel()
  }

  /** 用户配置的各模型上下文窗口（模型 id → tokens），用量展示与引擎派发共用。 */
  const contextWindowOverrides = computed(() =>
    resolveContextWindowOverrides(modelCapabilities.value, modelContextWindows.value),
  )

  /** 各模型的最大输出 token（模型 id → tokens）：用户覆盖优先于端点探测缓存。 */
  const modelMaxOutputTokens = computed<Record<string, number>>(() => {
    const out: Record<string, number> = {}
    for (const [model, detected] of Object.entries(modelDetectedCapabilities.value)) {
      if (detected?.maxTokens && detected.maxTokens > 0) out[model] = detected.maxTokens
    }
    for (const [model, capability] of Object.entries(modelCapabilities.value)) {
      if (capability?.maxTokens && capability.maxTokens > 0) out[model] = capability.maxTokens
    }
    return out
  })

  /**
   * 取用户为某模型配置的上下文窗口覆盖，未配置返回 undefined。
   * 入参可以是实际模型名，也可以是引擎别名 haiku/sonnet/opus（按当前槽位反查），
   * 并容忍 --model 用的 [1m] 后缀。
   */
  function getContextWindowOverride(model: string | undefined): number | undefined {
    if (!model) return undefined
    const overrides = contextWindowOverrides.value
    const modelId = model.replace(/\[1m\]/i, '')
    if (overrides[modelId] !== undefined) return overrides[modelId]

    const slotModel =
      modelId === 'haiku' ? getHaikuModel()
        : modelId === 'sonnet' ? getSonnetModel()
          : modelId === 'opus' ? getOpusModel()
            : undefined
    return slotModel ? overrides[slotModel] : undefined
  }

  // Build environment variables for the CLI process
  // NOTE: We intentionally do NOT set OPENAI_DEFAULT_SONNET_MODEL, ANTHROPIC_DEFAULT_SONNET_MODEL,
  // ANTHROPIC_MODEL, etc. Those env vars are used by the CLI's getDefaultSonnetModel() as the
  // "default model", which effectively locks the model and prevents /model from working correctly.
  // Instead, we pass the user's chosen model via --model CLI flag (see Sidebar.vue handleOpenClaudeCLI),
  // which sets mainLoopModelOverride and can be freely overridden by /model at runtime.
  function buildEnvVars(): Record<string, string> {
    const env: Record<string, string> = {}

    switch (authMethod.value) {
      case 'anthropic_compatible': {
        const c = anthropicConfig.value
        if (c.baseUrl) env.ANTHROPIC_BASE_URL = c.baseUrl
        if (c.apiKey) env.ANTHROPIC_AUTH_TOKEN = c.apiKey
        break
      }
      case 'openai_compatible': {
        const c = openaiConfig.value
        env.CLAUDE_CODE_USE_OPENAI = '1'
        if (c.baseUrl) env.OPENAI_BASE_URL = c.baseUrl
        if (c.apiKey) env.OPENAI_API_KEY = c.apiKey
        break
      }
      case 'gemini_api': {
        const c = geminiConfig.value
        env.CLAUDE_CODE_USE_GEMINI = '1'
        if (c.baseUrl) env.GEMINI_BASE_URL = c.baseUrl
        if (c.apiKey) env.GEMINI_API_KEY = c.apiKey
        break
      }
      case 'claudeai': {
        env.CLAUDE_CODE_USE_CLAUDE_AI = '1'
        break
      }
      case 'console': {
        env.CLAUDE_CODE_USE_CONSOLE = '1'
        break
      }
    }

    // Pass user-configured context window to the engine so auto-compact
    // thresholds match the UI. The engine's transcript-context hook
    // honours CLAUDE_CODE_AUTO_COMPACT_WINDOW.
    // For context windows > 200K, the [1m] suffix (added by getModelWith1mSuffix)
    // expands the engine's context window to 1M first; this env var then
    // shrinks it to the exact desired value via Math.min.
    const primaryModel = getSonnetModel()
    const primaryContextWindow = getContextWindowOverride(primaryModel)
    if (primaryContextWindow) {
      env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(primaryContextWindow)
    }

    return env
  }

  /**
   * Returns the model name with [1m] suffix if the user has configured a
   * context window > 200K for that model. The [1m] suffix tells the engine
   * to use 1M context window (getContextWindowForModel returns 1_000_000)
   * and sends the context-1m-2025-08-07 beta header for Anthropic API.
   * Combined with CLAUDE_CODE_AUTO_COMPACT_WINDOW env var, this enables
   * exact context window sizes > 200K (e.g., 256K, 400K, 1M).
   */
  function getModelWith1mSuffix(model: string | undefined): string | undefined {
    if (!model) return model
    const ctxSize = getContextWindowOverride(model)
    if (ctxSize && ctxSize > 200_000 && !/\[1m\]/i.test(model)) {
      return model + '[1m]'
    }
    return model
  }

  /**
   * 保存 GUI 设置。
   *
   * localStorage 是同步写完的（界面渲染靠它），但主进程那一份要等 IPC 回来才算生效 ——
   * 本地代理的启动/重启/停止全在那一边。返回这条 Promise，"保存完成"才不是抢跑的结果。
   * 内部不会 reject：多数调用点是同步上下文，不能给他们留未处理的 rejection。
   */
  function saveSettings(): Promise<{ success: boolean; proxyState?: string; error?: string }> {
    const data: AuthSettings = {
      authMethod: authMethod.value,
      anthropicConfig: { ...anthropicConfig.value },
      openaiConfig: { ...openaiConfig.value },
      geminiConfig: { ...geminiConfig.value },
      oauthAccount: oauthAccount.value,
      projectRoot: projectRoot.value,
      effortLevel: effortLevel.value,
      thinkingEnabled: thinkingEnabled.value,
      language: language.value,
      engineType: engineType.value,
      permissionMode: permissionMode.value,
      appearance: { ...appearance.value },
      engineSource: engineSource.value,
      installedCliPath: installedCliPath.value ?? undefined,
      lastViewedChangelogVersion: lastViewedChangelogVersion.value ?? undefined,
      modelContextWindows: { ...modelContextWindows.value },
      modelCapabilities: { ...modelCapabilities.value },
      modelDetectedCapabilities: { ...modelDetectedCapabilities.value },
      rtkEnabled: rtkEnabled.value,
      aiSessionTitleEnabled: aiSessionTitleEnabled.value,
      aiNextReplyEnabled: aiNextReplyEnabled.value,
      showSkillsManagerEntry: showSkillsManagerEntry.value,
      archiveAfterDays: archiveAfterDays.value,
      cronKeepAwake: cronKeepAwake.value,
      superAgentMaxWorkers: superAgentMaxWorkers.value,
      voiceInputCustomUrl: voiceInputCustomUrl.value.trim() || undefined,
      lastSelectedModel: lastSelectedModel.value || undefined,
      hasCompletedOnboarding: hasCompletedOnboarding.value,
      imageGenConfig: imageGenConfig.value,
      routerConfig: { ...routerConfig.value }
    }

    const serialized = JSON.stringify(data, null, 2)
    // 生图 key 只写：明文只交主进程，本地留脱敏副本 —— 否则重启后又能从 localStorage 读出明文。
    const localCopy = data.imageGenConfig
      ? { ...data, imageGenConfig: { ...data.imageGenConfig, apiKey: '' } }
      : data
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(localCopy, null, 2))

    // Also save legacy format for backward compatibility
    const legacyConfig = config.value
    localStorage.setItem(LEGACY_STORAGE_KEY, JSON.stringify({
      provider: legacyConfig.provider,
      apiKey: legacyConfig.apiKey || '',
      baseUrl: legacyConfig.baseUrl || '',
      model: legacyConfig.model || '',
      projectRoot: projectRoot.value
    }))

    return api.saveGuiSettings(serialized)
      .then(result => {
        if (!result?.success) {
          console.error('[Settings] Failed to sync GUI settings to main:', result?.error)
        } else if (result.proxy?.state === 'failed') {
          console.error('[Settings] Local proxy not aligned after save:', result.proxy.error)
        }
        return {
          success: !!result?.success,
          proxyState: result?.proxy?.state,
          error: result?.error,
        }
      })
      .catch((err: unknown) => {
        console.error('[Settings] Failed to sync GUI settings to main:', err)
        return { success: false, error: String(err) }
      })
  }

  // ── Profile actions ──────────────────────────────────────────

  let profilesLoaded = false
  let profilesLoadPromise: Promise<void> | null = null

  /** 活跃方案与当前生效配置是否一致（只比方案拥有的字段）。 */
  function profileMatchesStore(p: ModelProfile): boolean {
    if (p.authMethod !== authMethod.value) return false
    const sameConfig = (a: ProviderConfig, b: ProviderConfig) =>
      a.baseUrl === b.baseUrl && a.apiKey === b.apiKey &&
      a.haikuModel === b.haikuModel && a.sonnetModel === b.sonnetModel && a.opusModel === b.opusModel
    return sameConfig(p.anthropicConfig, anthropicConfig.value)
      && sameConfig(p.openaiConfig, openaiConfig.value)
      && sameConfig(p.geminiConfig, geminiConfig.value)
      && stableJson(p.modelContextWindows) === stableJson(modelContextWindows.value)
      && stableJson(p.modelCapabilities) === stableJson(modelCapabilities.value)
  }

  /** 键序无关的 JSON 比较 —— 两份配置由不同路径写出来，键序不保证一致。 */
  function stableJson(record: Record<string, unknown> | undefined): string {
    const entries = Object.entries(record ?? {}).sort(([a], [b]) => a.localeCompare(b))
    return JSON.stringify(entries)
  }

  async function loadProfiles(): Promise<void> {
    if (profilesLoaded) return
    if (profilesLoadPromise) return profilesLoadPromise

    profilesLoadPromise = (async () => {
      const result = await api.profilesLoad()
      if (!result.success || !result.data) {
        // 内存里已经有方案（例如本次启动中刚 createProfile 过）就别用迁移结果盖掉它。
        if (profiles.value.length === 0) await migrateFromGuiSettings()
        profilesLoaded = true
        return
      }
      let file: ProfilesFile
      try {
        file = JSON.parse(result.data)
      } catch {
        // 解析失败：备份损坏文件后按首次启动迁移流程重建
        await api.profilesBackupCorrupt(result.data).catch(() => {})
        await migrateFromGuiSettings()
        profilesLoaded = true
        return
      }
      profiles.value = Array.isArray(file.profiles) ? file.profiles : []
      activeProfileId.value = file.activeProfileId ?? null
      // profiles.json 是权威：生效配置必须与活跃方案一致 —— 否则模型页显示 A、引擎却跑 B。
      // activeProfileId 缺失/指向已删方案时回落到第一个，并等主进程落地。
      const active = activeProfileId.value
        ? profiles.value.find(p => p.id === activeProfileId.value) ?? null
        : null
      if (!active) {
        const first = profiles.value[0]
        activeProfileId.value = first ? first.id : null
        if (first) {
          applyProfileFields(first)
          await saveSettings()
        }
      } else if (!profileMatchesStore(active)) {
        applyProfileFields(active)
        await saveSettings()
      }
      // 防御：profiles 为空数组时触发迁移
      if (profiles.value.length === 0) {
        await migrateFromGuiSettings()
      }
      profilesLoaded = true
    })()

    try {
      await profilesLoadPromise
    } finally {
      profilesLoadPromise = null
    }
  }

  async function saveProfiles(): Promise<void> {
    const file: ProfilesFile = {
      version: 1,
      activeProfileId: activeProfileId.value,
      profiles: profiles.value,
    }
    // 主进程写失败时是 return { success: false }，ipcRenderer.invoke 不会 reject ——
    // 不检查返回值就等于把落盘失败说成保存成功。
    const result = await api.profilesSave(JSON.stringify(file, null, 2))
    if (!result?.success) throw new Error(result?.error ?? 'profiles:save failed')
  }

  function applyProfileFields(p: ModelProfile): void {
    authMethod.value = p.authMethod
    anthropicConfig.value = { ...p.anthropicConfig }
    openaiConfig.value = { ...p.openaiConfig }
    geminiConfig.value = { ...p.geminiConfig }
    modelContextWindows.value = { ...p.modelContextWindows }
    modelCapabilities.value = { ...p.modelCapabilities || {} }
  }

  /**
   * 方案改动落盘前的状态。
   * 元素从不原地修改（updateProfile 换新对象、deleteProfile 重建数组），浅拷贝就够，
   * 回滚后连对象引用都和改动前一致。
   */
  type ProfileStateSnapshot = {
    profiles: ModelProfile[]
    activeProfileId: string | null
  }

  function snapshotProfileState(): ProfileStateSnapshot {
    return { profiles: profiles.value.slice(), activeProfileId: activeProfileId.value }
  }

  /**
   * 把当前方案状态送出去：先等主进程落地（写 gui-settings.json + 同步 settings.json + 对齐本地代理），
   * 再落 profiles.json。saveSettings 永不 reject、失败只在返回值里，saveProfiles 自己会抛 ——
   * 两条都不等就等于把"没落地"报成"已落地"。任一步失败都退回快照，并抛带分类的错给界面提示。
   */
  async function commitProfileChange(
    prev: ProfileStateSnapshot,
    opts: { syncsActive: boolean, label: string },
  ): Promise<void> {
    let failure: ProfileApplyFailure | null = null
    let reason = ''

    if (opts.syncsActive) {
      const saved = await saveSettings()
      if (!saved.success) {
        failure = 'settings_save_failed'
        reason = saved.error ?? 'settings:saveGuiSettings failed'
      } else if (saved.proxyState === 'failed') {
        failure = 'proxy_not_aligned'
        reason = 'local proxy did not align with the new profile'
      }
    }

    if (!failure) {
      try {
        await saveProfiles()
      } catch (err) {
        failure = 'profiles_save_failed'
        reason = err instanceof Error ? err.message : String(err)
      }
    }

    if (!failure) return

    await rollbackProfileState(prev, opts.syncsActive)

    throw Object.assign(new Error(`${opts.label} failed: ${reason}`), { profileApplyFailure: failure })
  }

  /** 回滚：界面不能停在一个没生效的改动上 —— 内存与主进程配置一起退回改动前的方案。 */
  async function rollbackProfileState(prev: ProfileStateSnapshot, syncsActive: boolean): Promise<void> {
    profiles.value = prev.profiles
    activeProfileId.value = prev.activeProfileId
    // 没碰活跃方案时主进程那份不用动（profiles.json 这次也没写成，内存退回后即与磁盘一致）
    if (!syncsActive) return
    const active = prev.activeProfileId
      ? prev.profiles.find(p => p.id === prev.activeProfileId) ?? null
      : null
    if (!active) return
    applyProfileFields(active)
    const rolledBack = await saveSettings()
    // 回滚期间的二次落盘失败只记日志：它比原始失败次要，不该盖掉真正的失败原因。
    if (rolledBack.success) await saveProfiles().catch((err) => console.error('[Settings] Failed to persist rollback:', err))
    else console.error('[Settings] Failed to roll back GUI settings:', rolledBack.error)
  }

  async function applyProfile(id: string): Promise<void> {
    const p = profiles.value.find(x => x.id === id)
    if (!p) return
    const prev = snapshotProfileState()

    activeProfileId.value = id
    applyProfileFields(p)

    await commitProfileChange(prev, { syncsActive: true, label: `applyProfile("${id}")` })
  }

  async function createProfile(name: string): Promise<string> {
    const now = new Date().toISOString()
    const p: ModelProfile = {
      id: crypto.randomUUID(),
      name: name.trim() || i18n.global.t('profile.untitled'),
      authMethod: authMethod.value,
      anthropicConfig: { ...anthropicConfig.value },
      openaiConfig: { ...openaiConfig.value },
      geminiConfig: { ...geminiConfig.value },
      modelContextWindows: { ...modelContextWindows.value },
      modelCapabilities: { ...modelCapabilities.value },
      createdAt: now, updatedAt: now,
    }
    profiles.value.push(p)
    expandedProfileId.value = p.id
    await saveProfiles()
    return p.id
  }

  async function updateProfile(id: string, patch: Partial<ModelProfile>): Promise<void> {
    const i = profiles.value.findIndex(x => x.id === id)
    if (i < 0) return
    const prev = snapshotProfileState()
    profiles.value[i] = { ...profiles.value[i], ...patch, updatedAt: new Date().toISOString() }
    // 改的是活跃方案 → 主进程配置与本地代理要跟着新值走；改别的方案只需落 profiles.json
    const syncsActive = id === prev.activeProfileId
    if (syncsActive) applyProfileFields(profiles.value[i])
    await commitProfileChange(prev, { syncsActive, label: `updateProfile("${id}")` })
  }

  async function deleteProfile(id: string): Promise<void> {
    if (profiles.value.length <= 1) return   // 至少保留 1 个
    const prev = snapshotProfileState()
    profiles.value = profiles.value.filter(x => x.id !== id)
    const syncsActive = id === prev.activeProfileId
    if (syncsActive) {
      activeProfileId.value = profiles.value[0].id
      applyProfileFields(profiles.value[0])
    }
    await commitProfileChange(prev, { syncsActive, label: `deleteProfile("${id}")` })
  }

  async function duplicateProfile(id: string): Promise<string> {
    const src = profiles.value.find(x => x.id === id)
    if (!src) return ''
    const now = new Date().toISOString()
    const copy: ModelProfile = {
      id: crypto.randomUUID(),
      name: `${src.name} ${i18n.global.t('profile.duplicateSuffix')}`,
      authMethod: src.authMethod,
      anthropicConfig: { ...src.anthropicConfig },
      openaiConfig: { ...src.openaiConfig },
      geminiConfig: { ...src.geminiConfig },
      modelContextWindows: { ...src.modelContextWindows },
      modelCapabilities: { ...src.modelCapabilities || {} },
      createdAt: now, updatedAt: now,
    }
    profiles.value.push(copy)
    expandedProfileId.value = copy.id
    await saveProfiles()
    return copy.id
  }

  async function migrateFromGuiSettings(): Promise<void> {
    // 从当前 config（已由现有 loadFromGuiSettingsFile 加载）创建默认 Profile
    const now = new Date().toISOString()
    const p: ModelProfile = {
      id: crypto.randomUUID(),
      name: i18n.global.t('profile.defaultName'),
      authMethod: authMethod.value,
      anthropicConfig: { ...anthropicConfig.value },
      openaiConfig: { ...openaiConfig.value },
      geminiConfig: { ...geminiConfig.value },
      modelContextWindows: { ...modelContextWindows.value },
      modelCapabilities: { ...modelCapabilities.value },
      createdAt: now, updatedAt: now,
    }
    profiles.value = [p]
    activeProfileId.value = p.id
    // 迁移落盘失败不阻断启动：内存里的 Profile 已经可用，下一次保存会补上。
    await saveProfiles().catch((err) => console.error('[Settings] Failed to persist migrated profiles:', err))
  }

  /**
   * 设置页「通用」分区只改这两项。模型配置由 Profile 独占写入 ——
   * 设置页拿的是一份挂载时的快照，回写它会用旧值盖掉刚应用的活跃方案，
   * 主进程与 profiles.json 就此分叉（徽章与模型页各说一套）。
   */
  function updateFromSettingsPanel(settings: { projectRoot?: string; engineType?: EngineType }) {
    if (settings.projectRoot !== undefined) projectRoot.value = settings.projectRoot
    if (settings.engineType) engineType.value = settings.engineType
    saveSettings()
  }

  /**
   * onboarding 直接改的是「当前生效配置」，不是某张方案卡。方案是权威 ——
   * 只写 gui-settings 的话，重启后 loadProfiles 会把活跃方案盖回来，引导里填的地址就丢了。
   */
  async function commitActiveModelConfig(): Promise<void> {
    const saved = await saveSettings()
    if (!saved.success) return
    const active = activeProfileId.value
      ? profiles.value.find(p => p.id === activeProfileId.value) ?? null
      : null
    if (!active) return
    profiles.value = profiles.value.map(p => p.id === active.id
      ? {
          ...p,
          authMethod: authMethod.value,
          anthropicConfig: { ...anthropicConfig.value },
          openaiConfig: { ...openaiConfig.value },
          geminiConfig: { ...geminiConfig.value },
          updatedAt: new Date().toISOString(),
        }
      : p)
    await saveProfiles().catch(err => console.error('[Settings] Failed to persist active profile:', err))
  }

  function applySettings(settings: Partial<AuthSettings>) {
    if (settings.authMethod) authMethod.value = settings.authMethod
    if (settings.anthropicConfig) anthropicConfig.value = { ...createDefaultProviderConfig(), ...settings.anthropicConfig }
    if (settings.openaiConfig) openaiConfig.value = { ...createDefaultProviderConfig(), ...settings.openaiConfig }
    if (settings.geminiConfig) geminiConfig.value = { ...createDefaultProviderConfig(), ...settings.geminiConfig }
    if (settings.oauthAccount !== undefined) oauthAccount.value = settings.oauthAccount
    if (settings.projectRoot !== undefined) projectRoot.value = settings.projectRoot
    if (settings.effortLevel) effortLevel.value = settings.effortLevel
    if (settings.thinkingEnabled !== undefined) thinkingEnabled.value = settings.thinkingEnabled
    if (settings.language) language.value = settings.language
    if (settings.engineType) engineType.value = settings.engineType
    if (settings.permissionMode) permissionMode.value = settings.permissionMode
    if (settings.appearance) appearance.value = { ...appearance.value, ...settings.appearance }
    if (settings.engineSource) engineSource.value = settings.engineSource
    if (settings.installedCliPath !== undefined) installedCliPath.value = settings.installedCliPath
    if (settings.lastViewedChangelogVersion !== undefined) lastViewedChangelogVersion.value = settings.lastViewedChangelogVersion
    if (settings.modelContextWindows !== undefined) modelContextWindows.value = { ...settings.modelContextWindows }
    if (settings.modelCapabilities !== undefined) modelCapabilities.value = { ...settings.modelCapabilities }
    if (settings.modelDetectedCapabilities !== undefined) modelDetectedCapabilities.value = { ...settings.modelDetectedCapabilities }
    if (settings.rtkEnabled !== undefined) rtkEnabled.value = settings.rtkEnabled
    if (settings.aiSessionTitleEnabled !== undefined) aiSessionTitleEnabled.value = settings.aiSessionTitleEnabled
    if (settings.aiNextReplyEnabled !== undefined) aiNextReplyEnabled.value = settings.aiNextReplyEnabled
    if (settings.showSkillsManagerEntry !== undefined) showSkillsManagerEntry.value = settings.showSkillsManagerEntry
    if (settings.archiveAfterDays !== undefined) archiveAfterDays.value = settings.archiveAfterDays
    if (settings.cronKeepAwake !== undefined) cronKeepAwake.value = settings.cronKeepAwake
    if (settings.superAgentMaxWorkers !== undefined) {
      superAgentMaxWorkers.value = normalizeSuperAgentMaxWorkers(settings.superAgentMaxWorkers)
    }
    if (settings.voiceInputCustomUrl !== undefined) voiceInputCustomUrl.value = settings.voiceInputCustomUrl
    if (settings.hasCompletedOnboarding !== undefined) hasCompletedOnboarding.value = settings.hasCompletedOnboarding
    if (settings.imageGenConfig !== undefined) imageGenConfig.value = settings.imageGenConfig
    if (settings.routerConfig !== undefined) routerConfig.value = normalizeRouterConfig(settings.routerConfig)
  }

  async function loadFromGuiSettingsFile() {
    const result = await api.loadGuiSettings()
    if (result.success && result.data) {
      applySettings(parseSavedSettings(result.data))
      localStorage.setItem(SETTINGS_STORAGE_KEY, result.data)
    }
  }

  async function loadFromEnv() {
    const envSettings = await loadEnvSettings()

    // Apply .env values with smart merge strategy
    // Priority: gui-settings.json > localStorage > .env > defaults
    // But: if env explicitly sets authMethod and has valid credentials, respect it

    if (envSettings.authMethod) {
      // 环境变量明确指定了authMethod，应该优先使用（用户通过CLI/环境配置）
      const envHasCredentials = checkEnvHasCredentials(envSettings, envSettings.authMethod)
      if (envHasCredentials || !authMethod.value) {
        authMethod.value = envSettings.authMethod
      }
    }
    if (envSettings.anthropicConfig) {
      for (const key of Object.keys(envSettings.anthropicConfig) as (keyof ProviderConfig)[]) {
        const value = envSettings.anthropicConfig[key]
        if (value && !anthropicConfig.value[key]) {
          anthropicConfig.value[key] = value
        }
      }
    }
    if (envSettings.openaiConfig) {
      for (const key of Object.keys(envSettings.openaiConfig) as (keyof ProviderConfig)[]) {
        const value = envSettings.openaiConfig[key]
        if (value && !openaiConfig.value[key]) {
          openaiConfig.value[key] = value
        }
      }
    }
    if (envSettings.geminiConfig) {
      for (const key of Object.keys(envSettings.geminiConfig) as (keyof ProviderConfig)[]) {
        const value = envSettings.geminiConfig[key]
        if (value && !geminiConfig.value[key]) {
          geminiConfig.value[key] = value
        }
      }
    }

    if (envSettings.effortLevel !== undefined && !effortLevel.value) {
      effortLevel.value = normalizeEffortLevel(envSettings.effortLevel)
    }
    if (envSettings.language && !language.value) {
      language.value = envSettings.language
    }
    if (envSettings.engineType && !engineType.value) {
      engineType.value = envSettings.engineType
    }
    if (envSettings.appearance) {
      updateAppearance(envSettings.appearance)
    }
  }

  function updateAppearance(settings: Partial<AppearanceSettings>) {
    appearance.value = { ...appearance.value, ...settings }
    saveSettings()
  }

  function setEngineSource(source: EngineSource) {
    const previous = engineSource.value
    engineSource.value = source
    saveSettings()
    if (previous !== source) {
      api.notifyEngineSourceChanged(source).catch(() => {})
    }
  }

  function setInstalledCliPath(cliPath: string | null) {
    installedCliPath.value = cliPath
    saveSettings()
  }

  /** 定时任务阻止休眠开关。主进程每轮调度采样重读 gui-settings.json，改完最迟一分钟生效。 */
  function setCronKeepAwake(enabled: boolean): Promise<{ success: boolean; proxyState?: string; error?: string }> {
    cronKeepAwake.value = enabled
    return saveSettings()
  }

  function setVoiceInputCustomUrl(url: string): Promise<{ success: boolean; proxyState?: string; error?: string }> {
    voiceInputCustomUrl.value = url.trim()
    return saveSettings()
  }

  /** 留空 key 表示沿用磁盘上那份（渲染层拿不到明文），所以「已配置」标记只能累加、不能因空值回落。 */
  function setImageGenConfig(config: ImageGenConfig | null): Promise<{ success: boolean; proxyState?: string; error?: string }> {
    const apiKey = config?.apiKey.trim() ?? ''
    imageGenConfig.value = config
      ? { ...config, apiKey, hasApiKey: apiKey.length > 0 || imageGenConfig.value?.hasApiKey === true }
      : null
    return saveSettings()
  }

  /** 路由配置独立于 Profile。传空串即清除该字段；决策在发送时才读这份配置，未开始的匹配立即生效。 */
  function setRouterConfig(patch: Partial<RouterConfig>): Promise<{ success: boolean; proxyState?: string; error?: string }> {
    routerConfig.value = normalizeRouterConfig({ ...routerConfig.value, ...patch })
    return saveSettings()
  }

  /** 端点探测成功后并入模型能力缓存（只增不删；用户覆盖始终优先于这里的值）。 */
  function mergeDetectedModelCapabilities(record: Record<string, ModelDetectedCapabilities>): void {
    if (!Object.keys(record).length) return
    modelDetectedCapabilities.value = { ...modelDetectedCapabilities.value, ...record }
    saveSettings()
  }

  /**
   * 一次性迁移: 默认字号 14 → 15。
   * 仅当当前值仍停留在旧默认 14 时提升, 显式选择过其他字号的用户不受影响;
   * 标记只写一次, 用户随后改回 14 也不会被再次顶掉。
   * 在异步配置加载(gui-settings.json / .env)完成后执行, 避免被源数据覆盖。
   */
  function migrateFontSizeDefault() {
    const KEY = 'spacecode.settings.fontSizeDefault15Migrated'
    if (localStorage.getItem(KEY)) return
    localStorage.setItem(KEY, '1')
    if (appearance.value.fontSize === 14) {
      appearance.value = { ...appearance.value, fontSize: 15 }
      saveSettings()
    }
  }

  // language 是渲染语言的唯一写入源。gui-settings.json / .env 是异步读进来的，
  // 若只改 store 不改 i18n，首屏引导会停在启动时那份旧语言上。
  // 不用 immediate：初始语言已由 main.ts 在 mount 前 await applyLocale(getSavedLanguage()) 应用，
  // 这里只需响应后续变更（异步加载配置读到语言、用户手动切换）。
  watch(language, (next) => { void applyLocale(next) })

  // Priority: gui-settings.json > localStorage > .env (fallback) > 活跃方案（权威）
  // 方案最后落定：profiles.json 与 gui-settings.json 分叉时，模型页显示的那套就是引擎用的那套。
  loadFromGuiSettingsFile()
    .finally(() => loadFromEnv())
    .finally(() => migrateFontSizeDefault())
    .finally(() => loadProfiles().catch(err => console.error('[Settings] Failed to load profiles:', err)))
    .finally(() => { settingsReady.value = true })

  return {
    authMethod,
    anthropicConfig,
    openaiConfig,
    geminiConfig,
    oauthAccount,
    projectRoot,
    effortLevel,
    thinkingEnabled,
    language,
    engineType,
    permissionMode,
    appearance,
    provider,
    config,
    isConfigured,
    buildEnvVars,
    getPrimaryModel,
    getHaikuModel,
    getSonnetModel,
    getOpusModel,
    saveSettings,
    updateFromSettingsPanel,
    commitActiveModelConfig,
    updateAppearance,
    loadFromEnv,
    loadFromGuiSettingsFile,
    engineSource,
    installedCliPath,
    setEngineSource,
    setInstalledCliPath,
    lastViewedChangelogVersion,
    modelContextWindows,
    modelCapabilities,
    modelDetectedCapabilities,
    contextWindowOverrides,
    modelMaxOutputTokens,
    mergeDetectedModelCapabilities,
    getContextWindowOverride,
    getModelWith1mSuffix,
    rtkEnabled,
    aiSessionTitleEnabled,
    aiNextReplyEnabled,
    showSkillsManagerEntry,
    archiveAfterDays,
    cronKeepAwake,
    setCronKeepAwake,
    superAgentMaxWorkers,
    voiceInputCustomUrl,
    setVoiceInputCustomUrl,
    imageGenConfig,
    setImageGenConfig,
    routerConfig,
    setRouterConfig,
    lastSelectedModel,
    hasCompletedOnboarding,
    settingsReady,
    // Profile 管理
    profiles,
    activeProfileId,
    expandedProfileId,
    loadProfiles,
    saveProfiles,
    applyProfile,
    createProfile,
    updateProfile,
    deleteProfile,
    duplicateProfile,
    migrateFromGuiSettings,
  }
})
