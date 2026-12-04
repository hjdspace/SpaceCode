<template>
  <div class="settings-page">
    <div class="settings-body">
      <aside class="settings-sidebar">
        <div class="sidebar-header">
          <div class="sidebar-logo">
            <img class="logo-icon" :src="appIcon" alt="SpaceCode" />
            <span class="logo-text">SpaceCode</span>
          </div>
        </div>

        <nav class="sidebar-nav">
          <div class="nav-group">
            <div class="nav-group-title">{{ $t('settings.title') }}</div>
            <button
              v-for="item in settingMenuItems"
              :key="item.id"
              class="nav-item"
              :class="{ active: activeTab === item.id }"
              @click="switchTab(item.id)"
            >
              <component :is="item.icon" :size="18" />
              <span>{{ item.label }}</span>
              <i
                v-if="item.id === 'general' && showCliUpdateDot"
                class="nav-dot"
                :title="cliUpdateTitle"
                aria-hidden="true"
              ></i>
            </button>
          </div>

          <div class="nav-group">
            <div class="nav-group-title">{{ $t('appearanceSettings.title') }}</div>
            <button
              v-for="item in personalMenuItems"
              :key="item.id"
              class="nav-item"
              :class="{ active: activeTab === item.id }"
              @click="switchTab(item.id)"
            >
              <component :is="item.icon" :size="18" />
              <span>{{ item.label }}</span>
            </button>
          </div>
        </nav>

        <div class="sidebar-footer">
          <button class="back-btn" @click="handleBack">
            <ArrowLeft :size="16" />
            <span>{{ $t('settings.backToApp') }}</span>
          </button>
        </div>
      </aside>

      <main class="settings-content">
        <div class="content-scroll" :class="{ 'content-scroll--flush': activeTab === 'memory' }">
          <KeepAlive :include="cachedTabs">
            <GeneralSettings
              v-if="activeTab === 'general'"
              v-model="settingsData"
              @change="onSettingsChange"
            />
            <ProfileCards
              v-else-if="activeTab === 'model'"
            />
            <TeamSettings
              v-else-if="activeTab === 'team'"
            />
            <ToolsSettings
              v-else-if="activeTab === 'tools'"
              @change="onSettingsChange"
            />
            <VoiceInputSettings
              v-else-if="activeTab === 'voice-input'"
            />
            <AppearanceSettings
              v-else-if="activeTab === 'appearance'"
              @change="onSettingsChange"
            />
            <PetSettings
              v-else-if="activeTab === 'pet'"
            />
            <ShortcutsSettings
              v-else-if="activeTab === 'shortcuts'"
              @change="onSettingsChange"
            />
            <TokenUsageSettings
              v-else-if="activeTab === 'token-usage'"
            />
            <HookSettings
              v-else-if="activeTab === 'hooks'"
            />
            <ComputerUseSettings
              v-else-if="activeTab === 'computer-use'"
            />
            <BrowserUseSettings
              v-else-if="activeTab === 'browser-use'"
            />
            <ImageGenSettings
              v-else-if="activeTab === 'image-gen'"
            />
            <AssistantRoutingSettings
              v-else-if="activeTab === 'assistant-routing'"
            />
            <H5AccessSettings
              v-else-if="activeTab === 'h5-access'"
            />
            <RtkSettings
              v-else-if="activeTab === 'rtk'"
            />
            <ImSettings
              v-else-if="activeTab === 'im'"
            />
            <MemorySettings
              v-else-if="activeTab === 'memory'"
            />
            <ArchiveSettings
              v-else-if="activeTab === 'archive'"
            />
            <AboutSettings
              v-else-if="activeTab === 'about'"
            />
          </KeepAlive>
        </div>
      </main>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted, defineAsyncComponent, type AsyncComponentLoader } from 'vue'
import {
  ArrowLeft,
  Settings, Palette, Wrench, Keyboard, Bot, BarChart3, Zap, Monitor, Globe, Info, Smartphone, MessageCircle, Cat, BookOpenText, Mic, Archive, Image as ImageIcon, Route, Users
} from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import { useAppStore } from '@/stores/app'
import { useSettingsStore, type AuthSettings, type AuthMethod, type OAuthAccountInfo, type EngineType } from '@/stores/settings'
import { useMemoryStore } from '@/stores/memory'
import { api, type CliUpdateState } from '@/services/electronAPI'
import appIcon from '@/assets/app-icon.svg'
import AsyncLoadingState from '../common/AsyncLoadingState.vue'

const asyncSetting = (loader: AsyncComponentLoader) => defineAsyncComponent({
  loader,
  loadingComponent: AsyncLoadingState,
  delay: 0,
})

const GeneralSettings = asyncSetting(() => import('./GeneralSettings.vue'))
const ProfileCards = asyncSetting(() => import('./ProfileCards.vue'))

const AppearanceSettings = asyncSetting(() => import('./AppearanceSettings.vue'))
const ToolsSettings = asyncSetting(() => import('./ToolsSettings.vue'))
const VoiceInputSettings = asyncSetting(() => import('./VoiceInputSettings.vue'))
const ShortcutsSettings = asyncSetting(() => import('./ShortcutsSettings.vue'))
const TokenUsageSettings = asyncSetting(() => import('./TokenUsageSettings.vue'))
const HookSettings = asyncSetting(() => import('./HookSettings.vue'))
const ComputerUseSettings = asyncSetting(() => import('./ComputerUseSettings.vue'))
const BrowserUseSettings = asyncSetting(() => import('./BrowserUseSettings.vue'))
const H5AccessSettings = asyncSetting(() => import('./H5AccessSettings.vue'))
const RtkSettings = asyncSetting(() => import('./RtkSettings.vue'))
const ImSettings = asyncSetting(() => import('./ImSettings.vue'))
const PetSettings = asyncSetting(() => import('./pet/PetSettings.vue'))
const AboutSettings = asyncSetting(() => import('./AboutSettings.vue'))
const MemorySettings = asyncSetting(() => import('./MemorySettings.vue'))
const ArchiveSettings = asyncSetting(() => import('./ArchiveSettings.vue'))
const ImageGenSettings = asyncSetting(() => import('./ImageGenSettings.vue'))
const AssistantRoutingSettings = asyncSetting(() => import('./AssistantRoutingSettings.vue'))
const TeamSettings = asyncSetting(() => import('../team/TeamSettings.vue'))

const appStore = useAppStore()
const settingsStore = useSettingsStore()
const { t } = useI18n()

const settingMenuItems = computed(() => [
  { id: 'general', label: t('settings.general'), icon: Settings },
  { id: 'model', label: t('settings.modelSettings'), icon: Bot },
  { id: 'team', label: t('team.navTitle'), icon: Users },
  { id: 'tools', label: t('settings.tools'), icon: Wrench },
  { id: 'voice-input', label: t('settings.voiceInput'), icon: Mic },
  { id: 'image-gen', label: t('settings.imageGen'), icon: ImageIcon },
  { id: 'assistant-routing', label: t('settings.assistantRouting.nav'), icon: Route },
  { id: 'computer-use', label: t('settings.computerUse'), icon: Monitor },
  { id: 'browser-use', label: t('settings.browserUse'), icon: Globe },
  { id: 'h5-access', label: t('settings.h5Access'), icon: Smartphone },
  { id: 'rtk', label: t('settings.rtk'), icon: Zap },
  { id: 'im', label: t('im.title'), icon: MessageCircle },
  { id: 'memory', label: t('settings.memory'), icon: BookOpenText },
  { id: 'archive', label: t('settings.archive'), icon: Archive },
])

const personalMenuItems = computed(() => [
  { id: 'appearance', label: t('settings.appearance'), icon: Palette },
  { id: 'pet', label: t('settings.pet'), icon: Cat },
  { id: 'shortcuts', label: t('settings.shortcuts'), icon: Keyboard },
  { id: 'hooks', label: t('settings.hooks'), icon: Zap },
  { id: 'token-usage', label: 'Token 用量', icon: BarChart3 },
  { id: 'about', label: t('aboutSettings.title'), icon: Info },
])

const activeTab = ref('general')

const settingsData = ref<AuthSettings>({
  authMethod: 'openai_compatible' as AuthMethod,
  anthropicConfig: { baseUrl: '', apiKey: '', haikuModel: '', sonnetModel: '', opusModel: '' },
  openaiConfig: { baseUrl: '', apiKey: '', haikuModel: '', sonnetModel: '', opusModel: '' },
  geminiConfig: { baseUrl: '', apiKey: '', haikuModel: '', sonnetModel: '', opusModel: '' },
  projectRoot: '',
  oauthAccount: null as OAuthAccountInfo | null,
  engineType: 'claude-code' as EngineType
})

const visitedTabs = ref<Set<string>>(new Set(['general']))
const cachedTabs = computed(() => Array.from(visitedTabs.value))

const cliUpdateState = ref<CliUpdateState | null>(null)
let offCliUpdateState: (() => void) | null = null

const showCliUpdateDot = computed(() =>
  settingsStore.engineSource === 'installed' && cliUpdateState.value?.result.hasUpdate === true,
)

const cliUpdateTitle = computed(() => {
  const latest = cliUpdateState.value?.result.latestVersion
  return latest ? t('engineSource.updateAvailable', { version: latest }) : t('engineSource.checkUpdate')
})

function switchTab(tabId: string) {
  activeTab.value = tabId
  visitedTabs.value.add(tabId)
}

// 接受来自外部的标签页导航事件（如斜杠命令 /browser-use）。
// detail.memoryPath 表示「打开记忆页并定位到该记忆文件」，路径为绝对路径。
const navigateHandler = (event: CustomEvent) => {
  const detail = event.detail || {}
  const tab = detail.tab as string | undefined
  const isKnownTab =
    settingMenuItems.value.some(m => m.id === tab) || personalMenuItems.value.some(m => m.id === tab)
  if (!tab || !isKnownTab) return
  if (typeof detail.memoryPath === 'string' && detail.memoryPath) {
    useMemoryStore().setPendingOpenPath(detail.memoryPath)
  }
  switchTab(tab)
}

onMounted(() => {
  window.addEventListener('settings-navigate', navigateHandler as EventListener)

  // 主进程启动后会在后台查一次；订阅事件拿到后续结论，先拉一次缓存兜住
  // 「检查已经完成、订阅才建立」的窗口。
  offCliUpdateState = api.onCliUpdateState((state) => {
    cliUpdateState.value = state
  })
  api.getCliUpdateState().then((state) => {
    cliUpdateState.value = state
  }).catch(() => {})
})

onUnmounted(() => {
  window.removeEventListener('settings-navigate', navigateHandler as EventListener)
  offCliUpdateState?.()
  offCliUpdateState = null
})

let isLoadingSettings = false

watch(settingsData, () => {
  if (!isLoadingSettings) {
    saveSettings()
  }
}, { deep: true })

function onSettingsChange() {
  saveSettings()
}

loadSettings()
settingsStore.loadProfiles()

function loadSettings() {
  isLoadingSettings = true

  // 将当前激活 provider 的模型同步到所有 provider config，保持 UI「共享模型」行为
  const haikuModel = settingsStore.getHaikuModel() || ''
  const sonnetModel = settingsStore.getSonnetModel() || ''
  const opusModel = settingsStore.getOpusModel() || ''

  settingsData.value = {
    authMethod: settingsStore.authMethod,
    anthropicConfig: { ...settingsStore.anthropicConfig, haikuModel, sonnetModel, opusModel },
    openaiConfig: { ...settingsStore.openaiConfig, haikuModel, sonnetModel, opusModel },
    geminiConfig: { ...settingsStore.geminiConfig, haikuModel, sonnetModel, opusModel },
    projectRoot: settingsStore.projectRoot || '',
    oauthAccount: settingsStore.oauthAccount,
    engineType: settingsStore.engineType
  }

  requestAnimationFrame(() => {
    isLoadingSettings = false
  })
}

function saveSettings() {
  settingsStore.updateFromSettingsPanel(settingsData.value)
}

function handleBack() {
  appStore.showSettings = false
}
</script>

<style lang="scss" scoped>
.settings-page {
  height: 100%;
  display: flex;
  flex-direction: column;
  background: var(--bg-secondary);
  overflow: hidden;
}

.settings-body {
  flex: 1;
  display: flex;
  overflow: hidden;
}

.settings-sidebar {
  width: 260px;
  background: var(--bg-elevated);
  border-right: 1px solid var(--border-subtle);
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
}

.sidebar-header {
  padding: 24px 24px 20px;
  border-bottom: 1px solid var(--border-subtle);
}

.sidebar-logo {
  display: flex;
  align-items: center;
  gap: 10px;
  font-size: 18px;
  font-weight: 700;
  color: var(--text-primary);
}

.logo-icon {
  width: 32px;
  height: 32px;
  border-radius: var(--radius-md);
  flex-shrink: 0;
  object-fit: contain;
}

.logo-text {
  font-family: var(--font-display);
}

.sidebar-nav {
  flex: 1;
  padding: 16px 12px;
  overflow-y: auto;
  // 只滚不画：经典滚动条会在导航右缘占出一条 4px 灰带，与上方 SpaceCode
  // 头部和下方「返回应用」的右边缘错开（用户视角就是「边框没对齐」）。
  @include scrollbar-hidden;
}

.nav-group {
  margin-bottom: 8px;
}

.nav-group-title {
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
  padding: 12px 12px 8px;
}

.nav-item {
  @include reset-button;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 12px;
  margin-bottom: 2px;
  border-radius: var(--radius-sm);
  color: var(--text-secondary);
  font-weight: 500;
  font-size: 13.5px;
  text-align: left;
  width: 100%;
  transition: all var(--transition-fast);

  &:hover {
    background: var(--bg-secondary);
    color: var(--text-primary);
  }

  &.active {
    background: var(--accent-primary-glow);
    color: var(--accent-primary);
  }

  svg {
    width: 18px;
    height: 18px;
    flex-shrink: 0;
    // lucide 图形在其 18px 视框内有 ~2px 内缩，负外边距让图形左缘与
    // 无图标的分组标题（设置/外观）及上方 logo 图标落在同一竖向基准线上
    margin-left: -2px;
  }
}

.nav-dot {
  width: 7px;
  height: 7px;
  margin-left: auto;
  border-radius: 50%;
  background: var(--accent-primary);
  box-shadow: 0 0 0 3px rgba(var(--accent-primary-rgb), 0.15);
  flex-shrink: 0;
}

.sidebar-footer {
  padding: 12px;
  border-top: 1px solid var(--border-subtle);
}

.back-btn {
  @include reset-button;
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  font-size: 13px;
  font-weight: 500;
  width: 100%;
  text-align: left;
  transition: all var(--transition-fast);

  &:hover {
    background: var(--bg-secondary);
    color: var(--text-primary);
  }
}

.settings-content {
  flex: 1;
  overflow: hidden;
  background: var(--bg-secondary);
}

.content-scroll {
  height: 100%;
  overflow-y: auto;
  padding: 40px 48px;
  @include scrollbar;

  // 自管理滚动的整页视图（如记忆页）：不要外层内边距与滚动条
  &--flush {
    overflow: hidden;
    padding: 0;
  }
}

@media (max-width: 1024px) {
  .settings-sidebar {
    width: 220px;
  }

  .content-scroll {
    padding: 32px 36px;
  }
}

@media (max-width: 640px) {
  .settings-body {
    flex-direction: column;
  }

  .settings-sidebar {
    width: 100%;
    border-right: none;
    border-bottom: 1px solid var(--border-subtle);
  }

  .sidebar-header {
    display: none;
  }

  .sidebar-nav {
    flex-direction: row;
    padding: 8px;
    overflow-x: auto;
    @include scrollbar-hidden;

    .nav-group {
      display: flex;
      gap: 4px;
      margin-bottom: 0;
    }

    .nav-group-title {
      display: none;
    }
  }

  .nav-item {
    white-space: nowrap;

    span {
      display: none;
    }
  }

  .nav-dot {
    display: none;
  }

  .sidebar-footer {
    display: none;
  }

  .content-scroll {
    padding: 24px 20px;
  }
}
</style>
