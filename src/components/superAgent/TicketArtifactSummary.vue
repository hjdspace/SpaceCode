<template>
  <section class="artifact-summary" data-testid="super-agent-artifacts">
    <button
      type="button"
      class="artifact-heading"
      :aria-expanded="!collapsed"
      data-testid="super-agent-artifacts-toggle"
      @click="collapsed = !collapsed"
    >
      <ChevronDown :size="12" class="artifact-chevron" :class="{ rotated: collapsed }" aria-hidden="true" />
      <Files :size="14" aria-hidden="true" />
      <span>{{ t('superAgent.artifacts.title') }}</span>
      <span class="artifact-count">{{ artifacts.length }}</span>
    </button>
    <template v-if="!collapsed">
      <button
        v-for="path in artifacts"
        :key="path"
        type="button"
        class="artifact-file"
        data-testid="super-agent-artifact"
        :title="path"
        @click.stop="openArtifact(path)"
      >
        <FileText :size="16" aria-hidden="true" />
        <span class="artifact-meta">
          <span class="artifact-name">{{ path.split(/[\\/]/).pop() }}</span>
          <span class="artifact-path">{{ path }}</span>
        </span>
        <ArrowUpRight :size="14" class="artifact-open" aria-hidden="true" />
      </button>
      <p v-if="artifactError" class="artifact-error" role="alert">{{ artifactError }}</p>
    </template>
  </section>
</template>

<script setup lang="ts">
/**
 * 工单产物清单（原 TicketTimelineEntry 的「产物与文档」段）。
 *
 * 默认折叠：一次交付动辄二三十个文件，全铺开会把聊天区顶飞。清单挂在工单的
 * 完成回复下方（见 SuperAgentView），回复本身就是「产物到达」的时刻。
 */
import { ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { ArrowUpRight, ChevronDown, Files, FileText } from 'lucide-vue-next'
import { useAppStore } from '@/stores/app'
import { api } from '@/services/electronAPI'
import { isBinaryFilePath } from '@/utils/binaryFile'
import { isHtmlPreviewPath, isImagePreviewPath, isOfficePreviewPath } from '@/utils/artifactFormat'

defineProps<{
  artifacts: string[]
}>()

const { t } = useI18n()
const appStore = useAppStore()
const collapsed = ref(true)
const artifactError = ref('')

async function openArtifact(path: string) {
  artifactError.value = ''
  try {
    if (isOfficePreviewPath(path)) {
      appStore.openOfficePreview(path)
    } else if (isHtmlPreviewPath(path)) {
      await appStore.openFileInWebview(path)
    } else if (isImagePreviewPath(path)) {
      appStore.openImageFile(path)
    } else if (isBinaryFilePath(path)) {
      // 文本预览器只会显示乱码：这类产物如实告知不支持，不假装打开成功
      artifactError.value = t('superAgent.artifacts.unsupported')
    } else {
      if (await api.readFile(path) === null) {
        artifactError.value = t('superAgent.artifacts.unavailable')
        return
      }
      await appStore.openFile(path)
    }
  } catch {
    artifactError.value = t('superAgent.artifacts.unavailable')
  }
}
</script>

<style scoped lang="scss">
.artifact-summary {
  min-width: 0;
  margin: 4px 0;
  padding: 4px;
  border: 1px solid var(--border-default);
  border-radius: 10px;
  background: var(--bg-elevated);
}

.artifact-heading {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 6px;
  padding: 4px 6px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  text-align: left;
  cursor: pointer;

  &:hover { background: var(--surface-hover); }
  &:focus-visible { outline: 2px solid var(--accent-primary); outline-offset: 1px; }
}

.artifact-chevron {
  flex: none;
  transition: transform 150ms ease;

  &.rotated { transform: rotate(-90deg); }
}

.artifact-count {
  margin-left: auto;
  font-variant-numeric: tabular-nums;
}

.artifact-file {
  display: flex;
  align-items: center;
  gap: 10px;
  width: 100%;
  padding: 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--text-primary);
  text-align: left;
  cursor: pointer;

  > svg { flex: none; }
  &:hover { background: var(--surface-hover); }
  &:focus-visible { outline: 2px solid var(--accent-primary); outline-offset: 1px; }
}

.artifact-meta {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}

.artifact-name {
  font-size: 13px;
  font-weight: 500;
  overflow-wrap: anywhere;
}

.artifact-path {
  overflow: hidden;
  color: var(--text-secondary);
  font-size: 11px;
  white-space: nowrap;
  text-overflow: ellipsis;
}

.artifact-open { color: var(--text-secondary); }
.artifact-error { margin: 6px 8px 0; color: var(--error); font-size: 12px; }
</style>
