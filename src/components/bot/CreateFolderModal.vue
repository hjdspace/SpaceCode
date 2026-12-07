<template>
  <Teleport to="body">
    <div class="modal-overlay" @click.self="$emit('close')">
      <div class="modal-container create-folder-modal">
        <!-- 头部 -->
        <div class="modal-header">
          <h2 class="modal-title">{{ t('sidebar.botView.createFolder.title') }}</h2>
          <button class="modal-close" :aria-label="t('common.close')" @click="$emit('close')">
            <X :size="18" />
          </button>
        </div>

        <!-- 主体 -->
        <div class="modal-body">
          <label class="field">
            <span class="field-label">{{ t('sidebar.botView.createFolder.folderName') }}</span>
            <div class="folder-name-row">
              <FolderPlus :size="16" class="folder-name-icon" />
              <input
                v-model="folderName"
                class="field-input folder-name-input"
                :placeholder="t('sidebar.botView.createFolder.namePlaceholder')"
                data-testid="create-folder-name"
                @keyup.enter="create"
              />
            </div>
          </label>

          <!-- 已有文件夹列表 -->
          <div v-if="existingGroups.length > 0" class="existing-section">
            <span class="existing-title">{{ t('sidebar.botView.createFolder.existing') }}</span>
            <div class="existing-list">
              <span v-for="group in existingGroups" :key="group.id" class="existing-chip">
                <Folder :size="12" />
                {{ group.name }}
              </span>
            </div>
          </div>
        </div>

        <!-- 底部操作 -->
        <footer class="modal-footer">
          <Transition name="feedback">
            <span v-if="errorText" class="error-line">{{ errorText }}</span>
          </Transition>
          <div class="footer-actions">
            <button class="btn btn-ghost" type="button" @click="$emit('close')">
              {{ t('common.cancel') }}
            </button>
            <button
              class="btn btn-primary"
              type="button"
              :disabled="creating || !folderName.trim()"
              @click="create"
            >
              <Loader2 v-if="creating" :size="14" class="spin" />
              <FolderPlus v-else :size="14" />
              <span>{{ creating ? t('sidebar.botView.createFolder.creating') : t('sidebar.botView.createFolder.create') }}</span>
            </button>
          </div>
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { X, FolderPlus, Folder, Loader2 } from 'lucide-vue-next'
import { useTeamStore } from '@/stores/team'

const emit = defineEmits<{
  close: []
  created: []
}>()

const { t } = useI18n()
const teamStore = useTeamStore()

const folderName = ref('')
const creating = ref(false)
const errorText = ref('')

const existingGroups = computed(() => teamStore.layout.groups)

async function create() {
  if (creating.value || !folderName.value.trim()) return
  creating.value = true
  errorText.value = ''
  try {
    const error = await teamStore.createGroup(folderName.value.trim())
    if (error) {
      errorText.value = error.known ? t(error.i18nKey, error.params) : t('team.errors.unknown')
      return
    }
    emit('created')
  } catch {
    errorText.value = t('team.errors.unknown')
  } finally {
    creating.value = false
  }
}
</script>

<style scoped lang="scss">
.modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.4);
  backdrop-filter: blur(4px);
}

.modal-container {
  width: 380px;
  max-height: 70vh;
  display: flex;
  flex-direction: column;
  border-radius: var(--radius-lg);
  background: var(--bg-elevated);
  border: 1px solid var(--surface-border);
  box-shadow: 0 12px 48px rgba(0, 0, 0, 0.2);
  overflow: hidden;
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 16px 20px;
  border-bottom: 1px solid var(--surface-border);
  flex-shrink: 0;
}

.modal-title {
  margin: 0;
  font-size: 16px;
  font-weight: 600;
  color: var(--text-primary);
}

.modal-close {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
  transition: all var(--transition-fast);

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }
}

.modal-body {
  flex: 1;
  overflow-y: auto;
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  @include scrollbar-overlay;
}

.field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.field-label {
  font-size: 11.5px;
  font-weight: 500;
  color: var(--text-secondary);
}

.folder-name-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 0 10px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-md);
  background: var(--surface-glass);
  transition: border-color var(--transition-fast);

  &:focus-within {
    border-color: var(--accent-primary);
  }
}

.folder-name-icon {
  flex-shrink: 0;
  color: var(--text-muted);
}

.folder-name-input {
  flex: 1;
  border: none;
  background: transparent;
  padding: 8px 0;
  outline: none;
  font-size: 13px;
  font-family: inherit;
  color: var(--text-primary);

  &::placeholder {
    color: var(--text-muted);
  }
}

// ── 已有文件夹 ──
.existing-section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.existing-title {
  font-size: 11px;
  font-weight: 500;
  color: var(--text-muted);
}

.existing-list {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.existing-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  font-size: 11.5px;
  color: var(--text-secondary);
  background: var(--surface-glass);
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-full, 999px);
}

// ── 底部 ──
.modal-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 20px;
  border-top: 1px solid var(--surface-border);
  flex-shrink: 0;
}

.error-line {
  font-size: 12px;
  color: var(--error);
}

.footer-actions {
  display: flex;
  gap: 8px;
  margin-left: auto;
}

.btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 16px;
  border: none;
  border-radius: var(--radius-md);
  font-size: 13px;
  font-family: inherit;
  font-weight: 500;
  cursor: pointer;
  transition: all var(--transition-fast);

  &.btn-ghost {
    background: transparent;
    color: var(--text-secondary);

    &:hover {
      background: var(--surface-glass-hover);
      color: var(--text-primary);
    }
  }

  &.btn-primary {
    background: var(--accent-primary);
    color: #fff;

    &:hover:not(:disabled) {
      background: var(--accent-primary-hover, var(--accent-primary));
    }

    &:disabled {
      opacity: 0.5;
      cursor: not-allowed;
    }
  }
}

.spin {
  animation: spin 1s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

.feedback-enter-active,
.feedback-leave-active {
  transition: opacity 0.2s;
}

.feedback-enter-from,
.feedback-leave-to {
  opacity: 0;
}
</style>
