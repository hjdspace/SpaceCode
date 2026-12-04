<template>
  <Teleport to="body">
    <Transition name="dialog">
      <div
        class="archive-overlay"
        role="dialog"
        aria-modal="true"
        :aria-label="t('team.archiveDialogTitle', { name: teammate.name })"
        @click.self="close"
        @keydown.escape="close"
      >
        <div class="archive-content" data-testid="teammate-archive-dialog">
          <div class="archive-header">
            <TeammateAvatar
              :seed="teammate.avatarSeed"
              :hue="teammate.avatarHue"
              :color="teammate.avatarColor"
              :url="teammate.avatarUrl"
              :shape="teammate.avatarShape"
              :face="teammate.avatarFace"
              :size="44"
              :label="teammate.name"
            />
            <div class="archive-heading">
              <h3 class="archive-title">{{ t('team.archiveDialogTitle', { name: teammate.name }) }}</h3>
              <p class="archive-desc">{{ t('team.archiveDialogDesc') }}</p>
            </div>
          </div>

          <p v-if="loading" class="archive-note">{{ t('team.archiveLoading') }}</p>
          <template v-else-if="!previewFailed">
            <p v-if="openAssignments > 0" class="archive-affects" data-testid="archive-affects">
              {{ t('team.archiveAffects', { assignments: openAssignments, tickets: openTickets }) }}
            </p>
            <p v-else class="archive-note" data-testid="archive-no-work">
              {{ t('team.archiveNoWork') }}
            </p>
            <div v-if="openAssignments > 0" class="archive-field">
              <span class="archive-label">{{ t('team.archiveHandoverTo') }}</span>
              <TeamSelectField
                v-model="handoverKey"
                :options="handoverOptions"
                test-id="archive-handover"
              />
            </div>
          </template>

          <p v-if="errorText" class="archive-error">{{ errorText }}</p>

          <div class="archive-actions">
            <button class="archive-btn cancel" type="button" @click="close">
              {{ t('common.cancel') }}
            </button>
            <button
              class="archive-btn danger"
              type="button"
              data-testid="archive-confirm"
              :disabled="loading || previewFailed || submitting"
              @click="confirm"
            >
              {{ submitting ? t('team.archiveSubmitting') : t('team.archiveConfirm') }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { api } from '@/services/electronAPI'
import { useTeamStore } from '@/stores/team'
import {
  ROUTER_TEAMMATE_ID,
  type TeamErrorPayload,
  type TeammateArchivePreview,
  type TeammateSummary,
} from '@/shared/channels/team'
import TeamSelectField, { type TeamSelectOption } from './TeamSelectField.vue'
import TeammateAvatar from './TeammateAvatar.vue'

const props = defineProps<{
  teammate: TeammateSummary
}>()

const emit = defineEmits<{
  close: []
  archived: []
}>()

const { t } = useI18n()
const teamStore = useTeamStore()

const loading = ref(true)
/** 预览失败时禁止确认：绝不能在不知情的情况下归档。 */
const previewFailed = ref(false)
const openTickets = ref(0)
const openAssignments = ref(0)
/** 交接目标：缺省 Router（固定第一位、不可删除的项目经理队友）。 */
const handoverKey = ref(ROUTER_TEAMMATE_ID)
const submitting = ref(false)
const errorText = ref('')

/** 交接目标候选：Router 在首位，其余为同团队未归档队友（不含被归档者自身）。 */
const handoverOptions = computed<TeamSelectOption[]>(() => [
  { value: ROUTER_TEAMMATE_ID, label: t('team.archiveHandoverRouter') },
  ...teamStore.teammates
    .filter(
      (entry) =>
        entry.archivedAt === null &&
        entry.id !== props.teammate.id &&
        entry.teamId === props.teammate.teamId,
    )
    .map((entry) => ({ value: entry.id, label: entry.name })),
])

function errorMessage(error: TeamErrorPayload): string {
  return error.known ? t(error.i18nKey, error.params) : t('team.errors.unknown')
}

onMounted(async () => {
  try {
    const result = await api.team.command({
      type: 'team.teammate.archivePreview',
      teammateId: props.teammate.id,
    })
    if (result.ok) {
      const preview = result.value as TeammateArchivePreview
      openTickets.value = preview.openTickets
      openAssignments.value = preview.openAssignments
    } else {
      previewFailed.value = true
      errorText.value = errorMessage(result.error)
    }
  } finally {
    loading.value = false
  }
})

function close(): void {
  emit('close')
}

async function confirm(): Promise<void> {
  if (loading.value || previewFailed.value || submitting.value) return
  submitting.value = true
  errorText.value = ''
  try {
    const result = await api.team.command({
      type: 'team.teammate.archive',
      teammateId: props.teammate.id,
      handoverTeammateId: handoverKey.value,
    })
    if (!result.ok) {
      errorText.value = errorMessage(result.error)
      return
    }
    emit('archived')
    emit('close')
  } finally {
    submitting.value = false
  }
}
</script>

<style scoped lang="scss">
.archive-overlay {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: flex;
  align-items: center;
  justify-content: center;
  background: rgba(0, 0, 0, 0.5);
  backdrop-filter: blur(4px);
}

.archive-content {
  width: 90%;
  max-width: 440px;
  padding: 20px;
  border: 1px solid var(--surface-border);
  border-radius: var(--radius-lg);
  background: var(--bg-elevated);
  box-shadow: var(--shadow-xl);
}

.archive-header {
  display: flex;
  align-items: center;
  gap: 14px;
  margin-bottom: 14px;
}

.archive-heading {
  min-width: 0;
}

.archive-title {
  margin: 0 0 4px;
  font-size: 15.5px;
  font-weight: 600;
  color: var(--text-primary);
}

.archive-desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-muted);
}

.archive-affects,
.archive-note {
  margin: 0 0 14px;
  font-size: 13px;
  line-height: 1.6;
}

.archive-affects {
  color: var(--text-secondary);
}

.archive-note {
  color: var(--text-muted);
}

.archive-field {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-bottom: 14px;
}

.archive-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

.archive-error {
  margin: 0 0 12px;
  padding: 8px 10px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--error) 10%, transparent);
  color: var(--error);
  font-size: 12.5px;
}

.archive-actions {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
}

.archive-btn {
  padding: 8px 18px;
  border: none;
  border-radius: var(--radius-sm);
  font-size: 13px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  transition: background var(--transition-fast), opacity var(--transition-fast);

  &:disabled {
    opacity: 0.6;
    cursor: not-allowed;
  }

  &.cancel {
    background: var(--bg-secondary);
    color: var(--text-primary);
    border: 1px solid var(--border-default);

    &:hover {
      background: var(--bg-tertiary);
    }
  }

  &.danger {
    background: var(--error);
    color: #fff;

    &:hover {
      opacity: 0.9;
    }
  }
}

.dialog-enter-active,
.dialog-leave-active {
  transition: opacity 0.2s ease;
}

.dialog-enter-from,
.dialog-leave-to {
  opacity: 0;
}
</style>
