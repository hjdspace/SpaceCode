<template>
  <TeamTransferDialog :visible="visible" :title="t('team.transfer.templateTitle')" @cancel="emit('cancel')">
    <!-- 模板导出：单个队友 -->
    <template v-if="mode === 'export'">
      <section class="team-transfer-section">
        <div class="section-heading">
          <h4>{{ t('team.transfer.templatePickAgent') }}</h4>
        </div>
        <div class="team-transfer-rows" data-testid="template-export-list">
          <button
            v-for="teammate in teammates"
            :key="teammate.id"
            type="button"
            class="team-transfer-row"
            :data-testid="`template-pick-${teammate.id}`"
            @click="pick(teammate.id)"
          >
            <span class="team-transfer-row-copy">
              <span class="team-transfer-row-title">{{ teammate.name }}</span>
              <span class="team-transfer-row-meta">
                {{ t('team.transfer.templateSummary', { count: teammate.skills.length }) }}
              </span>
            </span>
            <ChevronRight :size="14" class="row-chevron" aria-hidden="true" />
          </button>
        </div>
        <p v-if="teammates.length === 0" class="team-transfer-row-meta">
          {{ t('team.transfer.noAgents') }}
        </p>
      </section>

      <div v-if="warnings.length > 0" class="team-transfer-warnings" data-testid="template-export-warnings">
        <TriangleAlert :size="14" class="warn-icon" aria-hidden="true" />
        <ul>
          <li v-for="(warning, index) in warnings" :key="index">
            {{ t(warning.key, warning.params) }}
          </li>
        </ul>
      </div>

      <p v-if="errorText" class="transfer-error" role="alert">{{ errorText }}</p>
    </template>

    <!-- 模板导出完成（有 warning 时停留展示，确认后关闭） -->
    <template v-else-if="mode === 'export-done'">
      <div class="transfer-done">
        <CircleCheck :size="18" class="done-icon" aria-hidden="true" />
        <div>
          <p class="done-title">{{ t('team.transfer.exportDone') }}</p>
          <p class="team-transfer-row-meta" :title="exportedPath">{{ exportedPath }}</p>
        </div>
      </div>
      <div class="team-transfer-warnings" data-testid="template-export-result-warnings">
        <TriangleAlert :size="14" class="warn-icon" aria-hidden="true" />
        <ul>
          <li v-for="(warning, index) in warnings" :key="index">
            {{ t(warning.key, warning.params) }}
          </li>
        </ul>
      </div>
      <div class="team-transfer-actions">
        <button type="button" class="btn-primary" data-testid="template-export-done" @click="emit('done')">
          {{ t('common.done') }}
        </button>
      </div>
    </template>

    <!-- 模板预览：确认导入（preview 为空且无错误时仍在读取/取消中） -->
    <template v-else-if="mode === 'import-review'">
      <p v-if="errorText" class="transfer-error" role="alert" data-testid="template-import-error">{{ errorText }}</p>
      <template v-if="preview">
      <section class="team-transfer-section">
        <div class="section-heading">
          <h4>{{ t('team.transfer.templatePreview') }}</h4>
          <span class="section-aside">
            {{ t('team.transfer.sourceLabel', { version: preview.appVersion }) }}
          </span>
        </div>
        <div class="team-transfer-rows">
          <div class="team-transfer-row">
            <span class="team-transfer-row-copy">
              <span class="team-transfer-row-title">{{ preview.name }}</span>
              <span v-if="preview.title" class="team-transfer-row-meta">{{ preview.title }}</span>
            </span>
          </div>
        </div>
        <p class="template-hint">{{ t('team.transfer.templateHint') }}</p>
      </section>

      <div class="team-transfer-actions">
        <button type="button" class="btn-ghost" :disabled="applying" @click="emit('cancel')">
          {{ t('common.cancel') }}
        </button>
        <button
          type="button"
          class="btn-primary"
          :disabled="applying"
          data-testid="template-import-submit"
          @click="apply"
        >
          {{ applying ? t('team.transfer.applying') : t('team.transfer.templateImport') }}
        </button>
      </div>
      </template>
    </template>

    <!-- 模板导入完成 -->
    <template v-else-if="mode === 'done' && result">
      <div class="transfer-done">
        <CircleCheck :size="18" class="done-icon" aria-hidden="true" />
        <div>
          <p class="done-title">{{ t('team.transfer.templateImported', { name: result.teammate.name }) }}</p>
          <p class="team-transfer-row-meta">{{ t('team.transfer.templateFreshHint') }}</p>
        </div>
      </div>
      <div
        v-if="result.warnings.length > 0"
        class="team-transfer-warnings"
        data-testid="template-import-result-warnings"
      >
        <TriangleAlert :size="14" class="warn-icon" aria-hidden="true" />
        <ul>
          <li v-for="(warning, index) in result.warnings" :key="index">
            {{ t(warning.key, warning.params) }}
          </li>
        </ul>
      </div>
      <div class="team-transfer-actions">
        <button type="button" class="btn-primary" data-testid="template-import-close" @click="emit('done')">
          {{ t('common.done') }}
        </button>
      </div>
    </template>
  </TeamTransferDialog>
</template>

<script setup lang="ts">
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { ChevronRight, CircleCheck, TriangleAlert } from 'lucide-vue-next'
import TeamTransferDialog from './TeamTransferDialog.vue'
import { api } from '@/services/electronAPI'
import { useTeamStore } from '@/stores/team'
import type {
  TeamTemplateApplyResult,
  TeamTemplatePreview,
  TeamTransferFileResult,
  TeamTransferWarning,
} from '@/shared/channels/team'

type Mode = 'export' | 'export-done' | 'import-review' | 'done'

const props = defineProps<{
  visible: boolean
  /** export = 从队友生成模板；import = 从模板文件导入。 */
  intent: 'export' | 'import'
  /** intent=export 时预选的队友（AgentSettingsPanel 的行直接带着 teammateId 打开）。 */
  teammateId?: string
}>()

const emit = defineEmits<{
  cancel: []
  done: []
}>()

const { t } = useI18n()
const teamStore = useTeamStore()

const mode = ref<Mode>('export')
const warnings = ref<TeamTransferWarning[]>([])
const errorText = ref('')
const applying = ref(false)
const preview = ref<TeamTemplatePreview | null>(null)
const result = ref<TeamTemplateApplyResult | null>(null)
/** 模板导出完成后的文件路径（export-done 态展示）。 */
const exportedPath = ref('')
let chosenPath = ''

watch(
  () => props.visible,
  (open) => {
    if (open) {
      mode.value = props.intent === 'import' ? 'import-review' : 'export'
      warnings.value = []
      errorText.value = ''
      preview.value = null
      result.value = null
      exportedPath.value = ''
      chosenPath = ''
      void teamStore.ensureLoaded()
    }
  },
  { immediate: true },
)

const teammates = teamStore.teammates

async function pick(teammateId: string): Promise<void> {
  if (applying.value) return
  applying.value = true
  errorText.value = ''
  try {
    const target = await api.transferFile.saveFile('spacecode-agent-template.json')
    if (!target) return // 用户取消保存对话框
    const response = await api.team.command({
      type: 'team.template.export',
      teammateId,
      targetPath: target.path,
    })
    if (response.ok) {
      const result = response.value as TeamTransferFileResult
      warnings.value = result.warnings
      exportedPath.value = result.path
      // 有逐条 warning（如某技能正文缺失）时停留展示，用户确认后再关
      if (result.warnings.length === 0) emit('done')
      else mode.value = 'export-done'
    } else {
      errorText.value = response.error.known
        ? t(response.error.i18nKey, response.error.params)
        : t('team.errors.unknown')
    }
  } catch {
    errorText.value = t('team.errors.unknown')
  } finally {
    applying.value = false
  }
}

/** AgentSettingsPanel 打开时带 teammateId：跳过选择列表直接导出该队友。 */
watch(
  () => props.visible,
  (open) => {
    if (open && props.intent === 'export' && props.teammateId) {
      void pick(props.teammateId)
    }
  },
  { immediate: true },
)

async function readPreview(): Promise<void> {
  if (props.intent !== 'import' || mode.value !== 'import-review') return
  const picked = await api.transferFile.openFile()
  if (!picked) {
    emit('cancel')
    return
  }
  chosenPath = picked.path
  const response = await api.team.command({ type: 'team.template.preview', path: picked.path })
  if (response.ok) {
    preview.value = response.value as TeamTemplatePreview
  } else {
    // 文件无效：展示错误并停留在预览态，用户可以取消 —— 不静默关对话框
    errorText.value = response.error.known
      ? t(response.error.i18nKey, response.error.params)
      : t('team.errors.unknown')
  }
}

async function apply(): Promise<void> {
  if (applying.value || chosenPath === '') return
  applying.value = true
  errorText.value = ''
  try {
    const response = await api.team.command({ type: 'team.template.apply', path: chosenPath })
    if (response.ok) {
      result.value = response.value as TeamTemplateApplyResult
      mode.value = 'done'
    } else {
      errorText.value = response.error.known
        ? t(response.error.i18nKey, response.error.params)
        : t('team.errors.unknown')
    }
  } catch {
    errorText.value = t('team.errors.unknown')
  } finally {
    applying.value = false
  }
}

// intent=import 打开时立即读文件（复用 watch 的时机无法 await，这里单独触发）
watch(
  () => [props.visible, mode.value] as const,
  ([open, current]) => {
    if (open && current === 'import-review' && !preview.value && chosenPath === '') {
      void readPreview()
    }
  },
)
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

.template-hint {
  margin: 10px 0 0;
  font-size: 12px;
  line-height: 1.6;
  color: var(--text-muted);
}

.row-chevron {
  color: var(--text-muted);
  flex-shrink: 0;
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

  &:hover:not(:disabled) {
    background: var(--surface-glass-hover);
    color: var(--text-primary);
  }
}
</style>
