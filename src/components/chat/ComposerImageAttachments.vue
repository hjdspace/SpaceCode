<template>
  <div class="composer-image-attachments">
    <div v-for="image in images" :key="image.id" class="composer-image-item">
      <button
        type="button"
        class="composer-image-thumb"
        :title="t('chatInput.previewImage')"
        :aria-label="t('chatInput.previewImage')"
        @click="emit('preview', image)"
      >
        <img :src="image.previewUrl || image.data" :alt="image.name" draggable="false" />
      </button>
      <button
        type="button"
        class="composer-image-remove"
        :title="t('chatInput.removeAttachment')"
        :aria-label="t('chatInput.removeAttachment')"
        @click.stop="emit('remove', image.id)"
      >
        <X :size="10" />
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { X } from 'lucide-vue-next'
import { useI18n } from 'vue-i18n'
import type { ImageAttachment } from '@/types'

// 粘贴/上传的图片附件：缩略图位于输入框内、正文上方，点击看大图。
defineProps<{
  images: ImageAttachment[]
}>()

const emit = defineEmits<{
  preview: [image: ImageAttachment]
  remove: [id: string]
}>()

const { t } = useI18n()
</script>

<style lang="scss" scoped>
.composer-image-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.composer-image-item {
  position: relative;
  width: 56px;
  height: 56px;

  &:hover .composer-image-remove,
  &:focus-within .composer-image-remove {
    opacity: 1;
  }
}

.composer-image-thumb {
  display: block;
  width: 100%;
  height: 100%;
  padding: 0;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--bg-secondary);
  overflow: hidden;
  cursor: zoom-in;
  transition: border-color 0.15s ease;

  img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }

  &:hover {
    border-color: var(--surface-border-strong);
  }

  &:focus-visible {
    outline: 2px solid var(--accent-primary);
    outline-offset: 1px;
  }
}

.composer-image-remove {
  position: absolute;
  top: -6px;
  right: -6px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: none;
  border-radius: 50%;
  background: rgba(0, 0, 0, 0.65);
  color: #fff;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s ease, background 0.15s ease;

  &:hover {
    background: rgba(0, 0, 0, 0.85);
  }

  &:focus-visible {
    opacity: 1;
    outline: 2px solid var(--accent-primary);
    outline-offset: 1px;
  }
}
</style>
