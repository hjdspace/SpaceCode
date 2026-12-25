<template>
  <span
    class="teammate-avatar"
    :style="{ width: `${size}px`, height: `${size}px` }"
    :role="label ? 'img' : undefined"
    :aria-label="label || undefined"
    :aria-hidden="label ? undefined : 'true'"
  >
    <img v-if="url" class="avatar-image" :src="url" alt="" />
    <AnimalAvatar
      v-else
      :animal="profile.animal"
      :color="profile.color"
      :animated="animated"
    />
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import {
  teammateAvatarProfile,
  type TeammateAvatarAnimal,
  type TeammateAvatarHue,
} from '@/shared/teammateAvatar'
import AnimalAvatar from './AnimalAvatar.vue'

const props = withDefaults(
  defineProps<{
    /** 仅在没有显式 animal 时用于派生；调用方自己兜底时可省略。 */
    seed?: string
    hue?: TeammateAvatarHue | null
    color?: string | null
    url?: string | null
    animal?: TeammateAvatarAnimal | null
    animated?: boolean
    size?: number
    label?: string
  }>(),
  { seed: '', hue: null, color: null, url: null, animal: null, animated: false, size: 40, label: '' },
)

const profile = computed(() =>
  teammateAvatarProfile(props.seed, props.hue, props.color, props.animal),
)
</script>

<style scoped lang="scss">
.teammate-avatar {
  display: inline-flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: center;
  line-height: 0;
}

.avatar-image {
  width: 100%;
  height: 100%;
  border-radius: 50%;
  object-fit: cover;
}
</style>
