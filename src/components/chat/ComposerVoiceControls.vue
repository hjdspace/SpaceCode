<template>
  <!-- 语音输入：录音中显示电平波形与停止方块 -->
  <VoiceWaveform v-if="active" :level="level" class="voice-waveform-slot" />
  <button
    type="button"
    class="toolbar-btn voice-btn"
    :class="{ 'is-recording': active }"
    :title="active ? t('chatInput.voiceStop') : t('chatInput.voiceStart')"
    :aria-label="active ? t('chatInput.voiceStop') : t('chatInput.voiceStart')"
    :aria-pressed="active"
    @mousedown.prevent
    @click.stop.prevent="emit('toggle')"
  >
    <span v-if="active" class="voice-stop-square" aria-hidden="true"></span>
    <Mic v-else :size="16" />
  </button>
  <button
    v-if="active"
    type="button"
    class="toolbar-btn voice-cancel-btn"
    :title="t('chatInput.voiceCancel')"
    :aria-label="t('chatInput.voiceCancel')"
    @mousedown.prevent
    @click.stop.prevent="emit('cancel')"
  >
    <X :size="14" />
  </button>
</template>

<script setup lang="ts">
import { Mic, X } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import VoiceWaveform from './VoiceWaveform.vue'

defineProps<{
  active: boolean
  level: number
}>()

const emit = defineEmits<{
  toggle: []
  cancel: []
}>()

const { t } = useI18n()
</script>

<style lang="scss" scoped>
@use "@/styles/composer-toolbar" as *;

.voice-waveform-slot {
  flex: 0 1 auto;
  max-width: 140px;
}

.voice-btn {
  width: 32px;
  height: 32px;
  padding: 0;
  @include flex-center;
  color: var(--text-secondary);

  &:hover {
    background: var(--surface-hover);
    color: var(--text-primary);
  }

  &.is-recording {
    color: var(--error);
    background: color-mix(in srgb, var(--error) 12%, transparent);

    &:hover {
      color: var(--error);
      background: color-mix(in srgb, var(--error) 18%, transparent);
    }
  }
}

.voice-stop-square {
  width: 11px;
  height: 11px;
  border-radius: 2px;
  background: currentColor;
}

.voice-cancel-btn {
  width: 26px;
  height: 26px;
  padding: 0;
  @include flex-center;
  color: var(--text-muted);

  &:hover {
    background: var(--surface-hover);
    color: var(--text-primary);
  }
}
</style>
