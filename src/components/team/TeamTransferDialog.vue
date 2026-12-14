<template>
  <Teleport to="body">
    <Transition name="team-transfer">
      <div
        v-if="visible"
        class="team-transfer-overlay"
        role="dialog"
        aria-modal="true"
        :aria-label="title"
        data-testid="team-transfer-dialog"
        tabindex="-1"
        @click.self="emit('cancel')"
        @keydown.esc="emit('cancel')"
      >
        <div class="team-transfer-card">
          <header class="transfer-header">
            <h3 class="transfer-title">{{ title }}</h3>
            <button
              type="button"
              class="transfer-close"
              :aria-label="t('common.close')"
              @click="emit('cancel')"
            >
              <X :size="16" aria-hidden="true" />
            </button>
          </header>

          <div class="transfer-body">
            <slot />
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { X } from 'lucide-vue-next'

defineProps<{
  visible: boolean
  title: string
}>()

const emit = defineEmits<{
  cancel: []
}>()

const { t } = useI18n()
</script>

<style scoped lang="scss">
.team-transfer-overlay {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.5);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 10000;
  backdrop-filter: blur(4px);
}

.team-transfer-card {
  background: var(--bg-elevated);
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-xl);
  width: min(560px, calc(100vw - 48px));
  max-height: min(640px, calc(100vh - 96px));
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.transfer-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 18px;
  border-bottom: 1px solid var(--surface-border);
}

.transfer-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--text-primary);
}

.transfer-close {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }
}

.transfer-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  @include scrollbar-overlay;
  padding: 16px 18px;
}
</style>

<style lang="scss">
// 对话框内部的共享片段（两步向导复用）；不用 scoped 以便步骤组件共用
.team-transfer-section {
  margin-bottom: 14px;

  .section-heading {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    margin-bottom: 6px;

    h4 {
      margin: 0;
      font-size: 13px;
      font-weight: 600;
      color: var(--text-primary);
    }

    .section-aside {
      font-size: 11.5px;
      color: var(--text-muted);
    }
  }
}

.team-transfer-rows {
  display: flex;
  flex-direction: column;
  gap: 2px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--surface-glass);
  padding: 4px;
}

.team-transfer-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);

  &:hover {
    background: var(--surface-glass-hover);
  }
}

.team-transfer-row-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.team-transfer-row-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
}

.team-transfer-row-meta {
  font-size: 11.5px;
  color: var(--text-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.team-transfer-chip {
  flex-shrink: 0;
  padding: 1px 7px;
  border-radius: var(--radius-full);
  border: 1px solid var(--border-default);
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-secondary);
  background: var(--surface-glass);

  &.warn {
    color: var(--warning);
    border-color: color-mix(in srgb, var(--warning) 45%, transparent);
    background: color-mix(in srgb, var(--warning) 10%, transparent);
  }
}

.team-transfer-warnings {
  display: flex;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--warning) 40%, transparent);
  border-radius: var(--radius-md);
  background: color-mix(in srgb, var(--warning) 8%, transparent);
  margin-bottom: 14px;

  ul {
    margin: 0;
    padding: 0 0 0 2px;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }

  li {
    font-size: 12px;
    line-height: 1.5;
    color: var(--text-primary);
  }
}

.team-transfer-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 16px;
}
</style>
