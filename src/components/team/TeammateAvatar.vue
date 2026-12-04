<template>
  <span
    class="teammate-avatar"
    :style="{ width: `${size}px`, height: `${size}px` }"
    :role="label ? 'img' : undefined"
    :aria-label="label || undefined"
    :aria-hidden="label ? undefined : 'true'"
  >
    <img v-if="url" class="avatar-image" :src="url" alt="" />
    <div v-else ref="host" class="avatar-host" />
  </span>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref, watch } from 'vue'
import { PlushBot } from '@norbert_bodziony/bloub/plush'
import { render } from '@solidjs/web'
import {
  TEAMMATE_AVATAR_PRETINTED_COLORS,
  isTeammateAvatarColor,
  teammateAvatarHeadColor,
  teammateAvatarProfile,
  type TeammateAvatarFace,
  type TeammateAvatarHue,
  type TeammateAvatarShape,
} from '@/shared/teammateAvatar'

const props = withDefaults(
  defineProps<{
    seed: string
    hue?: TeammateAvatarHue | null
    color?: string | null
    url?: string | null
    shape?: TeammateAvatarShape | null
    face?: TeammateAvatarFace | null
    size?: number
    label?: string
  }>(),
  { hue: null, color: null, url: null, shape: null, face: null, size: 40, label: '' },
)

const host = ref<HTMLElement | null>(null)
let dispose: (() => void) | null = null

/**
 * 渲染用头色：显式 color 必须有预染色素材才可用（file:// 下无法运行时染色），
 * 否则退回 hue / seed 自动色。
 */
function resolveColor(): string {
  if (isTeammateAvatarColor(props.color) && TEAMMATE_AVATAR_PRETINTED_COLORS.includes(props.color.toLowerCase())) {
    return props.color.toLowerCase()
  }
  return teammateAvatarHeadColor(props.seed, props.hue, null)
}

function unmount(): void {
  dispose?.()
  dispose = null
}

function mount(): void {
  if (!host.value) return
  unmount()
  const profile = teammateAvatarProfile(props.seed, props.hue, resolveColor(), props.shape, props.face)
  const assetBase = new URL(`bloub/${profile.color.slice(1)}/`, document.baseURI).href
  try {
    dispose = render(
      () =>
        PlushBot({
          shape: profile.shape,
          color: profile.color,
          expression: profile.expression,
          size: 100,
          frozenAt: 0,
          eyeScale: props.size <= 40 ? 1.25 : 1,
          assetBase,
          ariaLabel: '',
          style: 'transform: scale(1.15)',
        }),
      host.value,
    )
    const svg = host.value.querySelector('svg')
    if (svg) {
      svg.removeAttribute('role')
      svg.setAttribute('aria-hidden', 'true')
      svg.setAttribute('focusable', 'false')
    }
  } catch {
    dispose = null
  }
}

onMounted(mount)
onUnmounted(unmount)
watch(
  () => [props.seed, props.hue, props.color, props.shape, props.face, props.size, props.url],
  () => {
    if (host.value) mount()
    else unmount()
  },
  { flush: 'post' },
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

.avatar-host {
  width: 100%;
  height: 100%;
  overflow: hidden;
}

.avatar-host :deep(svg) {
  width: 100%;
  height: 100%;
  display: block;
}

.avatar-image {
  width: 100%;
  height: 100%;
  border-radius: 50%;
  object-fit: cover;
}
</style>
