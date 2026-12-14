<template>
  <TeamTransferDialog :visible="visible" :title="t('team.transfer.exportTitle')" @cancel="emit('cancel')">
    <!-- 第一步：选择要导出的队友 -->
    <template v-if="phase === 'select'">
      <section class="team-transfer-section">
        <div class="section-heading">
          <h4>{{ t('team.transfer.pickAgents') }}</h4>
          <span class="section-aside">
            {{ t('team.transfer.selectedCount', { selected: selectedIds.length, total: teammates.length }) }}
          </span>
        </div>
        <p v-if="teammates.length === 0" class="team-transfer-row-meta">
          {{ t('team.transfer.noAgents') }}
        </p>
        <div v-else class="team-transfer-rows" data-testid="transfer-export-list">
          <label
            v-for="teammate in teammates"
            :key="teammate.id"
            class="team-transfer-row"
            :for="`export-${teammate.id}`"
          >
            <input
              :id="`export-${teammate.id}`"
              type="checkbox"
              :checked="selectedIds.includes(teammate.id)"
              :data-testid="`export-check-${teammate.id}`"
              @change="toggle(teammate.id)"
            />
            <span class="team-transfer-row-copy">
              <span class="team-transfer-row-title">{{ teammate.name }}</span>
              <span class="team-transfer-row-meta">
                {{ t('team.transfer.agentSummary', {
                  skills: teammate.skills.length,
                  memories: memoryCountOf(teammate.id),
                }) }}
              </span>
            </span>
          </label>
        </div>
      </section>

      <div
        v-if="warnings.length > 0"
        class="team-transfer-warnings"
        data-testid="transfer-export-warnings"
      >
        <TriangleAlert :size="14" class="warn-icon" aria-hidden="true" />
        <ul>
          <li v-for="(warning, index) in warnings" :key="index">
            {{ t(warning.key, warning.params) }}
          </li>
        </ul>
      </div>

      <div class="team-transfer-actions">
        <button type="button" class="btn-ghost" @click="emit('cancel')">
          {{ t('common.cancel') }}
        </button>
        <button
          type="button"
          class="btn-primary"
          :disabled="selectedIds.length === 0 || exporting"
          data-testid="transfer-export-submit"
          @click="submit"
        >
          {{ exporting ? t('team.transfer.exporting') : t('team.transfer.exportAction') }}
        </button>
      </div>
    </template>

    <!-- 第二步：导出结果 -->
    <template v-else-if="phase === 'done'">
      <div class="transfer-done">
        <CircleCheck :size="18" class="done-icon" aria-hidden="true" />
        <div>
          <p class="done-title">{{ t('team.transfer.exportDone') }}</p>
          <p class="team-transfer-row-meta" :title="result?.path">{{ result?.path }}</p>
        </div>
      </div>
      <div v-if="result" class="team-transfer-actions reveal-row">
        <button
          type="button"
          class="btn-ghost"
          data-testid="transfer-export-reveal"
          @click="api.transferFile.revealFile(result.path)"
        >
          <FolderOpen :size="14" aria-hidden="true" />
          {{ t('team.transfer.revealInFolder') }}
        </button>
      </div>
      <div
        v-if="result && result.warnings.length > 0"
        class="team-transfer-warnings"
        data-testid="transfer-export-result-warnings"
      >
        <TriangleAlert :size="14" class="warn-icon" aria-hidden="true" />
        <ul>
          <li v-for="(warning, index) in result.warnings" :key="index">
            {{ t(warning.key, warning.params) }}
          </li>
        </ul>
      </div>
      <div class="team-transfer-actions">
        <button type="button" class="btn-primary" data-testid="transfer-export-close" @click="emit('cancel')">
          {{ t('common.done') }}
        </button>
      </div>
    </template>

    <p v-if="errorText" class="transfer-error" role="alert">{{ errorText }}</p>
  </TeamTransferDialog>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { CircleCheck, FolderOpen, TriangleAlert } from 'lucide-vue-next'
import TeamTransferDialog from './TeamTransferDialog.vue'
import { api } from '@/services/electronAPI'
import { useTeamStore } from '@/stores/team'
import type {
  TeamTransferFileResult,
  TeamTransferWarning,
} from '@/shared/channels/team'

const props = defineProps<{
  visible: boolean
}>()

const emit = defineEmits<{
  cancel: []
}>()

const { t } = useI18n()
const teamStore = useTeamStore()

const phase = ref<'select' | 'done'>('select')
const selectedIds = ref<string[]>([])
const exporting = ref(false)
const errorText = ref('')
const result = ref<TeamTransferFileResult | null>(null)
const warnings = ref<TeamTransferWarning[]>([])

const teammates = computed(() => teamStore.teammates)

watch(
  () => props.visible,
  (open) => {
    if (open) {
      phase.value = 'select'
      selectedIds.value = []
      errorText.value = ''
      result.value = null
      warnings.value = []
      void teamStore.ensureLoaded()
    }
  },
)

function toggle(id: string): void {
  const index = selectedIds.value.indexOf(id)
  if (index >= 0) selectedIds.value.splice(index, 1)
  else selectedIds.value.push(id)
}

/** 记忆数从团队投影拿不到（只有未读）；这里展示技能与角色标签就够。 */
function memoryCountOf(_teammateId: string): number {
  return 0
}

async function submit(): Promise<void> {
  if (exporting.value || selectedIds.value.length === 0) return
  exporting.value = true
  errorText.value = ''
  try {
    const target = await api.transferFile.saveFile('spacecode-transfer.json')
    if (!target) return // 用户取消保存对话框
    const response = await api.team.command({
      type: 'team.transfer.export',
      teammateIds: selectedIds.value,
      targetPath: target.path,
    })
    if (response.ok) {
      result.value = response.value as TeamTransferFileResult
      warnings.value = []
      phase.value = 'done'
    } else {
      errorText.value = response.error.known
        ? t(response.error.i18nKey, response.error.params)
        : t('team.errors.unknown')
    }
  } catch {
    errorText.value = t('team.errors.unknown')
  } finally {
    exporting.value = false
  }
}
</script>

<style scoped lang="scss">
.transfer-done {
  display: flex;
  gap: 10px;
  align-items: center;
  padding: 8px 2px;

  .done-icon {
    color: var(--success);
    flex-shrink: 0;
  }

  .done-title {
    margin: 0;
    font-size: 13.5px;
    font-weight: 600;
    color: var(--text-primary);
  }
}

.reveal-row {
  justify-content: flex-start;
  margin-top: 0;
}

.warn-icon {
  color: var(--warning);
  flex-shrink: 0;
  margin-top: 2px;
}

.transfer-error {
  margin: 10px 0 0;
  font-size: 12.5px;
  color: var(--error);
}

.btn-primary,
.btn-ghost {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border-radius: var(--radius-sm);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  font-family: inherit;
}

.btn-primary {
  border: none;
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

.btn-ghost {
  border: none;
  background: transparent;
  color: var(--text-secondary);

  &:hover {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }
}
</style>
