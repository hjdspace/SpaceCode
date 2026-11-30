<template>
  <div class="composer-file-attachments">
    <FileAttachmentCard
      v-for="file in files"
      :key="file.path"
      :file="file"
      removable
      @remove="emit('remove', file.path)"
    />
  </div>
</template>

<script setup lang="ts">
import type { Attachment } from '@/types'
import FileAttachmentCard from './FileAttachmentCard.vue'

// 上传/粘贴的文件附件：卡片位于输入框内、正文上方。
defineProps<{
  files: Attachment[]
}>()

const emit = defineEmits<{
  remove: [path: string]
}>()
</script>

<style lang="scss" scoped>
.composer-file-attachments {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 10px;
}
</style>
