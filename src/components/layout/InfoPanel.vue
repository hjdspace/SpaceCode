<template>
  <aside class="info-panel" :class="[mode, { fullscreen: appStore.infoPanelFullscreen, 'terminal-active': mode === 'terminal' && !showLauncher }]">
    <InfoPanelTabBar />

    <div class="panel-content">
      <SubagentPanel v-if="mode === 'subagent'" />
      <PanelLauncher v-else-if="showLauncher" />

      <!-- Terminal: always mounted to preserve terminal state across panel switches -->
      <div v-show="!showLauncher && mode === 'terminal'" class="info-terminal-wrapper">
        <TerminalPanel class="info-terminal-panel" />
      </div>

      <!-- Non-terminal modes -->
      <template v-if="!showLauncher && mode !== 'terminal'">
      <DiffViewer v-if="mode === 'diff'" />
      <CodeViewer v-else-if="mode === 'file'" />
      <MarkdownViewer
        v-else-if="mode === 'markdown'"
        :content="appStore.currentFile?.content || ''"
        :file-name="appStore.currentFile?.name"
        :file-path="appStore.currentFile?.path"
      />
      <ToolDiffViewer v-else-if="mode === 'tool-diff'" />

      <AgentSettingsPanel
        v-else-if="mode === 'team-agent-settings' && agentSettingsId"
        :teammate-id="agentSettingsId"
      />
      <ChannelSettingsPanel
        v-else-if="mode === 'team-channel-settings' && channelSettingsId"
        :channel-id="channelSettingsId"
      />

      <ArtifactsPanel v-else-if="mode === 'artifacts'" />

      <ImageViewer
        v-else-if="mode === 'image'"
        :file-path="appStore.imagePreviewFile"
      />

      <SideTaskPanel v-else-if="mode === 'side-task'" />

      <BrowserPanel v-else-if="mode === 'browser'" />

      <WorkerLivePanel v-else-if="mode === 'worker'" />

      <DesignFileWorkspace v-else-if="mode === 'design-preview'" />

      <PreviewPanel
        v-else-if="mode === 'office-preview'"
        :file-path="appStore.officePreviewFile"
      />

      <template v-else-if="mode === 'webview'">
        <div class="webview-nav">
          <button
            class="nav-btn"
            @click="handleGoBack"
            :disabled="!canGoBack"
            :title="t('infoPanel.back')"
          >
            <ArrowLeft :size="14" />
          </button>
          <button
            class="nav-btn"
            @click="handleGoForward"
            :disabled="!canGoForward"
            :title="t('infoPanel.forward')"
          >
            <ArrowRight :size="14" />
          </button>
          <button
            class="nav-btn"
            @click="handleRefresh"
            :title="t('infoPanel.refresh')"
          >
            <RotateCw :size="14" />
          </button>

          <div class="url-bar">
            <input
              v-model="urlInput"
              @keyup.enter="handleNavigate"
              :placeholder="t('infoPanel.urlPlaceholder')"
              class="url-input"
              type="text"
            />
          </div>

          <button
            class="nav-btn external-btn"
            @click="handleOpenInBrowser"
            :title="t('infoPanel.openInBrowser')"
          >
            <ExternalLink :size="14" />
          </button>
        </div>

        <div class="webview-tools">
          <button
            class="tool-btn"
            :class="{ active: selectMode }"
            @click="toggleSelectMode"
            :title="selectMode ? t('workbench.exitSelect') : t('workbench.selectElement')"
          >
            <MousePointerSquareDashed :size="14" />
            <span>{{ selectMode ? t('workbench.exitSelect') : t('workbench.selectElement') }}</span>
          </button>
          <button class="tool-btn" @click="captureViewport" :title="t('workbench.screenshot')">
            <Camera :size="14" />
            <span>{{ t('workbench.screenshot') }}</span>
          </button>
        </div>

        <div class="webview-body">
          <!-- HTML PPT 操作提示条：仅当预览本地 outputs 下的 .html 产物时显示 -->
          <div v-if="isHtmlPptPreview" class="html-ppt-hint">
            <span class="hint-label">{{ t('infoPanel.htmlPptHint') }}</span>
            <span class="hint-keys">
              <kbd>←</kbd><kbd>→</kbd> {{ t('infoPanel.kbdNav') }}
              <kbd>T</kbd> {{ t('infoPanel.kbdTheme') }}
              <kbd>S</kbd> {{ t('infoPanel.kbdPresenter') }}
              <kbd>F</kbd> {{ t('infoPanel.kbdFullscreen') }}
            </span>
          </div>

          <webview
            v-if="appStore.webviewUrl"
            :src="appStore.webviewUrl"
            ref="webviewRef"
            class="webview-container"
            allowpopups
            partition="persist:webview-session"
            @did-attach="onWebviewAttached"
            @dom-ready="onDomReady"
            @did-navigate="onDidNavigate"
            @did-navigate-in-page="onDidNavigateInPage"
            @page-title-updated="onTitleUpdate"
            @did-start-loading="onStartLoading"
            @did-stop-loading="onStopLoading"
            @did-fail-load="onDidFailLoad"
            @console-message="onConsoleMessage"
          />

          <div v-if="appStore.isLoading" class="loading-overlay">
            <Loader2 :size="24" class="spin-icon" />
            <span>{{ t('infoPanel.loading') }}</span>
          </div>

          <div v-if="!appStore.webviewUrl" class="empty-webview">
            <p>{{ t('infoPanel.clickLinkHint') }}</p>
          </div>

          <!-- 选中元素后的评论浮条 -->
          <div v-if="selection" class="comment-bar" :style="commentBarStyle">
            <div class="comment-meta">
              <span class="meta-tag">&lt;{{ selection.tagName }}{{ selection.idClass }}&gt;</span>
              <span class="meta-dim">{{ selection.rect.width }}×{{ selection.rect.height }}</span>
              <div class="meta-nav">
                <button class="nav-mini" @click="moveSelection('up')" :title="t('infoPanel.selectParent')">
                  <ChevronUp :size="14" />
                </button>
                <button class="nav-mini" @click="moveSelection('down')" :title="t('infoPanel.selectChild')">
                  <ChevronDown :size="14" />
                </button>
              </div>
            </div>
            <div class="comment-row">
              <input
                v-model="commentText"
                class="comment-input"
                :placeholder="t('workbench.addComment')"
                @keyup.enter="sendSelection"
              />
              <button class="comment-send" @click="sendSelection" :title="t('workbench.sendToChat')">
                <ArrowUp :size="16" />
              </button>
            </div>
          </div>
        </div>
      </template>
      </template>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { WebviewTag } from 'electron'
import { useAppStore, type TeamAgentSettingsTabData, type TeamChannelSettingsTabData } from '@/stores/app'
import { api } from '@/services/electronAPI'
import { useI18n } from 'vue-i18n'
import { Loader2, ArrowLeft, ArrowRight, RotateCw, ExternalLink, Camera, MousePointerSquareDashed, ArrowUp, ChevronUp, ChevronDown } from 'lucide-vue-next'
import InfoPanelTabBar from './InfoPanelTabBar.vue'
import PanelLauncher from './PanelLauncher.vue'
import ArtifactsPanel from '../work/ArtifactsPanel.vue'
import PreviewPanel from '../work/PreviewPanel.vue'
import DesignFileWorkspace from '../design/DesignFileWorkspace.vue'
import TerminalPanel from '../terminal/TerminalPanel.vue'
import DiffViewer from '../common/DiffViewer.vue'
import CodeViewer from '../common/CodeViewer.vue'
import MarkdownViewer from '../common/MarkdownViewer.vue'
import ImageViewer from '../common/ImageViewer.vue'
import ToolDiffViewer from '../common/ToolDiffViewer.vue'
import SubagentPanel from './SubagentPanel.vue'
import SideTaskPanel from './SideTaskPanel.vue'
import BrowserPanel from './BrowserPanel.vue'
import AgentSettingsPanel from '../team/AgentSettingsPanel.vue'
import ChannelSettingsPanel from '../team/ChannelSettingsPanel.vue'
import WorkerLivePanel from '../superAgent/WorkerLivePanel.vue'
import {
  INSPECTOR_SCRIPT,
  INSPECTOR_SELECT_PREFIX,
  INSPECTOR_CLEAR_PREFIX,
  buildSelectionMessage,
  type InspectorSelection,
} from '@/utils/webviewInspector'

const appStore = useAppStore()
const { t } = useI18n()

const mode = computed(() => appStore.infoPanelMode)
const showLauncher = computed(() => appStore.panelHome || appStore.infoPanelTabs.length === 0)

const agentSettingsId = computed(() => {
  const tab = appStore.activeInfoTab
  if (tab?.type !== 'team-agent-settings') return ''
  return (tab.data as TeamAgentSettingsTabData | null)?.teammateId ?? ''
})

const channelSettingsId = computed(() => {
  const tab = appStore.activeInfoTab
  if (tab?.type !== 'team-channel-settings') return ''
  return (tab.data as TeamChannelSettingsTabData | null)?.channelId ?? ''
})

/** Electron <webview> DOM 事件参数的最小局部声明（模板中为原生自定义元素，无组件类型可依赖） */
interface WebviewNavigateEvent {
  url: string
  isMainFrame?: boolean
}
interface WebviewTitleEvent {
  title: string
  explicitSet?: boolean
}
interface WebviewFailLoadEvent {
  errorCode: number
  errorDescription: string
  validatedURL?: string
  isMainFrame?: boolean
}
interface WebviewConsoleEvent {
  level?: number
  message: string
  line?: number
  sourceId?: string
}

const webviewRef = ref<WebviewTag | null>(null)
const urlInput = ref('')

/** 已注册 setWindowOpenHandler 的 WebContents ID，避免对同一 WebContents 重复注册 */
const registeredWindowOpenHandlerId = ref<number | null>(null)

// 元素框选状态
const selectMode = ref(false)
const selection = ref<InspectorSelection | null>(null)
const commentText = ref('')

const commentBarStyle = computed(() => {
  if (!selection.value) return {}
  const r = selection.value.rect
  const wvH = webviewRef.value?.clientHeight || 400
  const barH = 80
  const gap = 8
  const top = r.y + r.height + barH + gap < wvH
    ? r.y + r.height + gap
    : Math.max(gap, r.y - barH - gap)
  return { top: `${top}px`, bottom: 'auto' }
})

watch(() => appStore.webviewUrl, (newUrl) => {
  urlInput.value = newUrl
})

const canGoBack = computed(() => appStore.currentHistoryIndex > 0)
const canGoForward = computed(() =>
  appStore.currentHistoryIndex < appStore.webviewHistory.length - 1
)

// 判断当前 webview 是否在预览本地 HTML PPT 产物（file:// 或本地预览服务器 + .html 后缀）
// 仅这类页面才显示键盘操作提示条
const isHtmlPptPreview = computed(() => {
  const url = appStore.webviewUrl || ''
  const isLocalPreview = url.startsWith('file://') || url.startsWith('http://127.0.0.1:')
  return isLocalPreview && /\.html?$/i.test(url)
})

function handleGoBack() {
  if (canGoBack.value) {
    appStore.goBackWebview()
    if (webviewRef.value) {
      webviewRef.value.loadURL(appStore.webviewUrl)
    }
  }
}

function handleGoForward() {
  if (canGoForward.value) {
    appStore.goForwardWebview()
    if (webviewRef.value) {
      webviewRef.value.loadURL(appStore.webviewUrl)
    }
  }
}

function handleRefresh() {
  if (webviewRef.value) {
    webviewRef.value.reload()
  }
}

function handleNavigate() {
  const url = urlInput.value.trim()
  if (!url) return

  try {
    let finalUrl = url
    if (!/^https?:\/\//.test(url)) {
      finalUrl = 'https://' + url
    }

    new URL(finalUrl)

    appStore.navigateWebview(finalUrl)
    if (webviewRef.value) {
      webviewRef.value.loadURL(finalUrl)
    }
  } catch (error) {
    console.error('Invalid URL:', error)
  }
}

function handleOpenInBrowser() {
  if (appStore.webviewUrl) {
    api.openExternal(appStore.webviewUrl)
  }
}

function onDidNavigate(event: WebviewNavigateEvent) {
  console.log('[InfoPanel] Webview navigated to:', event.url)
  appStore.setWebviewLoading(false)
  if (event.url) {
    urlInput.value = event.url
    // 同步 store 的 URL 和历史记录（适用于 webview 内部导航，如注入脚本修改 location.href）
    if (event.url !== appStore.webviewUrl) {
      appStore.navigateWebview(event.url)
    }
  }
}

function onDidNavigateInPage(event: WebviewNavigateEvent) {
  console.log('[InfoPanel] Webview in-page navigation:', event.url)
  appStore.setWebviewLoading(false)
}

function onTitleUpdate(_event: WebviewTitleEvent, title: string) {
  if (title) {
    appStore.setWebviewTitle(title)
  }
}

function onStartLoading(_event: unknown) {
  console.log('[InfoPanel] Webview started loading')
  appStore.setWebviewLoading(true)
}

function onStopLoading(_event: unknown) {
  console.log('[InfoPanel] Webview stopped loading')
  appStore.setWebviewLoading(false)
}

function onDidFailLoad(event: WebviewFailLoadEvent) {
  console.error('[InfoPanel] Webview failed to load:', event.errorCode, event.errorDescription)
  appStore.setWebviewLoading(false)
}

// ===== 截图 + 元素框选 =====

async function nativeImageToAttachment(rect?: { x: number; y: number; width: number; height: number }) {
  const wv = webviewRef.value
  if (!wv?.capturePage) return null
  const image = rect ? await wv.capturePage(rect) : await wv.capturePage()
  if (!image || image.isEmpty?.()) return null
  const dataUrl = image.toDataURL()
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  return {
    id: crypto.randomUUID(),
    name: `screenshot-${stamp}.png`,
    type: 'image' as const,
    mimeType: 'image/png',
    previewUrl: dataUrl,
    data: dataUrl,
  }
}

async function captureViewport() {
  const image = await nativeImageToAttachment()
  if (image) appStore.pushToInput({ image })
}

function toggleSelectMode() {
  const wv = webviewRef.value
  if (!wv?.executeJavaScript) return
  selectMode.value = !selectMode.value
  if (selectMode.value) {
    wv.executeJavaScript(INSPECTOR_SCRIPT).catch((e: unknown) => console.error('[InfoPanel] inject inspector failed', e))
  } else {
    wv.executeJavaScript('window.__SPACECODE_INSPECTOR__ && window.__SPACECODE_INSPECTOR__.disable()').catch(() => {})
    selection.value = null
  }
}

function moveSelection(dir: 'up' | 'down') {
  webviewRef.value?.executeJavaScript(
    `window.__SPACECODE_INSPECTOR__ && window.__SPACECODE_INSPECTOR__.moveSelection(${JSON.stringify(dir)})`
  ).catch(() => {})
}

function onConsoleMessage(event: WebviewConsoleEvent) {
  const msg: string = event?.message || ''
  if (msg.startsWith(INSPECTOR_SELECT_PREFIX)) {
    try {
      selection.value = JSON.parse(msg.slice(INSPECTOR_SELECT_PREFIX.length))
    } catch { /* ignore malformed */ }
  } else if (msg.startsWith(INSPECTOR_CLEAR_PREFIX)) {
    selection.value = null
  }
}

async function sendSelection() {
  const sel = selection.value
  if (!sel) return
  // 按选中元素的 boundingRect 裁剪区域截图
  const r = sel.rect
  const rect = r.width > 0 && r.height > 0
    ? { x: Math.max(0, r.x), y: Math.max(0, r.y), width: Math.round(r.width), height: Math.round(r.height) }
    : undefined
  const image = await nativeImageToAttachment(rect)
  appStore.pushToInput({
    text: buildSelectionMessage(sel, commentText.value),
    image: image || undefined,
  })
  // 收尾: 关闭框选, 清空
  commentText.value = ''
  selection.value = null
  selectMode.value = false
  webviewRef.value?.executeJavaScript('window.__SPACECODE_INSPECTOR__ && window.__SPACECODE_INSPECTOR__.disable()').catch(() => {})
}

/** webview 附加后，拦截 target="_blank" / window.open 的新窗口请求 */
function onWebviewAttached() {
  const wv = webviewRef.value
  if (!wv) return
  try {
    // type-assertion: Electron 43 的 WebviewTag 类型已移除废弃的 getWebContents；运行时不存在时由下方判空降级
    const contents = (wv as unknown as { getWebContents?: () => Electron.WebContents }).getWebContents?.()
    if (!contents?.setWindowOpenHandler) return
    // 避免对同一个 WebContents 重复注册（did-attach 重复触发时）
    const contentsId = contents.id
    if (registeredWindowOpenHandlerId.value === contentsId) return
    registeredWindowOpenHandlerId.value = contentsId
    contents.setWindowOpenHandler(({ url }: { url: string }) => {
      // 在同一 webview 中导航，而非弹出空白窗口
      if (url) {
        appStore.navigateWebview(url)
        wv.loadURL(url)
      }
      return { action: 'deny' as const }
    })
  } catch (e) {
    console.warn('[InfoPanel] setWindowOpenHandler setup failed:', e)
  }
}

/** webview DOM 就绪后，注入脚本拦截 target="_blank" 链接点击（fallback） */
function onDomReady() {
  const wv = webviewRef.value
  if (!wv) return
  wv.executeJavaScript(`
    (function() {
      if (window.__spacecode_blank_intercepted) return;
      window.__spacecode_blank_intercepted = true;
      document.addEventListener('click', function(e) {
        var a = e.target.closest('a[target="_blank"]');
        if (a && a.href) {
          e.preventDefault();
          e.stopPropagation();
          window.location.href = a.href;
        }
      }, true);
    })();
  `).catch(() => {})
}

// 切换页面 / 关闭 webview 时重置框选状态
watch(() => appStore.webviewUrl, () => {
  selectMode.value = false
  selection.value = null
  commentText.value = ''
})

</script>

<style lang="scss" scoped>
.info-panel {
  width: 560px;
  min-width: 300px;
  max-width: 90vw;
  height: 100%;
  // 常驻整高面板不做实时 backdrop blur：在流式/动画内容之上每帧重算模糊会持续占用 GPU/DWM
  background: var(--shell-panel);
  border-left: 1px solid var(--surface-border);
  display: flex;
  flex-direction: column;
  position: relative;
  animation: slideInRight var(--transition-normal) ease-out;

  /*
   * 全屏：铺满主内容区，沿用中央聊天卡的白色表面。
   * 否则会退回玻璃层（--surface-glass 透出画布色）+ 灰色 tab 条。
   */
  &.fullscreen {
    width: auto;
    min-width: 0;
    max-width: none;
    flex: 1;
    background: var(--shell-panel);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;

    // tab 条与面板同底色，不再是一条独立的灰色带
    :deep(.info-panel-tab-bar) {
      background: transparent;
    }

    // 活跃 tab 与内容区同一表面
    :deep(.info-tab.active) {
      background: var(--shell-panel);
    }
  }

  /*
   * 停靠在主聊天区右侧：与中央聊天卡片共用同一张面板 —— 同底色、同外框，
   * 左侧交给拖拽分隔条的 1px 竖线，不再用玻璃层透出画布色。
   */
  &.info-panel-docked {
    height: auto;
    margin: 8px 8px 8px 0;
    overflow: hidden;
    background: var(--shell-panel);
    backdrop-filter: none;
    -webkit-backdrop-filter: none;
    border: 1px solid var(--shell-panel-border);
    border-left: none;
    border-radius: 0 var(--radius-xl) var(--radius-xl) 0;
    box-shadow: var(--shell-panel-shadow);

    // tab 条与面板同底色，不再是一条独立的灰色带
    :deep(.info-panel-tab-bar) {
      background: transparent;
    }

    // 活跃 tab 与内容区同一表面（衬在下方的白色面板上）
    :deep(.info-tab.active) {
      background: var(--shell-panel);
    }
  }

  /*
   * 终端：正文与页签同为一张白纸，页签条退回浅灰做区分。
   * 终端模式没有「面板卡片」的语义，灰条在这里是必要的分隔。
   */
  &.terminal-active {
    :deep(.info-panel-tab-bar) {
      background: var(--terminal-tabbar-bg);
    }

    :deep(.info-tab.active) {
      background: var(--terminal-bg);
    }
  }
}

.panel-content {
  flex: 1;
  overflow-y: auto;
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
  @include scrollbar-overlay;
}

.info-terminal-wrapper {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.info-terminal-panel {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

// 侧边任务内嵌 ChatPanel，滚动由其内部消息流接管，外层再滚会出现双滚动条
.info-panel.side-task .panel-content {
  overflow: hidden;
}

// Worker 镜像面板：时间线自己滚动，外层不滚 —— 底部悬浮的接管按钮才能固定在可见区域
.info-panel.worker .panel-content {
  overflow: hidden;
}

// 助手/频道设置：面板内部自己滚动，外层不滚
.info-panel.team-agent-settings .panel-content,
.info-panel.team-channel-settings .panel-content {
  overflow: hidden;
}

.webview-nav {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  background: var(--surface-glass);
  border-bottom: 1px solid var(--surface-border);
  flex-shrink: 0;

  .nav-btn {
    width: 26px;
    height: 26px;
    border-radius: var(--radius-sm);
    background: transparent;
    border: none;
    color: var(--text-muted);
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    transition: all 0.15s ease;

    &:hover:not(:disabled) {
      background: var(--surface-glass-hover);
      color: var(--text-primary);
    }

    &:active:not(:disabled) {
      transform: scale(0.95);
    }

    &:disabled {
      opacity: 0.3;
      cursor: not-allowed;
    }

    &.external-btn {
      margin-left: auto;
      color: var(--accent-primary);

      &:hover {
        background: rgba(var(--accent-primary-rgb), 0.1);
      }
    }
  }

  .url-bar {
    flex: 1;
    position: relative;

    .url-input {
      width: 100%;
      height: 26px;
      padding: 0 10px;
      border-radius: var(--radius-sm);
      background: var(--bg-primary);
      border: 1px solid transparent;
      color: var(--text-primary);
      font-size: 12px;
      font-family: var(--font-mono);
      outline: none;
      transition: border-color 0.15s ease;

      &::placeholder {
        color: var(--text-muted);
        opacity: 0.6;
      }

      &:focus {
        border-color: var(--accent-primary);
        background: var(--bg-tertiary);
      }
    }
  }
}

.webview-body {
  flex: 1;
  position: relative;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.html-ppt-hint {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 6px 12px;
  background: var(--surface-glass-active, rgba(99, 102, 241, 0.08));
  border-bottom: 1px solid var(--surface-border);
  font-size: 11px;
  color: var(--text-secondary);
  flex-shrink: 0;

  .hint-label {
    font-weight: 600;
    color: var(--accent-primary);
    letter-spacing: 0.3px;
  }

  .hint-keys {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-wrap: wrap;
    color: var(--text-muted);
  }

  kbd {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 18px;
    height: 18px;
    padding: 0 4px;
    margin: 0 2px;
    font-family: var(--font-mono, monospace);
    font-size: 10px;
    font-weight: 600;
    color: var(--text-primary);
    background: var(--bg-secondary, var(--bg-primary));
    border: 1px solid var(--surface-border);
    border-radius: 3px;
    box-shadow: 0 1px 0 var(--surface-border);
  }
}

.webview-tools {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background: var(--surface-glass);
  border-bottom: 1px solid var(--surface-border);
  flex-shrink: 0;

  .tool-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 26px;
    padding: 0 10px;
    border-radius: var(--radius-sm);
    background: transparent;
    border: 1px solid var(--surface-border);
    color: var(--text-secondary);
    font-size: 12px;
    cursor: pointer;
    transition: all 0.15s ease;

    &:hover {
      background: var(--surface-glass-hover);
      color: var(--text-primary);
    }

    &.active {
      background: rgba(var(--accent-primary-rgb, 59, 130, 246), 0.12);
      border-color: var(--accent-primary);
      color: var(--accent-primary);
    }
  }
}

.comment-bar {
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 12px;
  z-index: 20;
  padding: 10px 12px;
  border-radius: var(--radius-lg);
  background: var(--bg-secondary);
  border: 1px solid var(--accent-primary);
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.22);

  .comment-meta {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 8px;
    font-size: 11px;

    .meta-tag {
      font-family: var(--font-mono);
      color: var(--accent-primary);
    }

    .meta-dim {
      color: var(--text-muted);
    }

    .meta-nav {
      margin-left: auto;
      display: flex;
      gap: 4px;
    }

    .nav-mini {
      width: 22px;
      height: 22px;
      display: flex;
      align-items: center;
      justify-content: center;
      border-radius: var(--radius-sm);
      border: 1px solid var(--surface-border);
      background: var(--bg-primary);
      color: var(--text-secondary);
      cursor: pointer;

      &:hover {
        border-color: var(--accent-primary);
        color: var(--accent-primary);
      }
    }
  }

  .comment-row {
    display: flex;
    align-items: center;
    gap: 8px;
  }

  .comment-input {
    flex: 1;
    height: 32px;
    padding: 0 12px;
    border-radius: var(--radius-full);
    border: 1px solid var(--surface-border);
    background: var(--bg-primary);
    color: var(--text-primary);
    font-size: 13px;
    outline: none;

    &:focus {
      border-color: var(--accent-primary);
    }
  }

  .comment-send {
    width: 32px;
    height: 32px;
    flex-shrink: 0;
    border: none;
    border-radius: 50%;
    background: var(--accent-primary);
    color: #fff;
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;

    &:hover {
      filter: brightness(1.08);
    }
  }
}

.webview-container {
  flex: 1;
  width: 100%;
  height: 100%;
  border: none;
  background: white;
}

.loading-overlay {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  background: color-mix(in srgb, var(--bg-primary) 88%, transparent);
  backdrop-filter: blur(4px);
  color: var(--text-muted);
  font-size: 13px;
  z-index: 10;

  .spin-icon {
    animation: spin 1s linear infinite;
    color: var(--accent-primary);
  }
}

.empty-webview {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
  font-size: 13px;
  text-align: center;
  padding: 20px;

  p {
    max-width: 200px;
  }
}

@keyframes spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
</style>
