<template>
  <span
    class="animal-avatar"
    :class="{ 'is-animated': animated }"
    :style="{ '--aa-base': color }"
    :data-animal="animal"
    aria-hidden="true"
  >
    <img class="aa-image" :src="src" alt="" draggable="false" />
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { animalAvatarAssetUrl } from '@/lib/avatar/animalAssets'
import type { TeammateAvatarAnimal } from '@/shared/teammateAvatar'

const props = withDefaults(
  defineProps<{
    animal: TeammateAvatarAnimal
    color: string
    animated?: boolean
  }>(),
  { animated: false },
)

const src = computed(() => animalAvatarAssetUrl(props.animal, document.baseURI))
</script>

<style scoped lang="scss">
.animal-avatar {
  display: block;
  width: 100%;
  height: 100%;
  overflow: hidden;
  border-radius: 50%;
  background: var(--surface-glass);
  box-shadow: inset 0 0 0 2px var(--aa-base);
}

.aa-image {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  user-select: none;
}

.is-animated .aa-image {
  animation: aa-bob 4s ease-in-out infinite;
}

@keyframes aa-bob {
  0%,
  100% {
    transform: translateY(0);
  }

  50% {
    transform: translateY(-6%);
  }
}

@media (prefers-reduced-motion: reduce) {
  .is-animated .aa-image {
    animation: none;
  }
}
</style>
