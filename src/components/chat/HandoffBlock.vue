<template>
  <div class="handoff-block" :class="{ open: isExpanded }">
    <button
      type="button"
      class="handoff-head"
      :aria-expanded="isExpanded"
      :aria-controls="contentId"
      @click="toggle"
      @keydown.enter.prevent="toggle"
      @keydown.space.prevent="toggle"
    >
      <Mail :size="14" class="handoff-icon" aria-hidden="true" />
      <span class="handoff-label">
        <span class="handoff-kind">{{ t('team.handoff.title') }}</span>
        {{ t('team.handoff.messageFrom') }}
        <strong
          class="handoff-source-name"
          :style="sourceStyle"
        >{{ primarySource }}</strong>
      </span>
      <span v-if="entryCount > 1" class="handoff-count">
        {{ t('team.handoff.count', { count: entryCount }) }}
      </span>
      <ChevronRight :size="13" class="handoff-chevron" aria-hidden="true" />
    </button>

    <Transition name="handoff-expand">
      <div v-show="isExpanded" :id="contentId" class="handoff-body" role="region">
        <div
          v-for="(entry, i) in entries"
          :key="i"
          class="handoff-entry"
        >
          <div class="handoff-entry-meta">
            <span class="handoff-dot" :style="dotStyle(entry)" aria-hidden="true" />
            <span class="handoff-route">
              {{ entry.sourceName }} → {{ t('team.handoff.deliveredTo') }}
            </span>
            <span
              v-if="entry.expectsReply !== undefined"
              class="handoff-expectation"
              :class="{ waiting: entry.expectsReply }"
            >
              {{ entry.expectsReply ? t('team.handoff.expectsReply') : t('team.handoff.infoOnly') }}
            </span>
            <time class="handoff-time" :datetime="timeIso(entry.timestamp)">
              {{ formatTime(entry.timestamp) }}
            </time>
          </div>

          <p v-if="entry.body" class="handoff-text">{{ entry.body }}</p>

          <blockquote v-if="entry.quote" class="handoff-quote">
            {{ entry.quote }}
          </blockquote>

          <div v-if="entry.attachments?.length" class="handoff-attachments">
            <div
              v-for="att in entry.attachments"
              :key="att.name"
              class="handoff-attach"
            >
              <div class="handoff-attach-icon" aria-hidden="true">
                <FileText :size="16" />
              </div>
              <div class="handoff-attach-main">
                <span class="handoff-attach-name">{{ att.name }}</span>
                <span class="handoff-attach-size">{{ formatSize(att.size) }} · {{ mimeLabel(att.mimeType) }}</span>
              </div>
              <div class="handoff-attach-actions">
                <button
                  v-if="att.path"
                  type="button"
                  class="handoff-attach-btn"
                  :title="t('common.open')"
                  :aria-label="t('common.open')"
                  @click="openAttachment(att)"
                >
                  <ExternalLink :size="15" />
                </button>
                <button
                  v-if="att.path"
                  type="button"
                  class="handoff-attach-btn"
                  :title="t('common.download')"
                  :aria-label="t('common.download')"
                  @click="downloadAttachment(att)"
                >
                  <Download :size="15" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Transition>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { Mail, ChevronRight, FileText, ExternalLink, Download } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import type { HandoffEntry, HandoffAttachment } from '@/types'
import { useHandoffToggle } from './useHandoffToggle'
import { useAppStore } from '@/stores/app'

const props = defineProps<{
  entries: HandoffEntry[]
}>()

const { t } = useI18n()
const appStore = useAppStore()

const { isExpanded, toggle } = useHandoffToggle(props.entries)

const contentId = `handoff-content-${Math.random().toString(36).slice(2, 10)}`

const entries = computed(() => props.entries)
const entryCount = computed(() => props.entries.length)

const primarySource = computed(() => {
  const names = [...new Set(props.entries.map(e => e.sourceName))]
  if (names.length === 1) return names[0]
  if (names.length <= 3) return names.join(', ')
  return `${names[0]} +${names.length - 1}`
})

const sourceStyle = computed(() => {
  const color = props.entries[0]?.sourceColor
  return color ? { color } : undefined
})

function dotStyle(entry: HandoffEntry) {
  const color = entry.sourceColor
  return color ? { background: color } : undefined
}

function formatTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function timeIso(timestamp: number): string {
  return new Date(timestamp).toISOString()
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function mimeLabel(mimeType: string): string {
  const short = mimeType.split('/')[1]
  if (!short) return mimeType
  return short.toUpperCase()
}

function openAttachment(att: HandoffAttachment) {
  if (att.path) appStore.openFile(att.path)
}

function downloadAttachment(att: HandoffAttachment) {
  if (att.path) appStore.openFile(att.path)
}
</script>

<style lang="scss" scoped>
.handoff-block {
  margin: 8px 0;
  border: 1px dashed var(--surface-border-strong, var(--border-strong, rgba(255,255,255,.15)));
  border-radius: var(--radius-md, 9px);
  background: var(--surface-soft, var(--bg-secondary));
  overflow: hidden;
}

.handoff-head {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 8px 11px;
  border: 0;
  background: transparent;
  text-align: left;
  font-size: var(--text-sm);
  color: var(--text-secondary);
  cursor: pointer;
  transition: background var(--transition-fast, 150ms ease);

  &:hover {
    background: var(--bg-hover, var(--bg-tertiary));
  }

  &:focus-visible {
    outline: 2px solid var(--accent-primary);
    outline-offset: -2px;
  }
}

.handoff-icon {
  flex: 0 0 auto;
  color: var(--text-muted);
}

.handoff-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.handoff-source-name {
  font-weight: 600;
}

.handoff-kind {
  font-weight: 600;
  color: var(--text-secondary);

  &::after {
    content: ' · ';
    font-weight: 400;
    color: var(--text-muted);
  }
}

.handoff-count {
  flex: 0 0 auto;
  color: var(--text-muted);
  font-size: var(--text-2xs);
}

.handoff-chevron {
  margin-left: auto;
  flex: 0 0 auto;
  color: var(--text-muted);
  transition: transform var(--transition-fast, 150ms ease);
}

.handoff-block.open .handoff-chevron {
  transform: rotate(90deg);
}

.handoff-body {
  padding: 0 12px 12px;
  font-size: var(--text-sm);
  color: var(--text-secondary);
}

.handoff-entry + .handoff-entry {
  margin-top: 10px;
  padding-top: 10px;
  border-top: 1px solid var(--surface-border, rgba(255,255,255,.04));
}

.handoff-entry-meta {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-bottom: 6px;
  font-size: var(--text-2xs);
  color: var(--text-muted);
}

.handoff-dot {
  width: 8px;
  height: 8px;
  border-radius: 3px;
  flex: 0 0 auto;
  background: var(--text-muted);
}

.handoff-route {
  white-space: nowrap;
}

.handoff-time {
  white-space: nowrap;
}

.handoff-expectation {
  flex: 0 0 auto;
  padding: 1px 6px;
  border-radius: var(--radius-full, 999px);
  background: var(--bg-tertiary);
  color: var(--text-muted);
  font-size: var(--text-2xs);

  &.waiting {
    color: var(--accent-primary);
    background: color-mix(in srgb, var(--accent-primary) 12%, transparent);
  }
}

.handoff-text {
  margin: 0 0 4px;
  line-height: 1.55;
  color: var(--text-secondary);
  word-break: break-word;
}

.handoff-quote {
  margin: 8px 0 0;
  padding: 8px 10px;
  border-left: 2px solid var(--surface-border-strong, var(--border-strong, rgba(255,255,255,.15)));
  background: var(--bg-tertiary, var(--bg-tertiary));
  border-radius: 0 6px 6px 0;
  color: var(--text-secondary);
  font-size: var(--text-sm);
  line-height: 1.5;
  word-break: break-word;
}

.handoff-attachments {
  margin-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.handoff-attach {
  display: flex;
  align-items: center;
  gap: 10px;
  border: 1px solid var(--surface-border, rgba(255,255,255,.08));
  border-radius: var(--radius-md, 9px);
  background: var(--surface-card, var(--bg-secondary));
  padding: 8px 10px;
  max-width: 460px;
}

.handoff-attach-icon {
  width: 30px;
  height: 30px;
  border-radius: 6px;
  display: grid;
  place-items: center;
  background: var(--bg-tertiary);
  color: var(--text-secondary);
  flex: 0 0 auto;
}

.handoff-attach-main {
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.handoff-attach-name {
  font-size: var(--text-sm);
  font-weight: 550;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.handoff-attach-size {
  font-size: var(--text-2xs);
  color: var(--text-muted);
}

.handoff-attach-actions {
  display: flex;
  gap: 2px;
}

.handoff-attach-btn {
  width: 28px;
  height: 28px;
  border-radius: 6px;
  display: grid;
  place-items: center;
  border: 0;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: background var(--transition-fast, 150ms ease), color var(--transition-fast, 150ms ease);

  &:hover {
    background: var(--bg-hover, var(--bg-tertiary));
    color: var(--text-primary);
  }

  &:focus-visible {
    outline: 2px solid var(--accent-primary);
    outline-offset: -2px;
  }
}

// Expand/collapse transition
.handoff-expand-enter-active,
.handoff-expand-leave-active {
  transition: opacity 200ms ease, max-height 200ms ease;
  max-height: 500px;
  overflow: hidden;
}

.handoff-expand-enter-from,
.handoff-expand-leave-to {
  opacity: 0;
  max-height: 0;
}

@media (prefers-reduced-motion: reduce) {
  .handoff-chevron {
    transition: none;
  }

  .handoff-expand-enter-active,
  .handoff-expand-leave-active {
    transition: opacity 100ms ease;
  }
}
</style>
