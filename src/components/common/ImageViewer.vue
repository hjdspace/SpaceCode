<template>
  <div class="image-viewer">
    <div class="viewer-header">
      <ImageIcon :size="14" />
      <span class="file-name">{{ fileName }}</span>
      <span v-if="naturalSize.width" class="size-badge">
        {{ naturalSize.width }}×{{ naturalSize.height }}
      </span>
      <div class="header-actions">
        <button class="action-btn" :title="t('imageViewer.zoomOut')" :disabled="!canShrink" @click="zoomBy(-0.25)">
          <ZoomOut :size="14" />
        </button>
        <span class="zoom-label">{{ Math.round(zoom * 100) }}%</span>
        <button class="action-btn" :title="t('imageViewer.zoomIn')" :disabled="!canGrow" @click="zoomBy(0.25)">
          <ZoomIn :size="14" />
        </button>
        <button
          class="action-btn"
          :class="{ active: fitMode }"
          :title="t('imageViewer.fit')"
          @click="setFit"
        >
          <Maximize :size="14" />
        </button>
        <button
          class="action-btn"
          :class="{ active: !fitMode && zoom === 1 }"
          :title="t('imageViewer.actualSize')"
          @click="setActualSize"
        >
          <Frame :size="14" />
        </button>
        <button class="action-btn" :title="t('imageViewer.openExternal')" @click="openExternal">
          <ExternalLink :size="14" />
        </button>
        <button class="action-btn" :title="t('imageViewer.revealInFolder')" @click="revealInFolder">
          <FolderOpen :size="14" />
        </button>
      </div>
    </div>

    <div
      class="viewer-body"
      :class="{ grabbing: isDragging }"
      @wheel.ctrl.prevent="onWheel"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointerleave="onPointerUp"
    >
      <div v-if="!srcUrl" class="viewer-error">
        <ImageOff :size="28" />
        <p>{{ t('imageViewer.notAvailable') }}</p>
        <button class="error-action" @click="openExternal">
          <ExternalLink :size="14" />
          <span>{{ t('imageViewer.openExternal') }}</span>
        </button>
      </div>
      <img
        v-else
        ref="imgRef"
        class="viewer-image"
        :class="{ fit: fitMode }"
        :src="srcUrl"
        :alt="fileName"
        :style="fitMode ? {} : imageStyle"
        draggable="false"
        @load="onImageLoad"
        @error="onImageError"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import {
  Image as ImageIcon,
  ImageOff,
  ZoomIn,
  ZoomOut,
  Maximize,
  Frame,
  ExternalLink,
  FolderOpen,
} from 'lucide-vue-next'
import { api } from '@/services/electronAPI'

const props = defineProps<{ filePath: string }>()

const { t } = useI18n()

const MIN_ZOOM = 0.1
const MAX_ZOOM = 8

const srcUrl = ref('')
const fitMode = ref(true)
const zoom = ref(1)
const naturalSize = ref({ width: 0, height: 0 })
const imgRef = ref<HTMLImageElement | null>(null)

// 拖拽平移（仅非 fit 模式且图片溢出时有意义；fit 模式下禁用）
const offset = ref({ x: 0, y: 0 })
const isDragging = ref(false)
const dragStart = ref({ x: 0, y: 0 })

const fileName = computed(() => props.filePath.replace(/\\/g, '/').split('/').pop() || props.filePath)
// 不含 fitMode：fit 态下点缩放即退出适应模式，而不是把按钮禁掉
const canShrink = computed(() => zoom.value > MIN_ZOOM)
const canGrow = computed(() => zoom.value < MAX_ZOOM)

const imageStyle = computed(() => ({
  transform: `translate(${offset.value.x}px, ${offset.value.y}px) scale(${zoom.value})`,
  cursor: isDragging.value ? 'grabbing' : 'grab',
}))

async function loadUrl() {
  // 切换文件时重置交互状态，避免上一张的缩放/平移串场
  srcUrl.value = ''
  fitMode.value = true
  zoom.value = 1
  offset.value = { x: 0, y: 0 }
  naturalSize.value = { width: 0, height: 0 }
  srcUrl.value = (await api.preview.getUrl(props.filePath)) || ''
}

watch(
  () => props.filePath,
  () => { void loadUrl() },
  { immediate: true },
)

function onImageLoad() {
  const img = imgRef.value
  if (img) naturalSize.value = { width: img.naturalWidth, height: img.naturalHeight }
}

function onImageError() {
  srcUrl.value = ''
}

function zoomBy(delta: number) {
  fitMode.value = false
  zoom.value = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round((zoom.value + delta) * 100) / 100))
  if (zoom.value === 1) offset.value = { x: 0, y: 0 }
}

function setFit() {
  fitMode.value = true
  zoom.value = 1
  offset.value = { x: 0, y: 0 }
}

function setActualSize() {
  fitMode.value = false
  zoom.value = 1
  offset.value = { x: 0, y: 0 }
}

function onWheel(e: WheelEvent) {
  if (!srcUrl.value) return
  zoomBy(e.deltaY < 0 ? 0.25 : -0.25)
}

function onPointerDown(e: PointerEvent) {
  if (fitMode.value || !srcUrl.value) return
  isDragging.value = true
  dragStart.value = { x: e.clientX - offset.value.x, y: e.clientY - offset.value.y }
}

function onPointerMove(e: PointerEvent) {
  if (!isDragging.value) return
  offset.value = { x: e.clientX - dragStart.value.x, y: e.clientY - dragStart.value.y }
}

function onPointerUp() {
  isDragging.value = false
}

function openExternal() {
  api.artifacts.open(props.filePath)
}

function revealInFolder() {
  api.artifacts.reveal(props.filePath)
}
</script>

<style scoped lang="scss">
.image-viewer {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
}

.viewer-header {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  background: var(--surface-glass);
  border-bottom: 1px solid var(--surface-border);
  flex-shrink: 0;
  color: var(--text-secondary);

  .file-name {
    font-size: 12px;
    font-weight: 500;
    color: var(--text-primary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .size-badge {
    font-size: 11px;
    font-family: var(--font-mono);
    color: var(--text-muted);
    flex-shrink: 0;
  }

  .header-actions {
    margin-left: auto;
    display: flex;
    align-items: center;
    gap: 4px;
    flex-shrink: 0;
  }

  .action-btn {
    width: 26px;
    height: 26px;
    display: flex;
    align-items: center;
    justify-content: center;
    border: none;
    border-radius: var(--radius-sm);
    background: transparent;
    color: var(--text-muted);
    cursor: pointer;
    transition: all 0.15s ease;

    &:hover:not(:disabled) {
      background: var(--surface-glass-hover);
      color: var(--text-primary);
    }

    &:disabled {
      opacity: 0.3;
      cursor: not-allowed;
    }

    &.active {
      background: rgba(var(--accent-primary-rgb, 59, 130, 246), 0.12);
      color: var(--accent-primary);
    }
  }

  .zoom-label {
    min-width: 42px;
    text-align: center;
    font-size: 11px;
    font-family: var(--font-mono);
    color: var(--text-secondary);
  }
}

.viewer-body {
  flex: 1;
  min-height: 0;
  overflow: hidden;
  display: flex;
  align-items: center;
  justify-content: center;
  // 棋盘格底：透明像素（PNG/SVG）不会被误读成内容本身的颜色
  background-image:
    linear-gradient(45deg, var(--bg-tertiary, #e4e4e7) 25%, transparent 25%),
    linear-gradient(-45deg, var(--bg-tertiary, #e4e4e7) 25%, transparent 25%),
    linear-gradient(45deg, transparent 75%, var(--bg-tertiary, #e4e4e7) 75%),
    linear-gradient(-45deg, transparent 75%, var(--bg-tertiary, #e4e4e7) 75%);
  background-size: 16px 16px;
  background-position: 0 0, 0 8px, 8px -8px, -8px 0;

  &.grabbing {
    cursor: grabbing !important;
  }
}

.viewer-image {
  user-select: none;

  &.fit {
    max-width: 100%;
    max-height: 100%;
    object-fit: contain;
  }
}

.viewer-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  color: var(--text-muted);
  font-size: 13px;
  padding: 20px;

  .error-action {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 30px;
    padding: 0 12px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--surface-border);
    background: var(--bg-secondary);
    color: var(--text-secondary);
    font-size: 12px;
    cursor: pointer;
    transition: all 0.15s ease;

    &:hover {
      border-color: var(--accent-primary);
      color: var(--accent-primary);
    }
  }
}
</style>
