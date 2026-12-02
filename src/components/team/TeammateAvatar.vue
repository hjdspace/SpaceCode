<template>
  <span
    class="teammate-avatar"
    :style="{ width: `${size}px`, height: `${size}px` }"
    :role="label ? 'img' : undefined"
    :aria-label="label || undefined"
    :aria-hidden="label ? undefined : 'true'"
  >
    <img v-if="url" class="avatar-image" :src="url" alt="" />
    <svg v-else viewBox="0 0 100 100" width="100%" height="100%" focusable="false">
      <g :fill="headColor">
        <circle v-if="shape === 'circle'" cx="50" cy="50" r="46" />
        <ellipse v-else-if="shape === 'pebble'" cx="50" cy="50" rx="46" ry="42" />
        <rect v-else-if="shape === 'squircle'" x="6" y="6" width="88" height="88" rx="26" />
        <rect v-else-if="shape === 'capsule'" x="5" y="18" width="90" height="64" rx="32" />
        <rect v-else-if="shape === 'square'" x="6" y="6" width="88" height="88" rx="10" />
        <polygon v-else-if="shape === 'triangle'" points="50,4 96,92 4,92" />
        <polygon v-else-if="shape === 'hexagon'" points="26,6 74,6 96,50 74,94 26,94 4,50" />
        <polygon v-else-if="shape === 'diamond'" points="50,4 96,50 50,96 4,50" />
        <polygon v-else-if="shape === 'pentagon'" points="50,4 96,38 78,94 22,94 4,38" />
        <g v-else-if="shape === 'cloud'">
          <circle cx="34" cy="56" r="24" />
          <circle cx="57" cy="43" r="27" />
          <circle cx="70" cy="61" r="21" />
        </g>
      </g>

      <g :fill="faceColor" :stroke="faceColor" stroke-width="5" stroke-linecap="round">
        <template v-if="face === 'wink'">
          <path d="M29 47 Q36 42 43 47" fill="none" />
          <circle cx="64" cy="47" r="5" stroke="none" />
        </template>
        <template v-else-if="face === 'calm'">
          <path d="M30 47 H42" fill="none" />
          <path d="M58 47 H70" fill="none" />
        </template>
        <template v-else>
          <circle cx="36" cy="47" r="5" stroke="none" />
          <circle cx="64" cy="47" r="5" stroke="none" />
        </template>

        <path v-if="face === 'smile' || face === 'wink'" d="M36 66 Q50 78 64 66" fill="none" />
        <path v-else-if="face === 'grin'" d="M34 63 Q50 82 66 63 Q50 73 34 63 Z" stroke="none" />
        <path v-else-if="face === 'neutral'" d="M38 70 H62" fill="none" />
        <path v-else-if="face === 'calm'" d="M39 70 Q50 75 61 70" fill="none" />
        <circle v-else-if="face === 'surprised'" cx="50" cy="71" r="5" stroke="none" />
      </g>
    </svg>
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import {
  teammateAvatarFace,
  teammateAvatarFaceColor,
  teammateAvatarHeadColor,
  teammateAvatarShape,
  type TeammateAvatarHue,
} from '@/shared/teammateAvatar'

const props = withDefaults(
  defineProps<{
    seed: string
    hue?: TeammateAvatarHue | null
    color?: string | null
    url?: string | null
    size?: number
    label?: string
  }>(),
  { hue: null, color: null, url: null, size: 40, label: '' },
)

const shape = computed(() => teammateAvatarShape(props.seed))
const face = computed(() => teammateAvatarFace(props.seed))
const headColor = computed(() => teammateAvatarHeadColor(props.seed, props.hue, props.color))
const faceColor = computed(() => teammateAvatarFaceColor(headColor.value))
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
