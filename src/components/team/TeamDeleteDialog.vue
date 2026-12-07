<template>
  <Teleport to="body">
    <Transition name="team-confirm">
      <div
        v-if="visible"
        class="team-confirm-overlay"
        role="dialog"
        aria-modal="true"
        :aria-label="title"
        tabindex="-1"
        @click.self="onCancel"
        @keydown.esc="onCancel"
      >
        <div class="team-confirm-card">
          <div class="team-confirm-body">
            <div class="team-confirm-media">
              <slot name="media" />
            </div>
            <div class="team-confirm-copy">
              <h3 class="team-confirm-title">{{ title }}</h3>
              <p class="team-confirm-description">{{ description }}</p>
              <p v-if="error" class="team-confirm-error" role="alert">{{ error }}</p>
            </div>
          </div>
          <footer class="team-confirm-footer">
            <button
              type="button"
              class="confirm-btn cancel"
              :disabled="pending"
              @click="onCancel"
            >
              {{ cancelText }}
            </button>
            <button
              ref="confirmBtn"
              type="button"
              class="confirm-btn danger"
              :disabled="pending"
              @click="emit('confirm')"
            >
              <Loader2 v-if="pending" :size="14" class="spin" aria-hidden="true" />
              <Trash2 v-else :size="14" aria-hidden="true" />
              <span>{{ pending ? pendingText : confirmText }}</span>
            </button>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from 'vue'
import { Loader2, Trash2 } from 'lucide-vue-next'

const props = withDefaults(defineProps<{
  visible: boolean
  title: string
  description: string
  cancelText: string
  confirmText: string
  pendingText: string
  pending?: boolean
  error?: string
}>(), {
  pending: false,
  error: '',
})

const confirmBtn = ref<HTMLButtonElement | null>(null)

watch(
  () => props.visible,
  (visible) => {
    if (!visible) return
    void nextTick(() => confirmBtn.value?.focus())
  },
)

const emit = defineEmits<{
  cancel: []
  confirm: []
}>()

function onCancel(): void {
  emit('cancel')
}
</script>

<style scoped lang="scss">
.team-confirm-overlay {
  position: fixed;
  inset: 0;
  z-index: 10000;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(4px);
}

.team-confirm-card {
  width: min(460px, 100%);
  border: 1px solid color-mix(in srgb, var(--text-primary) 12%, transparent);
  border-radius: 20px;
  background: var(--bg-elevated);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.28);
  overflow: hidden;
}

.team-confirm-body {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 16px;
  padding: 24px;
}

.team-confirm-media {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  min-width: 44px;
}

.team-confirm-copy {
  min-width: 0;
}

.team-confirm-title {
  margin: 0 0 8px;
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
  color: var(--text-primary);
}

.team-confirm-description {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.team-confirm-error {
  margin: 10px 0 0;
  font-size: 12.5px;
  color: var(--error);
}

.team-confirm-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding: 14px 24px;
  border-top: 1px solid var(--surface-border);
}

.confirm-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 32px;
  padding: 0 14px;
  border: 0;
  border-radius: 8px;
  font-family: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: background 120ms ease, opacity 120ms ease;

  &:disabled {
    opacity: 0.6;
    cursor: default;
  }

  &.cancel {
    background: transparent;
    color: var(--text-secondary);

    &:hover:not(:disabled) {
      background: var(--surface-glass-hover);
      color: var(--text-primary);
    }
  }

  &.danger {
    background: color-mix(in srgb, var(--error) 16%, transparent);
    color: var(--error);

    &:hover:not(:disabled) {
      background: color-mix(in srgb, var(--error) 24%, transparent);
    }
  }
}

.spin {
  animation: team-confirm-spin 1s linear infinite;
}

@keyframes team-confirm-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

.team-confirm-enter-active,
.team-confirm-leave-active {
  transition: opacity 150ms ease;
}

.team-confirm-enter-from,
.team-confirm-leave-to {
  opacity: 0;
}
</style>
